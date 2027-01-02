process.env.MARVIS_REQ_GATE_DISABLE = "1"
// tests/params.test.mjs —— 请求体参数形状归一（stream_options 等）
//
// 实测依据：magpie 发往插件的真实请求体带 stream_options（2027-01-01 网关调试日志），
// 插件此前原样转发上游；zhuweiyou/magpie-marvis 实测上游见到 stream_options 直接 403 4100404，
// developer / max_completion_tokens / reasoningEffort 上游也不认。这里全部离线 mock fetch。

import test, { after } from "node:test"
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
const DIR = mkdtempSync(join(tmpdir(), "magpie-marvis-params-"))
process.env.MARVIS_COOLDOWN_FILE = join(DIR, "cooldown.json")
after(() => rmSync(DIR, { recursive: true, force: true }))

const { normalizeParams } = await import("../src/marvis/params.mjs")
const { loaderHook } = await import("../src/hooks/loader.mjs")
const { OBSERVATION_SYSTEM, OBSERVATION_ROLE_PROMPT } = await import("../src/marvis/text-bridge.mjs")

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: {
    openid: "fedcba9876543210fedcba9876543210",
    guid: "0".repeat(32),
    loginType: "1",
  },
})

test("normalizeParams：去掉 stream_options、developer→system、max_completion_tokens→max_tokens、reasoningEffort→reasoning_effort", () => {
  const body = {
    model: "deepseek-v4.1-flash-official",
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: 2048,
    reasoningEffort: "high",
    messages: [
      { role: "developer", content: "be brief" },
      { role: "user", content: "hi" },
    ],
  }
  const out = normalizeParams(body)
  assert.notEqual(out, body)
  assert.equal("stream_options" in out, false)
  assert.equal("max_completion_tokens" in out, false)
  assert.equal("reasoningEffort" in out, false)
  assert.equal(out.max_tokens, 2048)
  assert.equal(out.reasoning_effort, "high")
  assert.equal(out.messages[0].role, "system")
  assert.equal(out.messages[1].role, "user")
  assert.equal(body.stream_options.include_usage, true, "不改原对象")
})

test("normalizeParams：已同时有 max_tokens 时保留原值；无改动返回原对象", () => {
  const both = normalizeParams({ max_tokens: 100, max_completion_tokens: 999 })
  assert.equal(both.max_tokens, 100)
  assert.equal("max_completion_tokens" in both, false)

  const clean = { model: "hy4", messages: [{ role: "user", content: "hi" }] }
  assert.equal(normalizeParams(clean), clean)
  assert.equal(normalizeParams(null), null)
})

test("loader 转发上游前：Observation 文本桥接折叠 developer，去掉 stream_options，并保证 max_tokens 下限", async () => {
  let sent = null
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    sent = JSON.parse(init.body)
    return new Response(
      JSON.stringify({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  try {
    const describe = await loaderHook({}, {})(async () => AUTH)
    const res = await describe.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash-official",
        stream: false,
        stream_options: { include_usage: true },
        max_completion_tokens: 512,
        reasoningEffort: "max",
        messages: [
          { role: "developer", content: "dev prompt" },
          { role: "user", content: "只回复 pong" },
        ],
      }),
    })
    assert.equal(res.status, 200)
    assert.ok(sent, "上游收到请求")
    assert.equal("stream_options" in sent, false, "stream_options 不能转发上游")
    assert.equal("max_completion_tokens" in sent, false)
    assert.equal(sent.max_tokens, 4096, "文本桥接给 reasoning 留足 token，下限 4096")
    assert.equal("reasoningEffort" in sent, false)
    assert.equal(sent.reasoning_effort, "max", "reasoningEffort 归一为 reasoning_effort 后保留")
    assert.equal(sent.messages[0].role, "system")
    assert.equal(sent.messages[0].content, OBSERVATION_SYSTEM, "system 固定为 read_file Observation 模板")
    assert.match(sent.messages[1].content, /dev prompt/, "developer 内容折入前置 user 文本")
    assert.equal(sent.messages[2].content, `只回复 pong\n\n${OBSERVATION_ROLE_PROMPT}`)
  } finally {
    globalThis.fetch = real
  }
})
