// tests/request-identity.test.mjs —— single 请求形状的离线锁
//
// 上游从 2026-11-17 起要求 uskey 与本次请求的 bus_info 绑定；2026-12 的可用形状
// 由 magpie-marvis-single 实测确定：
//   scene=chat、MarvisExt 8 段（含 originOpenID）、login-type=6
// 这里只做离线字符串断言，不加载 native、不发网络请求。

import test from "node:test"
import assert from "node:assert/strict"

// 必须在 import 协议模块之前设置：fingerprint 在模块加载时解析 NATIVE_DIR
process.env.MARVIS_ALLOW_RANDOM_USKEY = "1"
process.env.MARVIS_NATIVE_DIR = "Z:\\__no_such_marvis_native__"
process.env.MARVIS_QIMEI36 = "0123456789abcdef0123456789abcdef0123"
process.env.MARVIS_CLIENT_VERSION = "1.60.3700.78"

const { requestIdentity, llmHeaders } = await import("../src/marvis/protocol.mjs")

const acct = Object.freeze({ openid: "o_test", accessToken: "mv_test", guid: "a".repeat(32) })

test("requestIdentity 按固定顺序拼出 7 段 bus_info，scene=chat", () => {
  const id = requestIdentity(acct, { model: "main-auto" })
  const parts = id.busInfo.split("&")
  assert.equal(parts.length, 7)
  assert.match(parts[0], /^marvisAgentTag=main$/)
  assert.match(parts[1], /^marvisConversationID=conv_[0-9a-f]{32}$/)
  assert.match(parts[2], /^marvisResponseID=resp_[0-9a-f]{32}$/)
  assert.match(parts[3], /^marvisScene=chat$/)
  assert.match(parts[4], /^model=main-auto$/)
  assert.match(parts[5], /^nonce=[0-9a-f-]{36}$/)
  assert.match(parts[6], /^originOpenID=o_test$/)
})

test("llmHeaders 的 Marvis-* 头与 bus_info 使用同一组 id", async () => {
  const h = await llmHeaders(acct, { model: "main-auto" })
  assert.equal(h["Marvis-AgentTag"], "main")
  assert.equal(h["Marvis-Scene"], "chat")
  assert.equal(h["Ual-Access-Login-Type"], "6")
  assert.equal(h["Marvis-Model-Level"], "1")
  assert.equal(h["Marvis-Protocol-Version"], "1000")
  assert.match(h["Marvis-Conversation-ID"], /^conv_[0-9a-f]{32}$/)
  assert.match(h["Marvis-Response-ID"], /^resp_[0-9a-f]{32}$/)
  assert.equal(h["Ual-Access-Requestid"], h["Marvis-Response-ID"])
  assert.equal(h["Ual-Access-Openid"], "o_test")
  assert.equal(h["Ual-Access-Guid"], acct.guid)
})

test("MarvisExt 是 single 实测的 8 段字母序结构", async () => {
  const h = await llmHeaders(acct, { model: "main-auto" })
  const extText = h["Ual-Access-MarvisExt"]
  // 紧凑 JSON：不能有空格
  assert.equal(/\s/.test(extText), false)
  const ext = JSON.parse(extText)
  assert.deepEqual(Object.keys(ext), [
    "clientPlatformVersion",
    "clientVersion",
    "guid",
    "nonce",
    "originOpenID",
    "qimei36",
    "reqScene",
    "uskey",
  ])
  assert.equal(ext.guid, acct.guid)
  assert.equal(ext.originOpenID, "o_test")
  assert.equal(ext.reqScene, 1)
  assert.equal(ext.qimei36, process.env.MARVIS_QIMEI36)
  assert.equal(ext.clientVersion, "1.60.3700.78")
  assert.ok(ext.uskey.length > 0)
  // 业务字段一个都不许多：osVersion / taskType / clientPlatform / isIoa 都属于旧形状
  assert.equal("osVersion" in ext, false)
  assert.equal("taskType" in ext, false)
  assert.equal("clientPlatform" in ext, false)
  assert.equal("isIoa" in ext, false)
})

test("每次请求的 conv / resp / nonce 都不同（uskey 不可复用）", async () => {
  const a = await llmHeaders(acct, { model: "main-auto" })
  const b = await llmHeaders(acct, { model: "main-auto" })
  assert.notEqual(a["Marvis-Conversation-ID"], b["Marvis-Conversation-ID"])
  assert.notEqual(a["Marvis-Response-ID"], b["Marvis-Response-ID"])
  assert.notEqual(JSON.parse(a["Ual-Access-MarvisExt"]).nonce, JSON.parse(b["Ual-Access-MarvisExt"]).nonce)
})
