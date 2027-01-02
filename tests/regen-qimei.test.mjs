process.env.MARVIS_REQ_GATE_DISABLE = "1"
// tests/regen-qimei.test.mjs —— 4100404 自动申请新机器凭证 + 重试 + 次数限制/真正冷却（全离线）
//
// 全部 mock fetch，不发真实网络请求；状态文件用 mkdtemp 独立临时路径。

import test, { after, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const DIR = mkdtempSync(join(tmpdir(), "magpie-marvis-regen-"))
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
process.env.MARVIS_LOG_SERVED = "0"
process.env.MARVIS_COOLDOWN_FILE = join(DIR, "cooldown.json")
process.env.MAGPIE_MARVIS_QIMEI_FILE = join(DIR, "qimei.json")
process.env.MAGPIE_MARVIS_QIMEI_POOL_FILE = join(DIR, "qimei.pool.json")

const { loaderHook } = await import("../src/hooks/loader.mjs")
const { riskCooldownRemainingMs, resetCooldownState, regenCount, recordRegen, clearRegen } = await import("../src/marvis/cooldown.mjs")
const { clearQimeiCache, qimei36Of } = await import("../src/marvis/fingerprint.mjs")

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const GUID = "d".repeat(32)
const BASE_Q = "b".repeat(36)
const GEN_Q = "c".repeat(36)

function authOf() {
  return {
    access: "mv_test_offline_only_1",
    uid: "1".repeat(32),
    metadata: { openid: "openid_1".padEnd(32, "0"), guid: GUID, loginType: "1" },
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

/** magpie 输入：option(key) 返回 reg（undefined = 没设过 → 默认开） */
function optionInput(reg) {
  return { magpie: { cardActions: true, option: (_provider, key) => (key === "regen_qimei_on_risk" ? reg : undefined) } }
}

function mockChatFetch(onCall) {
  const realFetch = globalThis.fetch
  const state = { calls: 0 }
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (!u.includes("yybadaccess.3g.qq.com")) throw new Error(`unexpected fetch: ${u}`)
    state.calls += 1
    return onCall(state.calls)
  }
  return { state, restore: () => { globalThis.fetch = realFetch } }
}

beforeEach(() => {
  delete process.env.MARVIS_COOLDOWN_DISABLE
  delete process.env.MARVIS_QIMEI36
  delete process.env.MARVIS_REGEN_MAX
  delete process.env.MARVIS_REGEN_WINDOW_MS
  process.env.MARVIS_COOLDOWN_FILE = join(DIR, "cooldown.json")
  process.env.MAGPIE_MARVIS_QIMEI_FILE = join(DIR, "qimei.json")
  resetCooldownState()
  writeFileSync(process.env.MAGPIE_MARVIS_QIMEI_FILE, JSON.stringify({ qimei36: BASE_Q }), "utf8")
  clearQimeiCache()
})

after(() => rmSync(DIR, { recursive: true, force: true }))

test("开关开：4100404 → 生成新凭证并重试一次 → 200，计数清零", async () => {
  let gen = 0
  const loader = await loaderHook(optionInput(true), {}, { generate: async () => { gen += 1; return GEN_Q } })(async () => authOf())
  const m = mockChatFetch((n) => (n === 1 ? riskResponse() : okResponse()))
  try {
    const res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 200)
    assert.equal(m.state.calls, 2, "原请求 + 重试一次")
    assert.equal(gen, 1, "生成 1 次")
    assert.equal(regenCount(GUID, ""), 0, "成功后 regen 计数清零")
    assert.equal(riskCooldownRemainingMs(GUID, ""), 0, "不记冷却")
  } finally {
    m.restore()
  }
})

test("连续 4100404：10 分钟内最多生成 3 次，第 3 次后进入真正冷却", async () => {
  let gen = 0
  const loader = await loaderHook(optionInput(true), {}, { generate: async () => { gen += 1; return GEN_Q } })(async () => authOf())
  const m = mockChatFetch(() => riskResponse())
  try {
    // 第 1 次请求：原请求 + 重试 = 2 次 fetch；生成 1 次；未冷却
    let res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 403)
    let out = await res.json()
    assert.match(out.error.message, /第 1\/3 次/)
    assert.equal(m.state.calls, 2)
    assert.equal(gen, 1)
    assert.equal(regenCount(GUID, ""), 1)
    assert.equal(riskCooldownRemainingMs(GUID, ""), 0)

    // 第 2 次请求
    res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 403)
    out = await res.json()
    assert.match(out.error.message, /第 2\/3 次/)
    assert.equal(m.state.calls, 4)
    assert.equal(gen, 2)
    assert.equal(riskCooldownRemainingMs(GUID, ""), 0)

    // 第 3 次请求：重试后 count=3 达到上限 → 真正冷却
    res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 403)
    out = await res.json()
    assert.equal(out.error.code, "risk_blocked")
    assert.equal(m.state.calls, 6)
    assert.equal(gen, 3)
    assert.ok(riskCooldownRemainingMs(GUID, "") > 0, "达到上限后进入真正冷却")

    // 第 4 次请求：冷却期内不再出网、不再生成
    res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 403)
    assert.equal(m.state.calls, 6, "冷却期内不发请求")
    assert.equal(gen, 3, "冷却期内不生成")
  } finally {
    m.restore()
  }
})

test("开关关：4100404 不生成、不重试，直接记冷却", async () => {
  let gen = 0
  const loader = await loaderHook(optionInput(false), {}, { generate: async () => { gen += 1; return GEN_Q } })(async () => authOf())
  const m = mockChatFetch(() => riskResponse())
  try {
    const res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 403)
    assert.equal(m.state.calls, 1)
    assert.equal(gen, 0)
    assert.ok(riskCooldownRemainingMs(GUID, "") > 0)
  } finally {
    m.restore()
  }
})

test("设了 MARVIS_QIMEI36 时不自动生成（走原 fail-fast）", async () => {
  process.env.MARVIS_QIMEI36 = "e".repeat(36)
  let gen = 0
  const loader = await loaderHook(optionInput(true), {}, { generate: async () => { gen += 1; return GEN_Q } })(async () => authOf())
  const m = mockChatFetch(() => riskResponse())
  try {
    const res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 403)
    assert.equal(m.state.calls, 1)
    assert.equal(gen, 0)
    assert.ok(riskCooldownRemainingMs(GUID, "") > 0)
  } finally {
    m.restore()
    delete process.env.MARVIS_QIMEI36
  }
})

test("生成失败：不重试，直接记冷却", async () => {
  const loader = await loaderHook(optionInput(true), {}, { generate: async () => { throw new Error("boom") } })(async () => authOf())
  const m = mockChatFetch(() => riskResponse())
  try {
    const res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 403)
    assert.equal(m.state.calls, 1)
    assert.ok(riskCooldownRemainingMs(GUID, "") > 0)
  } finally {
    m.restore()
  }
})

test("regen 计数：窗口过期归零、clearRegen 清零", () => {
  const now = 1_800_000_000_000
  assert.equal(regenCount(GUID, "", now), 0)
  recordRegen(GUID, "", now)
  recordRegen(GUID, "", now + 1000)
  assert.equal(regenCount(GUID, "", now + 2000), 2)
  // 窗口过期（默认 10 分钟）→ 0
  assert.equal(regenCount(GUID, "", now + 10 * 60_000 + 1), 0)
  recordRegen(GUID, "", now + 20 * 60_000)
  assert.equal(regenCount(GUID, "", now + 20 * 60_000), 1)
  clearRegen(GUID, "")
  assert.equal(regenCount(GUID, "", now + 20 * 60_000), 0)
})

test("qimei36Of：生成缓存优先于 native/qimei36.txt", () => {
  writeFileSync(join(NATIVE, "qimei36.txt"), "f".repeat(36), "utf8")
  try {
    clearQimeiCache()
    assert.equal(qimei36Of(), BASE_Q, "生成缓存优先于 native 文件")
    // 删掉生成缓存 → 回落到 native/qimei36.txt
    unlinkSync(process.env.MAGPIE_MARVIS_QIMEI_FILE)
    clearQimeiCache()
    assert.equal(qimei36Of(), "f".repeat(36))
  } finally {
    unlinkSync(join(NATIVE, "qimei36.txt"))
  }
})
