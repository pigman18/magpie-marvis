// tests/request-gate-loader.test.mjs —— loader 接入每设备请求闸门的离线集成锁
//
// mock 掉 globalThis.fetch，只统计 fetch 被调用的时间；不发真实请求。

import test from "node:test"
import assert from "node:assert/strict"
import { setTimeout as sleep } from "node:timers/promises"

process.env.MARVIS_USKEY_MODE = "local"
process.env.MARVIS_QIMEI36 = "0123456789abcdef0123456789abcdef0123"
process.env.MARVIS_NATIVE_DIR = "Z:\\__no_such_marvis_native__"
process.env.MARVIS_CLIENT_ROOT = "Z:\\__no_such_marvis_client__"
process.env.MARVIS_CLIENT_VERSION = "1.60.3800.870"
process.env.MARVIS_PLATFORM_VERSION = "1.60.3800.92"
delete process.env.MARVIS_USKEY_URL
delete process.env.MARVIS_ALLOW_RANDOM_USKEY
delete process.env.MARVIS_MODEL_ROUTE
process.env.MARVIS_COOLDOWN_DISABLE = "1"
process.env.MARVIS_LOG_SERVED = "0"
process.env.MARVIS_REQ_GATE = "on"
process.env.MARVIS_REQ_BURST = "2"
process.env.MARVIS_REQ_WINDOW_MS = "120"
process.env.MARVIS_REQ_INFLIGHT = "2"
process.env.MARVIS_REQ_MAX_WAIT_MS = "2000"

const { loaderHook } = await import("../src/hooks/loader.mjs")

const AUTH = {
  access: "mv_test",
  metadata: { openid: "5A428647C87D7ADC9DF0DC7E192CF0C1", guid: "00112233445566778899aabbccddeeff", loginType: "6" },
}

function body() {
  return JSON.stringify({ model: "main-auto", messages: [{ role: "user", content: "hi" }] })
}

test("loader 并发 3 个请求：前 2 个立即出网，第 3 个等窗口过期", async () => {
  const gateCalls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    gateCalls.push(Date.now())
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const descriptor = await loaderHook()(async () => AUTH)
    const call = () =>
      descriptor.fetch("https://yybadaccess.3g.qq.com/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: body(),
      })
    const t0 = Date.now()
    const all = Promise.all([call(), call(), call()])
    await sleep(50)
    assert.equal(gateCalls.length, 2, "前两个并发应立即出网，第 3 个排队")
    const responses = await all
    assert.equal(responses.length, 3)
    assert.equal(gateCalls.length, 3)
    assert.ok(gateCalls[2] - t0 >= 80, `第 3 个请求应等窗口，实际 ${gateCalls[2] - t0}ms`)
  } finally {
    globalThis.fetch = originalFetch
  }
})
