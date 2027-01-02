// tests/nas-login.test.mjs —— NAS 扫码登录（loginType=6）离线契约锁
//
// 覆盖：
//   · buildNasAuthorizeUrl / extractNasToken（QQ、微信、URL、裸 token）
//   · claimNasLogin / refreshNasToken（/v3 端点、签名头、claim 不带 Marvis-Auth-Type）
//   · llmHeaders loginType=6：极简 MarvisExt、无 qimei/uskey、NAS 签名头
//   · businessHeaders loginType=6：/v3 带 Marvis-Auth-Type: nas
//   · methods() 前两条为 NAS 扫码登录，callback 领取后落 metadata.loginType=6
//   · refreshHook NAS 分支走 /v3/marvis_refresh_token

import test from "node:test"
import assert from "node:assert/strict"

process.env.MARVIS_USKEY_MODE = "offline"
process.env.MARVIS_QIMEI36 = "0123456789abcdef0123456789abcdef0123"
process.env.MARVIS_NATIVE_DIR = "Z:\\__no_such_marvis_native__"
process.env.MARVIS_CLIENT_ROOT = "Z:\\__no_such_marvis_client__"
process.env.MARVIS_LOGIN_INIT_DIAGNOSTIC = "off"
delete process.env.MARVIS_MODEL_ROUTE

const {
  nasEncryptCallbackUrl,
  nasLoginSign,
  nasLlmSignature,
  llmHeaders,
  businessHeaders,
} = await import("../src/marvis/protocol.mjs")
const {
  generateNasState,
  buildNasAuthorizeUrl,
  extractNasToken,
  claimNasLogin,
  refreshNasToken,
} = await import("../src/marvis/nas.mjs")
const { methods, NAS_CALLBACK, NAS_CALLBACK_PATTERN } = await import("../src/hooks/methods.mjs")
const { refreshHook } = await import("../src/hooks/refresh.mjs")

const GUID = "0123456789abcdef0123456789abcdef"
const OPENID = "0A1B2C3D4E5F60718293A4B5C6D7E8F9"
const NAS_TOKEN = "nas_token_test_1234567890abcdef"

function stubFetch(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init: init ?? {}, body: init?.body ? JSON.parse(init.body) : null })
    return handler(String(url), init ?? {})
  }
  return { calls, restore: () => (globalThis.fetch = real) }
}
function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

test("NAS 协议原语：callback_url 加密、login sign、LLM sign 形状", () => {
  const cipher = nasEncryptCallbackUrl("https://yybadaccess.3g.qq.com/oauth.html")
  assert.match(cipher, /^[0-9a-f]+$/)
  assert.ok(cipher.length >= (12 + 16) * 2, "AES-256-GCM 输出至少包含 nonce+tag")
  const sign = nasLoginSign({ callbackUrl: cipher, guid: GUID, loginType: "QC", state: "1.1234567890123456" })
  assert.match(sign, /^[0-9a-f]{64}$/)
  assert.equal(
    sign,
    nasLoginSign({ callbackUrl: cipher, guid: GUID, loginType: "QC", state: "1.1234567890123456" }),
    "同输入签名稳定",
  )
  const llmSign = nasLlmSignature("1700000000000", "marvis_nas_llm", "nonce", GUID, OPENID)
  assert.match(llmSign, /^[0-9a-f]{32}$/)
})

test("buildNasAuthorizeUrl：QQ / 微信授权页都带 client_type=nas、callback_url 密文与 sign", () => {
  const state = generateNasState()
  assert.match(state, /^\d+\.\d{16}$/)
  for (const [loginType, host] of [["QC", "graph.qq.com"], ["WX", "open.weixin.qq.com"]]) {
    const url = new URL(buildNasAuthorizeUrl(loginType, GUID, state))
    assert.equal(url.host, host)
    const redirect = new URL(url.searchParams.get("redirect_uri"))
    assert.equal(`${redirect.origin}${redirect.pathname}`, "https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth")
    assert.equal(redirect.searchParams.get("login_type"), loginType)
    assert.equal(redirect.searchParams.get("client_type"), "nas")
    assert.equal(redirect.searchParams.get("guid"), GUID)
    assert.equal(url.searchParams.get("state"), state, "state 在授权页外层 URL 上")
    assert.match(redirect.searchParams.get("callback_url"), /^[0-9a-f]+$/)
    assert.match(redirect.searchParams.get("sign"), /^[0-9a-f]{64}$/)
    assert.equal(redirect.searchParams.get("signature_version"), "v1")
    if (loginType === "QC") assert.ok(url.searchParams.get("client_id"))
    else assert.ok(url.searchParams.get("appid"))
  }
})

test("extractNasToken：整条回调地址 / 片段 / 裸 token 都能取，垃圾返回空", () => {
  assert.equal(extractNasToken(`https://yybadaccess.3g.qq.com/oauth.html?nas_token=${NAS_TOKEN}`), NAS_TOKEN)
  assert.equal(extractNasToken(`xxx?foo=1&nas_token=${NAS_TOKEN}&bar=2`), NAS_TOKEN)
  assert.equal(extractNasToken(NAS_TOKEN), NAS_TOKEN)
  assert.equal(extractNasToken("https://example.com/oauth.html"), "")
  assert.equal(extractNasToken(""), "")
})

test("claimNasLogin：POST /v3/marvis_nas_login_claim，不带 Marvis-Auth-Type，返回 loginType=6 账号", async () => {
  const s = stubFetch((url) => {
    assert.match(url, /\/v3\/marvis_nas_login_claim$/)
    return json({
      code: 0,
      access_token: "mv_NAS_TOKEN",
      login_info: { open_id: OPENID, expire_time: 1800000000, nickname: "测试号", avatar: "" },
    })
  })
  try {
    const acct = await claimNasLogin(NAS_TOKEN, GUID)
    assert.equal(s.calls.length, 1)
    const headers = new Headers(s.calls[0].init.headers)
    assert.equal(headers.get("marvis-auth-type"), null, "claim 不能带 Marvis-Auth-Type: nas（会 -107）")
    assert.match(headers.get("ual-access-signature"), /^[0-9a-f]{32}$/)
    assert.equal(headers.get("ual-access-businessid"), "marvis_client")
    assert.deepEqual(s.calls[0].body, { nas_token: NAS_TOKEN })
    assert.equal(acct.openid, OPENID)
    assert.equal(acct.accessToken, "mv_NAS_TOKEN")
    assert.equal(acct.loginType, "6")
    assert.equal(acct.guid, GUID)
    assert.equal(acct.expiresAt, 1800000000 * 1000)
  } finally {
    s.restore()
  }
})

test("refreshNasToken：POST /v3/marvis_refresh_token，带 Marvis-Auth-Type: nas，返回新有效期", async () => {
  const s = stubFetch((url) => {
    assert.match(url, /\/v3\/marvis_refresh_token$/)
    return json({ code: 0, user_info: { access_token: "mv_NAS_TOKEN", expires_in: 7200 } })
  })
  try {
    const out = await refreshNasToken({ openid: OPENID, guid: GUID, accessToken: "mv_NAS_TOKEN" })
    const headers = new Headers(s.calls[0].init.headers)
    assert.equal(headers.get("marvis-auth-type"), "nas", "NAS 续期必须带 Marvis-Auth-Type: nas")
    assert.equal(s.calls[0].body.userInfo.openId, OPENID)
    assert.equal(s.calls[0].body.userInfo.guid, GUID)
    assert.equal(s.calls[0].body.userInfo.accessToken, "mv_NAS_TOKEN")
    assert.equal(out.accessToken, "mv_NAS_TOKEN")
    assert.ok(out.expiresAt > Date.now() + 7000_000 && out.expiresAt < Date.now() + 7400_000)
  } finally {
    s.restore()
  }
})

test("llmHeaders：loginType=6 走 NAS 头（无 qimei/uskey），loginType=1 仍走原 OAuth 头", async () => {
  const nas = { openid: OPENID, accessToken: "mv_NAS_TOKEN", guid: GUID, loginType: "6", nas: true }
  const h = await llmHeaders(nas, { model: "main-auto", conversationId: "conv_" + "a".repeat(32), responseId: "resp_" + "b".repeat(32) })
  assert.equal(h["Marvis-Auth-Type"], "nas")
  assert.match(h["Marvis-Nas-Timestamp"], /^\d{13}$/)
  assert.match(h["Marvis-Nas-Nonce"], /^[0-9a-f-]{36}$/)
  assert.match(h["Marvis-Nas-Signature"], /^[0-9a-f]{32}$/)
  assert.equal(h["X-Stainless-OS"], "Linux")
  assert.equal(h["X-Stainless-Arch"], "x64")
  assert.equal(h["X-Stainless-Runtime-Version"], "3.11.2")
  const ext = JSON.parse(h["Ual-Access-MarvisExt"])
  assert.deepEqual(Object.keys(ext), ["guid", "reqScene", "taskType", "clientVersion", "clientPlatform"])
  assert.equal(ext.guid, GUID)
  assert.equal(ext.clientVersion, "a72ff3ef")
  assert.equal(ext.clientPlatform, "linux_fn")
  assert.equal("qimei36" in ext, false)
  assert.equal("uskey" in ext, false)

  const oauth = await llmHeaders({ openid: OPENID, accessToken: "T", guid: GUID, loginType: "1" }, { model: "main-auto" })
  assert.equal("Marvis-Auth-Type" in oauth, false)
  assert.equal("Marvis-Nas-Signature" in oauth, false)
  assert.equal(JSON.parse(oauth["Ual-Access-MarvisExt"]).uskey.length, 524)
})

test("businessHeaders：loginType=6 带 Marvis-Auth-Type: nas，OAuth 不带", () => {
  const nas = businessHeaders({ openid: OPENID, accessToken: "mv_T", guid: GUID, loginType: "6", nas: true }, { query: "{}", method: "POST" })
  assert.equal(nas["Marvis-Auth-Type"], "nas")
  const oauth = businessHeaders({ openid: OPENID, accessToken: "T", guid: GUID, loginType: "1" }, { query: "{}", method: "POST" })
  assert.equal("Marvis-Auth-Type" in oauth, false)
})

test("NAS 回调判据：匹配 oauth.html?nas_token=…，不误匹配授权页 URL", () => {
  assert.equal(NAS_CALLBACK_PATTERN, "*oauth.html*")
  assert.equal(NAS_CALLBACK.test("https://yybadaccess.3g.qq.com/oauth.html?nas_token=abc"), true)
  assert.equal(NAS_CALLBACK.test("https://yybadaccess.3g.qq.com/oauth.html?foo=1&nas_token=abc"), true)
  assert.equal(NAS_CALLBACK.test("https://graph.qq.com/oauth2.0/authorize?redirect_uri=https%3A%2F%2Fyybadaccess.3g.qq.com%2Fmarvis_client_login%2Fmarvis_oauth"), false)
})

test("methods()：前两条为 NAS 自动抓取登录；手动粘贴入口仍保留且 callback 可领取", async () => {
  const list = methods()
  for (const [idx, platform] of [[0, "QQ"], [1, "微信"]]) {
    const m = list[idx]
    assert.match(m.label, /NAS 方式/)
    assert.match(m.label, /自动抓取/)
    assert.match(m.label, new RegExp(platform))
    const auth = await m.authorize()
    assert.equal(auth.opened, true, "自动抓取由插件自己打开隔离浏览器")
    assert.equal(auth.method, "auto")
    assert.equal(typeof auth.callback, "function")
    assert.match(auth.url, platform === "QQ" ? /graph\.qq\.com/ : /open\.weixin\.qq\.com/)
  }

  const manuals = list.filter((m) => m.label.includes("NAS 方式") && m.label.includes("粘贴"))
  assert.equal(manuals.length, 2, "保留无浏览器环境的手动粘贴 NAS 兜底")
  for (const [idx, platform] of [[0, "QQ"], [1, "微信"]]) {
    const m = manuals[idx]
    assert.match(m.label, new RegExp(platform))
    const auth = await m.authorize()
    assert.equal(auth.method, "code")
    assert.equal(auth.opened, undefined)
    assert.match(auth.url, platform === "QQ" ? /graph\.qq\.com/ : /open\.weixin\.qq\.com/)

    const s = stubFetch((url) => {
      if (url.includes("/v3/marvis_nas_login_claim")) {
        return json({ code: 0, access_token: "mv_NAS_TOKEN", login_info: { open_id: OPENID, expire_time: 1800000000 } })
      }
      if (url.includes("marvis_get_user_info")) {
        return json({ ret: 0, nick_name: "测试昵称", head_img_url: "" })
      }
      return json({ code: 0, ret: 0 })
    })
    try {
      const res = await auth.callback("https://yybadaccess.3g.qq.com/oauth.html?nas_token=" + NAS_TOKEN)
      assert.equal(res.type, "success")
      assert.equal(res.access, "mv_NAS_TOKEN")
      assert.ok(res.refresh, "refresh 字段不能为空，否则 magpie 不落盘账号")
      assert.equal(res.metadata.loginType, "6")
      assert.equal(res.metadata.nas, true)
      assert.equal(res.metadata.guid.length, 32)
      assert.match(res.accountId, platform === "QQ" ? /^QQ·/ : /^微信·/)
      assert.equal(s.calls[0].url.includes("/v3/marvis_nas_login_claim"), true)
    } finally {
      s.restore()
    }
  }
})

test("refreshHook：loginType=6 且 refresh 为空时走 NAS 续期，不要求 refreshToken", async () => {
  const s = stubFetch((url) => {
    assert.match(url, /\/v3\/marvis_refresh_token$/)
    return json({ code: 0, user_info: { access_token: "mv_NAS_NEW", expires_in: 7200 } })
  })
  try {
    const out = await refreshHook()(
      {
        access: "mv_NAS_OLD",
        refresh: "",
        metadata: { openid: OPENID, guid: GUID, loginType: "6", nas: true, nickname: "测试" },
      },
      { id: "marvis" },
    )
    assert.equal(out.access, "mv_NAS_NEW")
    assert.equal(out.metadata.loginType, "6")
    assert.ok(out.expires > Date.now() + 7000_000)
    const headers = new Headers(s.calls[0].init.headers)
    assert.equal(headers.get("marvis-auth-type"), "nas")
  } finally {
    s.restore()
  }
})
