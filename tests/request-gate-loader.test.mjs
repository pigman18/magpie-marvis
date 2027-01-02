// tests/request-gate-loader.test.mjs —— loader 集成设备级请求闸门（离线）

import test from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { tmpdir } from "node:os"

process.env.MARVIS_USKEY_MODE = "offline"
process.env.MARVIS_QIMEI36 = "0123456789abcdef0123456789abcdef0123"
process.env.MAGPIE_MARVIS_QIMEI_FILE = join(tmpdir(), `magpie-marvis-gate-test-${process.pid}.qimei.json`)
process.env.MAGPIE_MARVIS_QIMEI_POOL_FILE = join(tmpdir(), `magpie-marvis-gate-test-${process.pid}.qimei.pool.json`)
process.env.MARVIS_NATIVE_DIR = "Z:\\__no_such_marvis_native__"
process.env.MARVIS_CLIENT_ROOT = "Z:\\__no_such_marvis_client__"
process.env.MARVIS_CLIENT_VERSION = "1.60.3800.870"
process.env.MARVIS_PLATFORM_VERSION = "1.60.3800.108"
delete process.env.MARVIS_MODEL_ROUTE
process.env.MARVIS_COOLDOWN_DISABLE = "1"
// 本文件测闸门本身：不能关闸门；用短窗口/短等待避免拖慢测试
delete process.env.MARVIS_REQ_GATE_DISABLE
process.env.MARVIS_REQ_MAX_CONCURRENT = "1"
process.env.MARVIS_REQ_MAX_STARTS = "100"
process.env.MARVIS_REQ_WAIT_MS = "60"

const { loaderHook } = await import("../src/hooks/loader.mjs")
const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: { openid: "fedcba9876543210fedcba9876543210", guid: "1".repeat(32), loginType: "1" },
})

test("loader 请求闸门：同设备第 2 个并发请求等待超时返回 429 request_busy", async () => {
  const realFetch = globalThis.fetch
  let releaseFirst
  const firstBlocked = new Promise((resolve) => {
    releaseFirst = resolve
  })
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    if (calls === 1) await firstBlocked
    return new Response(
      JSON.stringify({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  try {
    const describe = await loaderHook({ magpie: { option: () => undefined } })(async () => AUTH)
    const makeReq = () => ({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash-official", stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
    const first = describe.fetch(CHAT_URL, makeReq())
    // 等第一个请求进入上游（占用唯一并发名额）
    while (calls < 1) await new Promise((r) => setTimeout(r, 5))
    const second = await describe.fetch(CHAT_URL, makeReq())
    assert.equal(second.status, 429)
    assert.equal((await second.json()).error.code, "request_busy")
    releaseFirst()
    const firstRes = await first
    assert.equal(firstRes.status, 200)
  } finally {
    globalThis.fetch = realFetch
  }
})
