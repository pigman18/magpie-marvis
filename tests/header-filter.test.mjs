process.env.MARVIS_REQ_GATE_DISABLE = "1"
// tests/header-filter.test.mjs —— magpie 注入的 x-magpie-* 头不能转发给上游
//
// 上游按「请求头是不是官方客户端那一套」判风控，多出来的 x-magpie-* 头不发给上游。
// 这里全部离线 mock fetch，不碰真实上游。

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
const DIR = mkdtempSync(join(tmpdir(), "magpie-marvis-header-filter-"))
process.env.MARVIS_COOLDOWN_FILE = join(DIR, "cooldown.json")
after(() => rmSync(DIR, { recursive: true, force: true }))

const { loaderHook } = await import("../src/hooks/loader.mjs")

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

test("x-magpie-* 头不转发给上游，其他调用方头保留", async () => {
  let sentHeaders = null
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    sentHeaders = init?.headers ?? {}
    return new Response(
      JSON.stringify({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "pong" } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  try {
    const describe = await loaderHook({}, {})(async () => AUTH)
    const res = await describe.fetch(CHAT_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-magpie-caller": "claude-desktop",
        "X-Magpie-Fallback": "1",
        "x-request-id": "keep-me",
      },
      body: JSON.stringify({ model: "deepseek-v4.1-flash-official", stream: false, messages: [{ role: "user", content: "pong" }] }),
    })
    assert.equal(res.status, 200)
    const keys = Object.keys(sentHeaders)
    assert.equal(keys.filter((k) => k.toLowerCase().startsWith("x-magpie-")).length, 0, "上游不能收到 x-magpie-* 头")
    assert.equal(sentHeaders["x-request-id"], "keep-me", "普通调用方头照常保留")
  } finally {
    globalThis.fetch = real
  }
})
