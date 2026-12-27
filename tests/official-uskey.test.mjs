// tests/official-uskey.test.mjs —— 官方沙箱 uskey 链路注册与本地集成测试
//
// 普通单测只检查常量/模式映射；真实沙箱出票默认 skip，
// 需要 MARVIS_TEST_OFFICIAL_USKEY=1 且本机装有最新版 Marvis 客户端（Windows）。

import test from "node:test"
import assert from "node:assert/strict"

delete process.env.MARVIS_USKEY_BUSID
delete process.env.MARVIS_USKEY_URL
delete process.env.MARVIS_ALLOW_RANDOM_USKEY

const fp = await import("../src/marvis/fingerprint.mjs")
const { requestIdentity, marvisExt } = await import("../src/marvis/protocol.mjs")
const { openUskey } = await import("../src/marvis/uskey-crypto.mjs")
const { OFFICIAL_TLV_LENGTH } = await import("../src/marvis/official-uskey.mjs")

const BUS_INFO =
  "marvisAgentTag=main&marvisConversationID=conv_test&marvisResponseID=resp_test" +
  "&marvisScene=agent_chat&model=main-auto&nonce=nonce_test" +
  "&originOpenID=5A428647C87D7ADC9DF0DC7E192CF0C1"

test("官方链路默认 busiid=7800255，模式映射 auto/official/offline/local", () => {
  assert.equal(fp.OFFICIAL_USKEY_BUS_ID, "7800255")
  assert.equal(fp.USKEY_BUS_ID, "7800255")
  const saved = process.env.MARVIS_USKEY_MODE
  try {
    delete process.env.MARVIS_USKEY_MODE
    assert.equal(fp.uskeyMode(), "auto")
    process.env.MARVIS_USKEY_MODE = "native"
    assert.equal(fp.uskeyMode(), "official")
    process.env.MARVIS_USKEY_MODE = "official"
    assert.equal(fp.uskeyMode(), "official")
    process.env.MARVIS_USKEY_MODE = "offline"
    assert.equal(fp.uskeyMode(), "offline")
    process.env.MARVIS_USKEY_MODE = "js"
    assert.equal(fp.uskeyMode(), "offline")
    process.env.MARVIS_USKEY_MODE = "local"
    assert.equal(fp.uskeyMode(), "local")
  } finally {
    if (saved === undefined) delete process.env.MARVIS_USKEY_MODE
    else process.env.MARVIS_USKEY_MODE = saved
  }
})

test("offline 模式：只靠 qimei36 纯 JS 出 524，不启动官方 sandbox", async () => {
  const savedMode = process.env.MARVIS_USKEY_MODE
  const savedQimei = process.env.MARVIS_QIMEI36
  process.env.MARVIS_USKEY_MODE = "offline"
  process.env.MARVIS_QIMEI36 = "ae4d11adae8bf584ed1aed8730001911ac06"
  try {
    const ticket = await fp.getUskey(BUS_INFO, "1.60.3800.870", { login_type: "6" })
    assert.equal(ticket.length, fp.OFFICIAL_USKEY_LENGTH)
    const status = fp.fingerprintStatus()
    assert.equal(status.mode, "offline")
    assert.equal(status.offlineReady, true)
    assert.equal(status.backend, "offline")
    assert.match(fp.fingerprintHint(), /纯 JS 离线/)
  } finally {
    if (savedMode === undefined) delete process.env.MARVIS_USKEY_MODE
    else process.env.MARVIS_USKEY_MODE = savedMode
    if (savedQimei === undefined) delete process.env.MARVIS_QIMEI36
    else process.env.MARVIS_QIMEI36 = savedQimei
  }
})

test("offline 模式下 MarvisExt 的 qimei36 与 uskey 内嵌值一致", async () => {
  const savedMode = process.env.MARVIS_USKEY_MODE
  const savedQimei = process.env.MARVIS_QIMEI36
  const qimei = "ae4d11adae8bf584ed1aed8730001911ac06"
  process.env.MARVIS_USKEY_MODE = "offline"
  process.env.MARVIS_QIMEI36 = qimei
  try {
    const acct = {
      openid: "5A428647C87D7ADC9DF0DC7E192CF0C1",
      guid: "00112233445566778899aabbccddeeff",
    }
    const identity = requestIdentity(acct, { model: "main-auto" })
    const ext = JSON.parse(await marvisExt(acct, identity))
    assert.equal(ext.qimei36, qimei)
    assert.equal(ext.uskey.length, fp.OFFICIAL_USKEY_LENGTH)
    const { stream } = openUskey(ext.uskey)
    const tlv = stream.subarray(9, 9 + OFFICIAL_TLV_LENGTH)
    // TLV 偏移：qimei 第一次在 0x30、第二次在 0x99（见 official-uskey.mjs 字段表）
    assert.deepEqual(tlv.subarray(0x30, 0x42), Buffer.from(qimei, "hex"))
    assert.deepEqual(tlv.subarray(0x99, 0xab), Buffer.from(qimei, "hex"))
  } finally {
    if (savedMode === undefined) delete process.env.MARVIS_USKEY_MODE
    else process.env.MARVIS_USKEY_MODE = savedMode
    if (savedQimei === undefined) delete process.env.MARVIS_QIMEI36
    else process.env.MARVIS_QIMEI36 = savedQimei
  }
})

test("offline 模式：40 位 qimei 明确提示需要 36 位", async () => {
  const savedMode = process.env.MARVIS_USKEY_MODE
  const savedQimei = process.env.MARVIS_QIMEI36
  process.env.MARVIS_USKEY_MODE = "offline"
  process.env.MARVIS_QIMEI36 = "a".repeat(40)
  try {
    await assert.rejects(
      () => fp.getUskey(BUS_INFO, "1.60.3800.870", { login_type: "6" }),
      /40 位/,
    )
  } finally {
    if (savedMode === undefined) delete process.env.MARVIS_USKEY_MODE
    else process.env.MARVIS_USKEY_MODE = savedMode
    if (savedQimei === undefined) delete process.env.MARVIS_QIMEI36
    else process.env.MARVIS_QIMEI36 = savedQimei
  }
})

const ready = process.platform === "win32" && fp.officialUskeyReady()
const skipReason =
  process.env.MARVIS_TEST_OFFICIAL_USKEY !== "1"
    ? "设置 MARVIS_TEST_OFFICIAL_USKEY=1 才跑本机官方沙箱集成测试"
    : !ready
      ? "本机没有可用的官方客户端（win32-native + sandbox_launcher）"
      : false

test("official 模式经官方 sandbox 现签 524 字符 uskey（离线，不访问网络）", { skip: skipReason }, async () => {
  const savedMode = process.env.MARVIS_USKEY_MODE
  process.env.MARVIS_USKEY_MODE = "official"
  try {
    const [a, b] = await Promise.all([
      fp.getUskey(BUS_INFO, "1.60.3800.870", { login_type: "6" }),
      fp.getUskey(BUS_INFO.replaceAll("conv_test", "conv_test2"), "1.60.3800.870", { login_type: "6" }),
    ])
    for (const ticket of [a, b]) {
      assert.equal(ticket.length, fp.OFFICIAL_USKEY_LENGTH)
      assert.match(ticket, /^[A-Za-z0-9+/]+={0,2}$/)
    }
    assert.notEqual(a, b, "每次出票都应是新的 uskey")
    delete process.env.MARVIS_USKEY_MODE
    const autoTicket = await fp.getUskey(
      BUS_INFO.replaceAll("conv_test", "conv_auto"),
      "1.60.3800.870",
      { login_type: "6" },
    )
    assert.equal(autoTicket.length, fp.OFFICIAL_USKEY_LENGTH, "默认 auto 在 Windows 应优先走官方沙箱")
    process.env.MARVIS_USKEY_MODE = "official"
    const status = fp.fingerprintStatus()
    assert.equal(status.mode, "official")
    assert.equal(status.officialReady, true)
    assert.equal(status.backend, "official")
  } finally {
    if (savedMode === undefined) delete process.env.MARVIS_USKEY_MODE
    else process.env.MARVIS_USKEY_MODE = savedMode
  }
})
