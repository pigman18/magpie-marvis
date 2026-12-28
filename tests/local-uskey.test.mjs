// tests/local-uskey.test.mjs —— 纯 JS 本地 504 uskey（MiraiHub 算法）单元测试
//
// ⚠ 504 本地算法仅保留用于单元测试对拍；运行时（fingerprint/protocol）不会调用本文件。
//
// 固定向量来自参考实现（MiraiHub / facron2004/magpie-marvis）对拍结果；
// 同一组输入与随机量必须逐字节复现 504 字符输出。全部离线，不发网络请求。

import test from "node:test"
import assert from "node:assert/strict"

process.env.MARVIS_NATIVE_DIR = "Z:\\__no_such_marvis_native__"
delete process.env.MARVIS_USKEY_URL
delete process.env.MARVIS_ALLOW_RANDOM_USKEY

const { mintUskey, USKEY_LENGTH } = await import("../src/marvis/local-uskey.mjs")

const QIMEI = "ae4d11adae8bf584ed1aed8730001911ac06"
const BUS_INFO =
  "marvisAgentTag=main&marvisConversationID=11111111-1111-1111-1111-111111111111" +
  "&marvisResponseID=chatcmpl-22222222-2222-2222-2222-222222222222&marvisScene=agent_chat" +
  "&model=main-auto&nonce=33333333-3333-3333-3333-333333333333" +
  "&originOpenID=5A428647C87D7ADC9DF0DC7E192CF0C1"
const EXPECTED_VECTOR =
  "CsDVDCERCDEhO0RXZqdHpao9xP2v/sCRz4BrkuMroOsDT+EMJzY9DQ1VK+3zb8Sd9WhxTtOW/4wP1eOwgKDYLjP4AA0Gw8t69VJXFKeuKrUSKafnRm3AjaNjNnuFuc/i/xThEgb/XlfsRv8ZI9E6BJgJhtfhO29QyqTS2hBhP6NSjOv/Pmrxdx67DGx7Bbub7GfomozZ4+fFwFXltwakUcoDkHSMuvtPUe3EtUS6uoQ07FLuH446p4+IG50mbqjhgiel3GCJHH/zavLMB0nLsOX0GYdw//93Ee8g59hok6AHuZMjp7pryVPc2NS/FGQ3VvZ6a4UCTW6nJrNvTBzJrXApOGJNgf8LwQBvlgWEhaTCqG/SQu2+ip/2Vt8X+hu+q2B1iMJFYdrsr+j0RxfIm/jUgBwG4ZxeQ+IEF26ZG8gwCCTG6u4xK0EPHsedTgAxcfDZw4Ai/0WfawJ7uwu6iMINwNoY6VXxz7kfifhRJ/IPNrUcHwh8XQ=="

const VECTOR_OPTS = Object.freeze({
  nowMs: 1794924501000,
  dev18: Buffer.from("00112233445566778899aabbccddeeff0011", "hex"),
  rnd8: Buffer.from("0102030405060708", "hex"),
  blob: Buffer.from("179492450109739ef1cc1bc86f3100", "hex").subarray(0, 15),
  anchorSec: 1794924501,
})

test("固定向量：同输入逐字节复现 504 字符", () => {
  const out = mintUskey(QIMEI, BUS_INFO, VECTOR_OPTS)
  assert.equal(out.length, USKEY_LENGTH)
  assert.equal(out.length, 504)
  assert.equal(out, EXPECTED_VECTOR)
  assert.equal(mintUskey(QIMEI, BUS_INFO, VECTOR_OPTS), out, "固定随机量必须可复现")
})

test("不传固定随机量：每次生成不同但都是 504 字符，qimei36 大小写不敏感", () => {
  const a = mintUskey(QIMEI, BUS_INFO)
  const b = mintUskey(QIMEI, BUS_INFO)
  assert.equal(a.length, 504)
  assert.equal(b.length, 504)
  assert.notEqual(a, b)
  assert.equal(mintUskey(QIMEI.toUpperCase(), BUS_INFO, VECTOR_OPTS), EXPECTED_VECTOR)
})

test("busInfo 变化会改变 uskey；非法 qimei36 / 空 busInfo 直接抛错", () => {
  const base = mintUskey(QIMEI, BUS_INFO, VECTOR_OPTS)
  const other = mintUskey(QIMEI, BUS_INFO.replace("model=main-auto", "model=hy4"), VECTOR_OPTS)
  assert.notEqual(base, other)
  for (const bad of ["", "abc", "g".repeat(36), "0".repeat(35), QIMEI + "00"]) {
    assert.throws(() => mintUskey(bad, BUS_INFO), /qimei36|36 位/, JSON.stringify(bad))
  }
  assert.throws(() => mintUskey(QIMEI, ""), /busInfo/)
})
