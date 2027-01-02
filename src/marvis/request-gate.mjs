// 设备级请求闸门 —— 限制同一 guid 的上游并发与发起点频度。
//
// 不按时间锁死账号：撞 4100404 后由宿主换号/重试，闸门只负责压住瞬间突发，
// 避免同一设备在几秒内被连打导致上游累计风控。

const DEFAULT_MAX_CONCURRENT = 2
const DEFAULT_WINDOW_MS = 5_000
const DEFAULT_MAX_STARTS = 2
const DEFAULT_WAIT_MS = 10_000

function intEnv(name, def) {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : def
}

export function gateConfig() {
  return {
    maxConcurrent: intEnv("MARVIS_REQ_MAX_CONCURRENT", DEFAULT_MAX_CONCURRENT),
    windowMs: intEnv("MARVIS_REQ_WINDOW_MS", DEFAULT_WINDOW_MS),
    maxStarts: intEnv("MARVIS_REQ_MAX_STARTS", DEFAULT_MAX_STARTS),
    waitMs: intEnv("MARVIS_REQ_WAIT_MS", DEFAULT_WAIT_MS),
  }
}

/** 按设备 guid 隔离的 FIFO 请求闸门 */
export function createRequestGate(config = gateConfig()) {
  /** @type {Map<string, { active: number, started: number[], waiters: Array<{ resolve: () => void, reject: (err: Error) => void, timer: any, done: boolean }> }>} */
  const states = new Map()

  const stateOf = (key) => {
    let st = states.get(key)
    if (!st) {
      st = { active: 0, started: [], waiters: [], wakeTimer: null }
      states.set(key, st)
    }
    return st
  }

  const prune = (st, now) => {
    const cutoff = now - config.windowMs
    while (st.started.length && st.started[0] <= cutoff) st.started.shift()
  }

  const pump = (key, now = Date.now()) => {
    const st = stateOf(key)
    prune(st, now)
    while (st.waiters.length && st.active < config.maxConcurrent && st.started.length < config.maxStarts) {
      const next = st.waiters.shift()
      if (!next || next.done) continue
      clearTimeout(next.timer)
      next.done = true
      st.active += 1
      st.started.push(Date.now())
      next.resolve()
    }
    if (st.waiters.length && st.started.length >= config.maxStarts) {
      const due = st.started[0] + config.windowMs - now
      if (due > 0 && !st.wakeTimer) {
        st.wakeTimer = setTimeout(() => {
          st.wakeTimer = null
          pump(key)
        }, due + 1)
      }
    }
  }

  return {
    /** 获得发送许可；调用方必须在 finally 里调 release(key) */
    async acquire(key) {
      if (process.env.MARVIS_REQ_GATE_DISABLE === "1") return
      const st = stateOf(key)
      const now = Date.now()
      prune(st, now)
      if (st.active < config.maxConcurrent && st.started.length < config.maxStarts) {
        st.active += 1
        st.started.push(now)
        return
      }
      await new Promise((resolve, reject) => {
        const waiter = { resolve, reject, timer: null, done: false }
        waiter.timer = setTimeout(() => {
          if (waiter.done) return
          waiter.done = true
          const i = st.waiters.indexOf(waiter)
          if (i >= 0) st.waiters.splice(i, 1)
          reject(new Error("请求闸门等待超时"))
        }, config.waitMs)
        st.waiters.push(waiter)
        pump(key, now)
      })
    },
    release(key) {
      if (process.env.MARVIS_REQ_GATE_DISABLE === "1") return
      const st = stateOf(key)
      st.active = Math.max(0, st.active - 1)
      pump(key)
    },
    pump,
  }
}

export const requestGate = createRequestGate()
