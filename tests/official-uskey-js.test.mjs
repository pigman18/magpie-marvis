// tests/official-uskey-js.test.mjs —— 纯 JS 离线 524 uskey（官方 TLV 形状）
//
// 只做离线验证：固定向量、TLV 字段回读、随机性与输入校验。
// 官方样本逐字节对拍在开发时用抓包做过，样本含账号/qimei 等敏感值，不入库。

import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"

import {
  mintOfficialUskey,
  officialAppVersion,
  resetOfficialUskeyCache,
  OFFICIAL_USKEY_LENGTH,
  OFFICIAL_TLV_LENGTH,
  OFFICIAL_APP_KEY,
  OFFICIAL_BUS_ID,
  OFFICIAL_SDK_VERSION,
  OFFICIAL_PROCESS_NAME,
  OFFICIAL_DEVICE_MODEL,
  OFFICIAL_LAUNCHER_NAME,
  OFFICIAL_LOG_VERSION,
  OFFICIAL_SANDBOX_FLAG,
} from "../src/marvis/official-uskey.mjs"
import { openUskey } from "../src/marvis/uskey-crypto.mjs"

const QIMEI = "ae4d11adae8bf584ed1aed8730001911ac06"
const BUS_INFO =
  "marvisAgentTag=main&marvisConversationID=11111111-1111-1111-1111-111111111111" +
  "&marvisResponseID=chatcmpl-22222222-2222-2222-2222-222222222222&marvisScene=agent_chat" +
  "&model=main-auto&nonce=33333333-3333-3333-3333-333333333333" +
  "&originOpenID=5A428647C87D7ADC9DF0DC7E192CF0C1"

const VECTOR_OPTS = Object.freeze({
  appVersion: "1.60.38.12",
  nowMs: 1798352334508,
  sessionSec: 1798352334,
  blob: Buffer.from("17983523340204d49856b26b836b00", "hex"),
  rnd8: Buffer.from("3e6dd41ead54ae9c", "hex"),
  dev18: Buffer.from("7858dfa3c1eecee8809544614c37fee570df", "hex"),
  head8: Buffer.from("67c145e4b1bcf720", "hex"),
  flag: 0x4c,
  tlvFirst: 0x43,
})

// 由上面的固定输入生成；同输入必须逐字节复现。
const EXPECTED_VECTOR =
  "CsDVDCERdFlfk7JvxvhCjWRgTBf+4VBfsv/KV2n84ssMn2vNl1v5UJlWFHw29vpVkbjs7KfUX6E/uexdjBxPw148QyORyoANWjbslBQSyF3kbTem9RYl6cVOdiBz7RyBrphWHUuvIgT1pI03Hl4aCg9l9hSrxkj6txrEssVd9DwyWUIEG3N4VrsKd0Rd2u0KFeZnpLkQmDo+5tdRfkonvgWvl2KVnsKOVECiUYMxYpacwNPorGjidO7fbi4E2M5pD4BF311x578DIcEWVqth60lM9Zct1EYdIItswRHrFVNanhOAFrOBlz/vjv3JlhKEtsWrCT28lfWn+slj8ysbGmN13eeaVAPvF86PntTpgTQ4i04AMCiycd3r5En5m314ClIECbEa+DijbQ1p7bXjk8DnflmXpjE1Xbri1Ey7NT8IsnKvCDcx8TQq/TSxuik1STnEq/EFYqcnA5Cv1c20l4vHhGhdImgM6zk/skJWK2s0EUoziNmu60TEPwJYoZxZmpnYzwogbl5="

function readU16(buf, at) {
  return buf.readUInt16BE(at)
}

function parseOfficialTlv(tlv, expectedLen = OFFICIAL_TLV_LENGTH) {
  if (expectedLen != null) assert.equal(tlv.length, expectedLen)
  const len = readU16(tlv, 1)
  assert.equal(len, tlv.length - 3)
  let p = 3
  const take = (n) => {
    const b = tlv.subarray(p, p + n)
    p += n
    return b
  }
  const len16 = () => take(readU16(take(2), 0))
  const len32 = () => take(take(4).readUInt32BE(0))
  const out = {
    first: tlv[0],
    const4: take(4),
    appKey: len16().toString("ascii"),
    appVersion: len16().toString("ascii"),
    busId: len16().toString("ascii"),
    qimei1: len16(),
    busInfoMd5: len16(),
    const3: take(4),
    nowMs: take(8).readBigUInt64BE(0),
    blob: len16(),
    rnd8: len16(),
    sdkVersion: len16().toString("ascii"),
    processName: len32().toString("ascii"),
    qimei2: len16(),
    deviceModel: len32().toString("utf8"),
    const2: take(4),
    weekJson: len16(),
    md5Empty: len16(),
    consumed: p,
  }
  assert.equal(p, tlv.length, "TLV 必须正好解析完")
  return out
}

test("固定向量：同输入逐字节复现 524，且外层 header/dev18 可回读", () => {
  const out = mintOfficialUskey(QIMEI, BUS_INFO, VECTOR_OPTS)
  assert.equal(out.length, OFFICIAL_USKEY_LENGTH)
  assert.equal(out, EXPECTED_VECTOR)
  assert.equal(mintOfficialUskey(QIMEI, BUS_INFO, VECTOR_OPTS), out, "固定随机量必须可复现")

  const { header, dev18, stream } = openUskey(out)
  assert.equal(header.toString("hex"), "030057040111")
  assert.deepEqual(dev18, VECTOR_OPTS.dev18)
  assert.equal(stream[8], VECTOR_OPTS.flag)
  assert.equal(stream[0] & 0x07, 0x07, "官方 head8[0] 低 3 位为 0b111")
  assert.equal(stream[0] & 0xf8, VECTOR_OPTS.head8[0] & 0xf8)
})

test("TLV 字段与官方布局一致：版本/进程名/模型/双 qimei/md5(busInfo)/session 时间", () => {
  const out = mintOfficialUskey(QIMEI, BUS_INFO, VECTOR_OPTS)
  const { stream } = openUskey(out)
  const tlv = stream.subarray(9, 9 + OFFICIAL_TLV_LENGTH)
  const f = parseOfficialTlv(tlv)

  assert.equal(f.first, VECTOR_OPTS.tlvFirst)
  assert.equal(f.const4.toString("hex"), "00000459")
  assert.equal(f.appKey, OFFICIAL_APP_KEY)
  assert.equal(f.appVersion, "1.60.38.12")
  assert.equal(f.busId, OFFICIAL_BUS_ID)
  assert.deepEqual(f.qimei1, Buffer.from(QIMEI, "hex"))
  assert.deepEqual(f.busInfoMd5, createHash("md5").update(BUS_INFO, "utf8").digest())
  assert.equal(f.const3.toString("hex"), "00000003")
  assert.equal(f.nowMs, BigInt(VECTOR_OPTS.nowMs))
  assert.deepEqual(f.blob, VECTOR_OPTS.blob)
  assert.deepEqual(f.rnd8, VECTOR_OPTS.rnd8)
  assert.equal(f.sdkVersion, OFFICIAL_SDK_VERSION)
  assert.equal(f.processName, OFFICIAL_PROCESS_NAME)
  assert.deepEqual(f.qimei2, Buffer.from(QIMEI, "hex"))
  assert.equal(f.deviceModel, OFFICIAL_DEVICE_MODEL)
  assert.equal(f.const2.toString("hex"), "00000002")
  assert.equal(f.md5Empty.toString("hex"), createHash("md5").update("").digest("hex"))

  const week = JSON.parse(f.weekJson.toString("utf8"))
  assert.equal(week["1"], OFFICIAL_LOG_VERSION)
  assert.equal(week["15"], OFFICIAL_SANDBOX_FLAG)
  assert.equal(week["2"], VECTOR_OPTS.sessionSec)
  assert.equal(week["8"], OFFICIAL_LAUNCHER_NAME)
  for (const k of ["10", "11", "12", "13", "5", "6", "7"]) assert.equal(week[k], 0)
  assert.equal(week["3"], 3)
  assert.equal(week["4"], 1)
  assert.equal(week["14"], "")
})

test("不传固定随机量：每次都是 524 且互不相同；qimei 大小写不敏感", () => {
  const a = mintOfficialUskey(QIMEI, BUS_INFO)
  const b = mintOfficialUskey(QIMEI, BUS_INFO)
  assert.equal(a.length, 524)
  assert.equal(b.length, 524)
  assert.notEqual(a, b)
  assert.equal(mintOfficialUskey(QIMEI.toUpperCase(), BUS_INFO, VECTOR_OPTS), EXPECTED_VECTOR)
})

test("busInfo / session 时间变化会改变 TLV；非法输入直接抛错", () => {
  const base = mintOfficialUskey(QIMEI, BUS_INFO, VECTOR_OPTS)
  const otherBus = mintOfficialUskey(
    QIMEI,
    BUS_INFO.replace("model=main-auto", "model=hy4"),
    VECTOR_OPTS,
  )
  assert.notEqual(base, otherBus)

  const later = mintOfficialUskey(QIMEI, BUS_INFO, {
    ...VECTOR_OPTS,
    sessionSec: VECTOR_OPTS.sessionSec + 60,
    blob: Buffer.from("17983523940204d49856b26b836b00", "hex"),
  })
  assert.notEqual(base, later)

  for (const bad of ["", "abc", "g".repeat(36), "0".repeat(35), QIMEI + "00"]) {
    assert.throws(() => mintOfficialUskey(bad, BUS_INFO), /qimei36|36 位/, JSON.stringify(bad))
  }
  assert.throws(() => mintOfficialUskey(QIMEI, ""), /busInfo/)
  assert.throws(() => mintOfficialUskey(QIMEI, BUS_INFO, { dev18: Buffer.alloc(17) }), /dev18/)
  assert.throws(() => mintOfficialUskey(QIMEI, BUS_INFO, { blob: Buffer.alloc(14) }), /blob/)
  assert.throws(() => mintOfficialUskey(QIMEI, BUS_INFO, { rnd8: Buffer.alloc(7) }), /rnd8/)
  assert.throws(() => mintOfficialUskey(QIMEI, BUS_INFO, { ...VECTOR_OPTS, nowMs: -1 }), /nowMs/)
  assert.throws(() => mintOfficialUskey(QIMEI, BUS_INFO, { ...VECTOR_OPTS, nowMs: 1.5 }), /nowMs/)
  assert.throws(
    () => mintOfficialUskey(QIMEI, BUS_INFO, { ...VECTOR_OPTS, sessionSec: -1 }),
    /sessionSec/,
  )
})

test("官方产品版本：显式 MARVIS_APP_VERSION 优先，版本长度变化时 TLV/uskey 长度随之变化", () => {
  const saved = process.env.MARVIS_APP_VERSION
  try {
    process.env.MARVIS_APP_VERSION = "9.9.9.9"
    resetOfficialUskeyCache()
    assert.equal(officialAppVersion(), "9.9.9.9")
    const out = mintOfficialUskey(QIMEI, BUS_INFO, { ...VECTOR_OPTS, appVersion: undefined })
    assert.notEqual(out.length, OFFICIAL_USKEY_LENGTH, "9.9.9.9 不是 10 字符，长度应变化")
    const { stream } = openUskey(out)
    const tlvLen = stream.readUInt16BE(10) + 3
    const tlv = stream.subarray(9, 9 + tlvLen)
    assert.equal(parseOfficialTlv(tlv, null).appVersion, "9.9.9.9")
  } finally {
    if (saved === undefined) delete process.env.MARVIS_APP_VERSION
    else process.env.MARVIS_APP_VERSION = saved
    resetOfficialUskeyCache()
  }
  assert.match(officialAppVersion(), /^\d+\.\d+\.\d+\.\d+$/)
})
