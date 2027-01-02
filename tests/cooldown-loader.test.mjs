process.env.MARVIS_REQ_GATE_DISABLE = "1"
// tests/cooldown-loader.test.mjs —— loader × 设备级 4100404 冷却集成离线锁
//
// 全部 mock fetch，不发任何真实网络请求；状态文件用 mkdtemp 独立临时路径，
// 与并行运行的其他测试文件互不干扰。

import test, { after, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.MARVIS_USKEY_MODE = "offline"
process.env.MARVIS_QIMEI36 = "0123456789abcdef0123456789abcdef0123"
process.env.MAGPIE_MARVIS_QIMEI_FILE = join(tmpdir(), `magpie-marvis-test-${process.pid}.qimei.json`)
process.env.MAGPIE_MARVIS_QIMEI_POOL_FILE = join(tmpdir(), `magpie-marvis-test-${process.pid}.qimei.pool.json`)
process.env.MARVIS_NATIVE_DIR = "Z:\\__no_such_marvis_native__"
process.env.MARVIS_CLIENT_ROOT = "Z:\\__no_such_marvis_client__"
process.env.MARVIS_CLIENT_VERSION = "1.60.3800.870"
process.env.MARVIS_PLATFORM_VERSION = "1.60.3800.92"
delete process.env.MARVIS_USKEY_URL
delete process.env.MARVIS_ALLOW_RANDOM_USKEY
delete process.env.MARVIS_MODEL_ROUTE
delete process.env.MARVIS_COOLDOWN_DISABLE

const COOLDOWN_DIR = mkdtempSync(join(tmpdir(), "magpie-marvis-cooldown-integration-"))
process.env.MARVIS_COOLDOWN_FILE = join(COOLDOWN_DIR, "cooldown.json")
process.env.MARVIS_LOG_SERVED = "0"

const { loaderHook } = await import("../src/hooks/loader.mjs")
const {
  DEFAULT_RISK_COOLDOWN_MS,
  riskCooldownRemainingMs,
  recordRiskBlock,
  resetCooldownState,
} = await import("../src/marvis/cooldown.mjs")

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const MODELS_URL = "https://yybadaccess.3g.qq.com/v1/models"
const GUID_A = "a".repeat(32)
const GUID_B = "b".repeat(32)
const GUID_C = "c".repeat(32)

function authOf(guid, suffix = "1") {
  return {
    access: `mv_test_offline_only_${suffix}`,
    uid: suffix.repeat(32).slice(0, 32),
    metadata: {
      openid: `openid_${suffix}`.padEnd(32, "0"),
      guid,
      loginType: "1",
    },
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
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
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

beforeEach(() => {
  delete process.env.MARVIS_COOLDOWN_DISABLE
  process.env.MARVIS_COOLDOWN_FILE = join(COOLDOWN_DIR, "cooldown.json")
  resetCooldownState()
})

after(() => {
  rmSync(COOLDOWN_DIR, { recursive: true, force: true })
})

test("4100404 后同 guid 的另一个账号不再出网，直接 403；不同 guid 不受影响", async () => {
  let currentAuth = authOf(GUID_A, "1")
  const loader = await loaderHook()(async () => currentAuth)
  let calls = 0
  let mode = "risk"
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    calls += 1
    return mode === "risk" ? riskResponse() : okResponse()
  }
  try {
    // 1) 第一个请求：上游返回 4100404 → 插件 403 risk_blocked，并记一次冷却
    const res1 = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res1.status, 403)
    const out1 = await res1.json()
    assert.equal(out1.error.code, "risk_blocked")
    assert.match(out1.error.message, /冷却/)
    assert.equal(calls, 1)
    assert.ok(riskCooldownRemainingMs(GUID_A, "") > 0, "应记录设备冷却")

    // 2) 同 guid、不同账号：本地直接 403，fetch 计数不增加
    currentAuth = authOf(GUID_A, "2")
    const res2 = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res2.status, 403)
    const out2 = await res2.json()
    assert.equal(out2.error.code, "risk_blocked")
    assert.match(out2.error.message, /冷却/)
    assert.match(out2.error.message, /所有账号都不会请求上游/)
    assert.equal(calls, 1, "冷却期内不得再请求上游")

    // 3) 不同 guid：不受冷却影响，正常出网并 200
    mode = "ok"
    currentAuth = authOf(GUID_B, "3")
    const res3 = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res3.status, 200)
    assert.equal(calls, 2)
  } finally {
    globalThis.fetch = realFetch
  }
})

test("非补全请求（/models 等）不受冷却影响，原样放行", async () => {
  recordRiskBlock(GUID_A, "", Date.now())
  const loader = await loaderHook()(async () => authOf(GUID_A, "1"))
  let calls = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    calls += 1
    return jsonResponse({ data: [] })
  }
  try {
    const res = await loader.fetch(MODELS_URL, { method: "GET" })
    assert.equal(res.status, 200)
    assert.equal(calls, 1, "非补全请求应原样放行")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("上游成功 200 后清除冷却与退避轮次", async () => {
  const now = Date.now()
  // 先放一条「冷却已到期但轮次仍保留」的记录：此时 remaining=0，但再次触发应翻倍到 20 分钟
  const seeded = recordRiskBlock(GUID_C, "", now - DEFAULT_RISK_COOLDOWN_MS - 1000)
  assert.equal(seeded.rounds, 1)
  assert.equal(riskCooldownRemainingMs(GUID_C, "", now), 0)

  const loader = await loaderHook()(async () => authOf(GUID_C, "4"))
  let calls = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    calls += 1
    return okResponse()
  }
  try {
    const res = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(res.status, 200)
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = realFetch
  }

  // clear 后该键已删除：再次记录从首轮 10 分钟起算（没有清掉的话会是 20 分钟）
  assert.equal(riskCooldownRemainingMs(GUID_C, "", Date.now()), 0)
  const afterOk = recordRiskBlock(GUID_C, "", Date.now())
  assert.equal(afterOk.remainingMs, 10 * 60_000, "成功响应后冷却与退避轮次应被清除")
})

test("旧 Observation 入口 403 非法请求：不重试，直接 content_filtered", async () => {
  const GUID_D = "d".repeat(32)
  const loader = await loaderHook()(async () => authOf(GUID_D, "5"))
  let calls = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    calls += 1
    if (calls === 1) {
      return jsonResponse({ code: 403, msg: "非法请求", type: "permission_error" }, 403)
    }
    return riskResponse()
  }
  try {
    const init = chatInit()
    const body = JSON.parse(init.body)
    body.messages = [
      { role: "system", content: "You are Claude Code, Anthropic's CLI for Claude.\nExtra line stays." },
      ...body.messages,
    ]
    init.body = JSON.stringify(body)
    const res = await loader.fetch(CHAT_URL, init)
    assert.equal(calls, 1, "旧 Observation 入口的 system 固定，不能再走 403 前置模板重试")
    assert.equal(res.status, 403)
    const out = await res.json()
    assert.equal(out.error.code, "content_filtered")
    assert.equal(riskCooldownRemainingMs(GUID_D, ""), 0, "没有 4100404 不记冷却")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("MARVIS_COOLDOWN_DISABLE=1：4100404 不记冷却，下次请求仍会出网", async () => {
  const GUID_E = "e".repeat(32)
  const loader = await loaderHook()(async () => authOf(GUID_E, "6"))
  let calls = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    calls += 1
    return riskResponse()
  }
  process.env.MARVIS_COOLDOWN_DISABLE = "1"
  try {
    const r1 = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(r1.status, 403)
    assert.equal((await r1.json()).error.code, "risk_blocked")
    const r2 = await loader.fetch(CHAT_URL, chatInit())
    assert.equal(r2.status, 403)
    assert.equal(calls, 2, "禁用冷却时第二次请求仍会出网（仅测试用开关）")
  } finally {
    delete process.env.MARVIS_COOLDOWN_DISABLE
    globalThis.fetch = realFetch
  }
})

test("流式 2xx（text/plain SSE）也会清除冷却与退避轮次", async () => {
  const GUID_F = "f".repeat(32)
  const now = Date.now()
  // 冷却已到期但轮次保留：若未清除，下次记录会是 20 分钟
  const seeded = recordRiskBlock(GUID_F, "", now - DEFAULT_RISK_COOLDOWN_MS - 1000)
  assert.equal(seeded.rounds, 1)
  assert.equal(riskCooldownRemainingMs(GUID_F, "", now), 0)

  const loader = await loaderHook()(async () => authOf(GUID_F, "7"))
  const realFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response('data: {"choices":[]}\n\n', {
      status: 200,
      headers: { "content-type": "text/plain" },
    })
  try {
    const init = chatInit()
    const body = JSON.parse(init.body)
    body.stream = true
    init.body = JSON.stringify(body)
    const res = await loader.fetch(CHAT_URL, init)
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type") ?? "", /event-stream/)
  } finally {
    globalThis.fetch = realFetch
  }
  const afterOk = recordRiskBlock(GUID_F, "", Date.now())
  assert.equal(afterOk.remainingMs, 10 * 60_000, "流式 2xx 后冷却与退避轮次应被清除")
})
