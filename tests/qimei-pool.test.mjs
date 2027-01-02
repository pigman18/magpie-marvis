process.env.MARVIS_REQ_GATE_DISABLE = "1"
// tests/qimei-pool.test.mjs —— 旧机器凭证 24h 池：记录风控、验证复用（不计次数）、失败回退
// 全部离线 mock fetch，文件路径用 mkdtemp 隔离。

import test, { after, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const DIR = mkdtempSync(join(tmpdir(), "magpie-marvis-qimei-pool-"))
const NATIVE = join(DIR, "native")
mkdirSync(NATIVE, { recursive: true })
for (const f of ["beacon_napi.node", "qimei.dll", "beacon_sdk.dll", "beacon_wrapper.dll"]) {
  writeFileSync(join(NATIVE, f), "")
}

process.env.MARVIS_USKEY_MODE = "offline"
delete process.env.MARVIS_QIMEI36
process.env.MARVIS_NATIVE_DIR = NATIVE
process.env.MARVIS_CLIENT_ROOT = "Z:\\__no_such_marvis_client__"
process.env.MARVIS_CLIENT_VERSION = "1.60.3800.870"
process.env.MARVIS_PLATFORM_VERSION = "1.60.3800.92"
delete process.env.MARVIS_USKEY_URL
delete process.env.MARVIS_ALLOW_RANDOM_USKEY
delete process.env.MARVIS_MODEL_ROUTE
delete process.env.MARVIS_COOLDOWN_DISABLE
delete process.env.MARVIS_REGEN_MAX
delete process.env.MARVIS_REGEN_WINDOW_MS
delete process.env.MARVIS_QIMEI_RECYCLE_MS
process.env.MARVIS_LOG_SERVED = "0"
process.env.MARVIS_COOLDOWN_FILE = join(DIR, "cooldown.json")
process.env.MAGPIE_MARVIS_QIMEI_FILE = join(DIR, "qimei.json")
process.env.MAGPIE_MARVIS_QIMEI_POOL_FILE = join(DIR, "qimei.pool.json")

const { loaderHook } = await import("../src/hooks/loader.mjs")
const { resetCooldownState, regenCount, recordRegen, clearRegen } = await import("../src/marvis/cooldown.mjs")
const { clearQimeiCache, qimei36Of } = await import("../src/marvis/fingerprint.mjs")
const {
  recordBlockedQimei,
  takeRecyclableQimei,
  removePooledQimei,
  readQimeiPool,
  QIMEI_RECYCLE_AFTER_MS,
} = await import("../src/marvis/qimei-pool.mjs")

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const GUID = "e".repeat(32)
const BASE_Q = "1".repeat(36)
const OLD_Q = "2".repeat(36)
const NEW_Q = "3".repeat(36)

function authOf() {
  return {
    access: "mv_test_offline_only_2",
    uid: "2".repeat(32),
    metadata: { openid: "openid_2".padEnd(32, "0"), guid: GUID, loginType: "1" },
  }
}

function chatInit() {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek-v4.1-flash-external",
      stream: false,
      messages: [{ role: "user", content: "ping" }],
    }),
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}
function riskResponse() {
  return jsonResponse({ code: 4100404, msg: "客户端通用错误:请求被风控拦截" }, 403)
}
function okResponse() {
  return jsonResponse({
    id: "chatcmpl-test",
    object: "chat.completion",
    model: "deepseek-v4.1-flash-external",
    choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
  })
}

function optionInput(reg) {
  return { magpie: { cardActions: true, option: (_provider, key) => (key === "regen_qimei_on_risk" ? reg : undefined) } }
}

/** 记录每次 fetch 的 init；检查 headers 里 MarvisExt.qimei36 */
function mockChatFetch(onCall) {
  const realFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    if (!u.includes("yybadaccess.3g.qq.com")) throw new Error(`unexpected fetch: ${u}`)
    let qimei = ""
    try {
      const ext = JSON.parse(init.headers?.["Ual-Access-MarvisExt"] ?? "{}")
      qimei = ext.qimei36 ?? ""
    } catch {
      /* 忽略 */
    }
    calls.push({ url: u, init, qimei })
    return onCall(calls.length, init, qimei)
  }
  return { calls, restore: () => (globalThis.fetch = realFetch) }
}

function writePool(items) {
  writeFileSync(process.env.MAGPIE_MARVIS_QIMEI_POOL_FILE, JSON.stringify({ version: 1, items }), "utf8")
}

beforeEach(() => {
  delete process.env.MARVIS_COOLDOWN_DISABLE
  delete process.env.MARVIS_QIMEI36
  delete process.env.MARVIS_REGEN_MAX
  delete process.env.MARVIS_REGEN_WINDOW_MS
  delete process.env.MARVIS_QIMEI_RECYCLE_MS
  process.env.MARVIS_COOLDOWN_FILE = join(DIR, "cooldown.json")
  process.env.MAGPIE_MARVIS_QIMEI_FILE = join(DIR, "qimei.json")
  process.env.MAGPIE_MARVIS_QIMEI_POOL_FILE = join(DIR, "qimei.pool.json")
  resetCooldownState()
  for (const f of [process.env.MARVIS_COOLDOWN_FILE, process.env.MAGPIE_MARVIS_QIMEI_POOL_FILE]) {
    if (existsSync(f)) unlinkSync(f)
  }
  writeFileSync(process.env.MAGPIE_MARVIS_QIMEI_FILE, JSON.stringify({ qimei36: BASE_Q, preset: "base" }), "utf8")
  clearQimeiCache()
})

after(() => rmSync(DIR, { recursive: true, force: true }))

test("池模块：24h 内不回收、超过 24h 取最旧、exclude/移除生效", () => {
  const now = 1_000_000_000_000
  const FOUR_Q = "4".repeat(36)
  recordBlockedQimei(OLD_Q, { preset: "hp", mac: "aa:bb" }, now - QIMEI_RECYCLE_AFTER_MS - 10_000)
  recordBlockedQimei(FOUR_Q, {}, now - QIMEI_RECYCLE_AFTER_MS + 1000)
  const picked = takeRecyclableQimei({ now })
  assert.equal(picked?.qimei36, OLD_Q, "只取超过 24h 的最旧凭证，刚超时 1 秒的 4 号不取")
  assert.equal(picked.preset, "hp")
  assert.equal(picked.mac, "aa:bb")
  assert.equal(takeRecyclableQimei({ now, exclude: OLD_Q }), null, "exclude 后只剩未满 24h 的凭证，不取")
  assert.equal(removePooledQimei(OLD_Q), true)
  assert.equal(readQimeiPool().items.some((x) => x.qimei36 === OLD_Q), false)
  const later = now + 2000
  assert.equal(takeRecyclableQimei({ now: later })?.qimei36, FOUR_Q, "满 24h 后可回收")
})

test("4100404 记录当前凭证；池里超 24h 最旧凭证验证成功 → 直接用，不申请新凭证、不占次数", async () => {
  const now = Date.now()
  writePool([{ qimei36: OLD_Q, blockedAt: now - QIMEI_RECYCLE_AFTER_MS - 60_000, preset: "hp", mac: "11:22" }])
  let gen = 0
  const loader = await loaderHook(
    optionInput(true),
    {},
    {
      generate: async () => {
        gen += 1
        return NEW_Q
      },
    },
  )(async () => authOf())
  // 填满 10 分钟自动申请次数，验证仍要做且成功
  for (let i = 0; i < 3; i += 1) recordRegen(GUID, "")
  const m = mockChatFetch((n) => (n === 1 ? riskResponse() : okResponse()))
  try {
    const res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 200)
    assert.equal(m.calls.length, 2, "原请求风控 + 旧凭证验证一次")
    assert.equal(m.calls[0].qimei, BASE_Q, "第一次用当前凭证")
    assert.equal(m.calls[1].qimei, OLD_Q, "验证请求带旧凭证 qimei36")
    assert.equal(gen, 0, "验证成功，不申请新凭证")
    assert.equal(qimei36Of(), OLD_Q, "当前缓存切回旧凭证")
    const cache = JSON.parse(readFileSync(process.env.MAGPIE_MARVIS_QIMEI_FILE, "utf8"))
    assert.equal(cache.qimei36, OLD_Q)
    assert.equal(cache.preset, "hp", "保留旧凭证的 preset")
    assert.equal(cache.mac, "11:22", "保留旧凭证的 mac")
    const pool = readQimeiPool().items
    assert.ok(pool.some((x) => x.qimei36 === BASE_Q), "被风控的当前凭证已记录进池")
    assert.equal(pool.some((x) => x.qimei36 === OLD_Q), false, "验证成功的旧凭证从池中移除")
    assert.equal(pool.find((x) => x.qimei36 === BASE_Q)?.guid, GUID, "新记录带当前 guid 分桶")
    assert.equal(regenCount(GUID, ""), 0, "成功响应会清空自动申请计数")
  } finally {
    m.restore()
  }
})

test("旧凭证验证失败 → 刷新其 blockedAt；随后申请新凭证并重试成功", async () => {
  const now = Date.now()
  writePool([{ qimei36: OLD_Q, blockedAt: now - QIMEI_RECYCLE_AFTER_MS - 60_000 }])
  let gen = 0
  const loader = await loaderHook(
    optionInput(true),
    {},
    {
      generate: async () => {
        gen += 1
        return NEW_Q
      },
    },
  )(async () => authOf())
  const m = mockChatFetch((n) => {
    if (n === 1) return riskResponse() // 当前凭证风控
    if (n === 2) return riskResponse() // 旧凭证验证也被风控
    return okResponse() // 新凭证成功
  })
  try {
    const res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 200)
    assert.equal(m.calls.length, 3, "风控 + 旧凭证验证 + 新凭证重试")
    assert.deepEqual(m.calls.map((c) => c.qimei), [BASE_Q, OLD_Q, NEW_Q])
    assert.equal(gen, 1, "验证失败后才申请新凭证")
    assert.equal(qimei36Of(), NEW_Q, "当前使用新凭证")
    const oldItem = readQimeiPool().items.find((x) => x.qimei36 === OLD_Q)
    assert.ok(oldItem, "失败的旧凭证保留在池里")
    assert.ok(Date.now() - oldItem.blockedAt < 10_000, "验证失败刷新 blockedAt，24h 内不再优先挑它")
  } finally {
    m.restore()
  }
})

test("旧凭证验证失败且自动申请次数已用尽 → 不申请新凭证，进入风控处理", async () => {
  const now = Date.now()
  writePool([{ qimei36: OLD_Q, blockedAt: now - QIMEI_RECYCLE_AFTER_MS - 60_000 }])
  let gen = 0
  const loader = await loaderHook(
    optionInput(true),
    {},
    {
      generate: async () => {
        gen += 1
        return NEW_Q
      },
    },
  )(async () => authOf())
  for (let i = 0; i < 3; i += 1) recordRegen(GUID, "")
  const m = mockChatFetch(() => riskResponse())
  try {
    const res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 403)
    assert.equal(m.calls.length, 2, "风控 + 旧凭证验证一次；用尽后不申请新凭证")
    assert.equal(gen, 0, "次数用尽不调用生成")
    assert.equal(qimei36Of(), BASE_Q, "当前缓存不变")
    const oldItem = readQimeiPool().items.find((x) => x.qimei36 === OLD_Q)
    assert.ok(Date.now() - oldItem.blockedAt < 10_000, "失败旧凭证 blockedAt 已刷新")
  } finally {
    m.restore()
  }
})

test("新生成的凭证重试仍 4100404 → 也记录进池", async () => {
  const loader = await loaderHook(
    optionInput(true),
    {},
    {
      generate: async () => NEW_Q,
    },
  )(async () => authOf())
  const m = mockChatFetch(() => riskResponse())
  try {
    const res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 403)
    assert.equal(m.calls.length, 2, "原请求 + 新凭证重试")
    const items = readQimeiPool().items
    assert.ok(items.some((x) => x.qimei36 === BASE_Q), "原当前凭证已记录")
    assert.ok(items.some((x) => x.qimei36 === NEW_Q), "重试仍被风控的新凭证也记录")
  } finally {
    m.restore()
  }
})

test("开关关闭：只记录当前风控凭证，不复用旧凭证、不申请新凭证", async () => {
  writePool([{ qimei36: OLD_Q, blockedAt: Date.now() - QIMEI_RECYCLE_AFTER_MS - 60_000 }])
  let gen = 0
  const loader = await loaderHook(
    optionInput(false),
    {},
    {
      generate: async () => {
        gen += 1
        return NEW_Q
      },
    },
  )(async () => authOf())
  const m = mockChatFetch(() => riskResponse())
  try {
    const res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 403)
    assert.equal(m.calls.length, 1, "开关关闭不发额外验证/重试请求")
    assert.equal(gen, 0)
    assert.equal(qimei36Of(), BASE_Q)
    assert.ok(readQimeiPool().items.some((x) => x.qimei36 === BASE_Q), "仍记录被风控凭证")
  } finally {
    m.restore()
  }
})

test("MARVIS_QIMEI36 强制时：不复用旧凭证、不申请新凭证", async () => {
  const ENV_Q = "f".repeat(36)
  process.env.MARVIS_QIMEI36 = ENV_Q
  try {
    writePool([{ qimei36: OLD_Q, blockedAt: Date.now() - QIMEI_RECYCLE_AFTER_MS - 60_000 }])
    let gen = 0
    const loader = await loaderHook(
      optionInput(true),
      {},
      {
        generate: async () => {
          gen += 1
          return NEW_Q
        },
      },
    )(async () => authOf())
    const m = mockChatFetch(() => riskResponse())
    try {
      const res = await loader.fetch(CHAT_URL, chatInit())
      assert.equal(res.status, 403)
      assert.equal(m.calls.length, 1)
      assert.equal(gen, 0)
      assert.equal(qimei36Of(), ENV_Q)
    } finally {
      m.restore()
    }
  } finally {
    delete process.env.MARVIS_QIMEI36
  }
})

test("池按 guid 分桶：不同 guid 不互用旧凭证", () => {
  const now = 1_000_000_000_000
  const GA = "a".repeat(32)
  const GB = "b".repeat(32)
  const Q4 = "4".repeat(36)
  recordBlockedQimei(OLD_Q, { guid: GA }, now - QIMEI_RECYCLE_AFTER_MS - 10_000)
  recordBlockedQimei(Q4, { guid: GB }, now - QIMEI_RECYCLE_AFTER_MS - 10_000)
  assert.equal(takeRecyclableQimei({ now, guid: GA })?.qimei36, OLD_Q)
  assert.equal(takeRecyclableQimei({ now, guid: GB })?.qimei36, Q4)
  assert.equal(takeRecyclableQimei({ now, guid: "c".repeat(32) }), null)
})

test("旧凭证验证返回 401：不刷新 blockedAt，透传登录失效，不申请新凭证", async () => {
  const oldAt = Date.now() - QIMEI_RECYCLE_AFTER_MS - 60_000
  writePool([{ qimei36: OLD_Q, blockedAt: oldAt }])
  let gen = 0
  const loader = await loaderHook(
    optionInput(true),
    {},
    {
      generate: async () => {
        gen += 1
        return NEW_Q
      },
    },
  )(async () => authOf())
  const m = mockChatFetch((n, init, qimei) => {
    if (qimei === BASE_Q) return riskResponse()
    if (qimei === OLD_Q) return jsonResponse({ code: 4100403, msg: "登录态过期" }, 401)
    throw new Error(`unexpected qimei: ${qimei}`)
  })
  try {
    const res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 401)
    const out = await res.json()
    assert.equal(out.error.code, "sign_in_expired")
    assert.equal(res.headers.get("X-Magpie-Sign-In"), "expired")
    assert.equal(m.calls.length, 2, "风控 + 旧凭证验证；401 后不申请新凭证")
    assert.equal(gen, 0)
    const oldItem = readQimeiPool().items.find((x) => x.qimei36 === OLD_Q)
    assert.equal(oldItem.blockedAt, oldAt, "401 不是凭证被风控，不刷新 blockedAt")
  } finally {
    m.restore()
  }
})

test("旧凭证验证返回 404 模型不可用：不刷新 blockedAt，透传模型错误，不申请新凭证", async () => {
  const oldAt = Date.now() - QIMEI_RECYCLE_AFTER_MS - 60_000
  writePool([{ qimei36: OLD_Q, blockedAt: oldAt }])
  let gen = 0
  const loader = await loaderHook(
    optionInput(true),
    {},
    {
      generate: async () => {
        gen += 1
        return NEW_Q
      },
    },
  )(async () => authOf())
  const m = mockChatFetch((n, init, qimei) => {
    if (qimei === BASE_Q) return riskResponse()
    if (qimei === OLD_Q) return jsonResponse({ code: 4130001, msg: "无效模型id" }, 404)
    throw new Error(`unexpected qimei: ${qimei}`)
  })
  try {
    const res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 404)
    const out = await res.json()
    assert.equal(out.error.code, "model_unavailable")
    assert.equal(m.calls.length, 2)
    assert.equal(gen, 0)
    const oldItem = readQimeiPool().items.find((x) => x.qimei36 === OLD_Q)
    assert.equal(oldItem.blockedAt, oldAt, "404 不是凭证被风控，不刷新 blockedAt")
  } finally {
    m.restore()
  }
})

test("旧凭证验证返回 500 等非风控错误：不刷新 blockedAt，继续申请新凭证", async () => {
  const oldAt = Date.now() - QIMEI_RECYCLE_AFTER_MS - 60_000
  writePool([{ qimei36: OLD_Q, blockedAt: oldAt }])
  let gen = 0
  const loader = await loaderHook(
    optionInput(true),
    {},
    {
      generate: async () => {
        gen += 1
        return NEW_Q
      },
    },
  )(async () => authOf())
  const m = mockChatFetch((n, init, qimei) => {
    if (qimei === BASE_Q) return riskResponse()
    if (qimei === OLD_Q) return jsonResponse({ error: { message: "boom" } }, 500)
    if (qimei === NEW_Q) return okResponse()
    throw new Error(`unexpected qimei: ${qimei}`)
  })
  try {
    const res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 200)
    assert.equal(m.calls.length, 3, "风控 + 旧凭证验证 500 + 新凭证重试成功")
    assert.equal(gen, 1)
    const oldItem = readQimeiPool().items.find((x) => x.qimei36 === OLD_Q)
    assert.equal(oldItem.blockedAt, oldAt, "500 不是凭证被风控，不刷新 blockedAt")
  } finally {
    m.restore()
  }
})

test("并发 4100404：同一枚旧凭证验证失败时只发一次验证请求", async () => {
  writePool([{ qimei36: OLD_Q, blockedAt: Date.now() - QIMEI_RECYCLE_AFTER_MS - 60_000 }])
  let gen = 0
  const loader = await loaderHook(
    optionInput(true),
    {},
    {
      generate: async () => {
        gen += 1
        return NEW_Q
      },
    },
  )(async () => authOf())
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let verifyCalls = 0
  const m = mockChatFetch(async (n, init, qimei) => {
    if (qimei === BASE_Q) return riskResponse()
    if (qimei === OLD_Q) {
      verifyCalls += 1
      await gate
      return riskResponse()
    }
    if (qimei === NEW_Q) return okResponse()
    throw new Error(`unexpected qimei: ${qimei}`)
  })
  try {
    const p1 = loader.fetch(CHAT_URL, chatInit())
    const p2 = loader.fetch(CHAT_URL, chatInit())
    for (let i = 0; i < 100 && verifyCalls === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.equal(verifyCalls, 1)
    // 再等一个宏任务，确保第二个请求已经走到验证等待点
    await new Promise((r) => setTimeout(r, 20))
    release()
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    assert.equal(verifyCalls, 1, "两个并发请求只对同一枚旧凭证发了一次验证请求")
    assert.equal(m.calls.filter((c) => c.qimei === OLD_Q).length, 1)
    assert.equal(gen, 2, "验证失败后两个请求各自申请新凭证")
  } finally {
    release()
    m.restore()
  }
})