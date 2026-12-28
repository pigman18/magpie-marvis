// 每设备请求闸门 —— 防同一虚拟设备短时间并发打爆上游风控
//
// 背景：magpie 的 maxConcurrency 只是宿主侧的调度提示，网关/指纹实验室的并发 fetch
// 仍会同时出网。同一 guid 的设备一次并发 4×3 条就被上游判过 4100404。
//
// 规则（默认值，可按 env 调整）：
//   · 同一设备（guid）同时在途最多 2 个上游请求；
//   · 任意 5 秒窗口内最多启动 2 个请求（允许短时并发两个，之后的请求排队等窗口）；
//   · 收到响应头就释放并发槽，不等待流式响应结束；
//   · 按 FIFO 排队；drain() 用于 4100404 冷却时立即清空等待队列。
//
// 只在插件 host 进程内存里维护，不写文件；冷却状态仍由 cooldown.mjs 负责。

const DEFAULTS = Object.freeze({
  maxInflight: 2,
  burst: 2,
  windowMs: 5_000,
  maxWaitMs: 120_000,
})

function intFromEnv(env, name, fallback) {
  const n = Number(env?.[name])
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function envOptions(env = process.env) {
  const disabled = /^(off|0|false|no)$/i.test(String(env?.MARVIS_REQ_GATE ?? "").trim())
  return {
    disabled,
    maxInflight: intFromEnv(env, "MARVIS_REQ_INFLIGHT", DEFAULTS.maxInflight),
    burst: intFromEnv(env, "MARVIS_REQ_BURST", DEFAULTS.burst),
    windowMs: intFromEnv(env, "MARVIS_REQ_WINDOW_MS", DEFAULTS.windowMs),
    maxWaitMs: intFromEnv(env, "MARVIS_REQ_MAX_WAIT_MS", DEFAULTS.maxWaitMs),
  }
}

export class GateDrainedError extends Error {
  constructor() {
    super("request gate drained")
    this.name = "GateDrainedError"
  }
}

export class GateTimeoutError extends Error {
  constructor() {
    super("request gate wait timeout")
    this.name = "GateTimeoutError"
  }
}

/**
 * @param {{ maxInflight?: number, burst?: number, windowMs?: number, maxWaitMs?: number }} [opts]
 */
export function createRequestGate(opts = {}) {
  const states = new Map()

  const optionsFor = (callOpts = {}) => ({ ...envOptions(), ...opts, ...callOpts })

  const stateOf = (key) => {
    let st = states.get(key)
    if (!st) {
      st = { active: 0, starts: [], waiters: [], timer: null }
      states.set(key, st)
    }
    return st
  }

  const cleanupWaiter = (w) => {
    if (w.timer) {
      clearTimeout(w.timer)
      w.timer = null
    }
    if (w.signal && w.onAbort) {
      try {
        w.signal.removeEventListener("abort", w.onAbort)
      } catch {
        /* ignore */
      }
      w.onAbort = null
    }
  }

  const removeWaiter = (st, w) => {
    const i = st.waiters.indexOf(w)
    if (i >= 0) st.waiters.splice(i, 1)
    cleanupWaiter(w)
  }

  const pump = (key) => {
    const st = states.get(key)
    if (!st) return
    if (st.timer) {
      clearTimeout(st.timer)
      st.timer = null
    }
    const now = Date.now()
    while (st.waiters.length) {
      const w = st.waiters[0]
      const o = w.opts
      while (st.starts.length && st.starts[0] <= now - o.windowMs) st.starts.shift()
      if (w.signal?.aborted) {
        st.waiters.shift()
        cleanupWaiter(w)
        w.reject(Object.assign(new Error("request aborted"), { name: "AbortError" }))
        continue
      }
      if (st.active >= o.maxInflight) break
      if (st.starts.length >= o.burst) {
        const wait = Math.max(1, st.starts[0] + o.windowMs - now)
        st.timer = setTimeout(() => {
          st.timer = null
          pump(key)
        }, wait)
        break
      }
      st.waiters.shift()
      cleanupWaiter(w)
      st.starts.push(now)
      st.active += 1
      let released = false
      const release = () => {
        if (released) return
        released = true
        st.active = Math.max(0, st.active - 1)
        pump(key)
      }
      w.resolve(release)
    }
  }

  /**
   * 取得一次上游请求许可；返回幂等的 release 函数。
   *
   * @param {string} key 设备键（通常为 guid）
   * @param {{ signal?: AbortSignal }} [callOpts]
   * @returns {Promise<() => void>}
   */
  const acquire = (key, callOpts = {}) => {
    const o = optionsFor(callOpts)
    if (o.disabled) return Promise.resolve(() => {})
    const k = String(key || "device:unknown")
    return new Promise((resolve, reject) => {
      const st = stateOf(k)
      const waiter = {
        opts: o,
        signal: callOpts.signal,
        resolve,
        reject,
        timer: null,
        onAbort: null,
      }
      if (o.maxWaitMs > 0) {
        waiter.timer = setTimeout(() => {
          removeWaiter(st, waiter)
          reject(new GateTimeoutError())
          pump(k)
        }, o.maxWaitMs)
      }
      if (callOpts.signal) {
        waiter.onAbort = () => {
          removeWaiter(st, waiter)
          reject(Object.assign(new Error("request aborted"), { name: "AbortError" }))
          pump(k)
        }
        if (callOpts.signal.aborted) {
          cleanupWaiter(waiter)
          reject(Object.assign(new Error("request aborted"), { name: "AbortError" }))
          return
        }
        callOpts.signal.addEventListener("abort", waiter.onAbort, { once: true })
      }
      st.waiters.push(waiter)
      pump(k)
    })
  }

  /** 4100404 冷却时清空等待队列（在途请求让它们自己结束） */
  const drain = (key) => {
    const st = states.get(String(key || "device:unknown"))
    if (!st) return
    if (st.timer) {
      clearTimeout(st.timer)
      st.timer = null
    }
    for (const w of st.waiters.splice(0)) {
      cleanupWaiter(w)
      w.reject(new GateDrainedError())
    }
  }

  const reset = () => {
    for (const st of states.values()) {
      if (st.timer) clearTimeout(st.timer)
      for (const w of st.waiters) cleanupWaiter(w)
    }
    states.clear()
  }

  return { acquire, drain, reset }
}
