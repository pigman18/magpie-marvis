// tests/client-login.test.mjs —— 客户端登录日志解析（2026-12-29 新格式 + 旧格式回退）
//
// 新客户端（MarvisHost.log 2026-12-29）把完整登录态写在
// account.onLoginStateChanged 的 Rust Debug raw_params 里：
//   {"accessToken": String("..."), ..., "guid": String("..."),
//    "loginType": String("Marvis"), "openId": String("..."),
//    "refreshToken": String("..."), "expireTime": Number(...)}
// 旧解析只找 `"Ual-Access-Access-Token":"..."`，会导致本机导入误报「没有登录态」。

import test from "node:test"
import assert from "node:assert/strict"

import { parseClientLog } from "../src/marvis/client-login.mjs"
import { parseLoginState } from "../src/marvis/desktop.mjs"

const OPENID = "55C007F3B8D971353B65C37C1A97B0C1"
const GUID = "a949d269ae2a917892291da2f5e0091e"
const TOKEN = "mv_new_token_1234567890abcdef"
const REFRESH = "C1CFE28F151D71FE11EC5B8C0517A81B"

function newLine(token = TOKEN) {
  return (
    `2026-12-29 01:43:54.412 [PID:5064] [TID:4] INFO xiaobao_gateway::ipc::comm::account_handler - ` +
    `account.onLoginStateChanged: 收到 IPC 推送 callback_id=notify-x raw_params=Some(Object ` +
    `{"accessToken": String("${token}"), "action": String("login"), "expireTime": Number(1801071828), ` +
    `"guid": String("${GUID}"), "loginType": String("Marvis"), "openId": String("${OPENID}"), ` +
    `"qimei36": String("a90c6e86aa47bae547b5073c30001921a518"), "refreshToken": String("${REFRESH}")})`
  )
}

test("parseClientLog：解析 2026-12-29 新 raw_params 登录态", () => {
  const a = parseClientLog([newLine()].join("\n"))
  assert.ok(a)
  assert.equal(a.openid, OPENID)
  assert.equal(a.accessToken, TOKEN)
  assert.equal(a.refreshToken, REFRESH)
  assert.equal(a.guid, GUID)
  assert.equal(a.expiresAt, 1801071828 * 1000)
  assert.equal(a.loginType, "6")
  assert.equal(a.server, "client-log")
})

test("parseClientLog：多条登录记录取最后一条", () => {
  const a = parseClientLog([newLine("mv_old_token"), newLine("mv_latest_token")].join("\n"))
  assert.equal(a.accessToken, "mv_latest_token")
})

test("parseClientLog：旧日志格式仍能回退解析", () => {
  const old = [
    "2026-11-01 00:00:00 INFO account_handler - account.onLoginStateChanged: 解析登录信息成功 " +
      `open_id=${OPENID} login_type=Marvis guid=${GUID} expire_time=1801071828 access_token_len=30`,
    `2026-11-01 00:00:01 INFO emit [agent.action]: {"Ual-Access-Access-Token":"${TOKEN}"}`,
    `2026-11-01 00:00:01 INFO raw "refreshToken":"${REFRESH}"`,
  ].join("\n")
  const a = parseClientLog(old)
  assert.ok(a)
  assert.equal(a.openid, OPENID)
  assert.equal(a.guid, GUID)
  assert.equal(a.accessToken, TOKEN)
})

test("parseLoginState：内存里新版 raw_params 对象也可解析", () => {
  const inner = newLine().slice(newLine().indexOf("Object ") + 7)
  const p = parseLoginState(inner)
  assert.ok(p)
  assert.equal(p.openid, OPENID)
  assert.equal(p.accessToken, TOKEN)
  assert.equal(p.refreshToken, REFRESH)
  assert.equal(p.guid, GUID)
  assert.equal(p.expiresAt, 1801071828 * 1000)
})

test("parseLoginState：无登录态返回 null", () => {
  assert.equal(parseLoginState("nothing here"), null)
  assert.equal(parseClientLog("nothing here"), null)
})
