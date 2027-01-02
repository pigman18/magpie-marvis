// NAS 登录（loginType=6）—— 纯 JS 复刻官方客户端，不依赖本机 Marvis 客户端
//
// 流程：
//   1. buildNasAuthorizeUrl：生成带 callback_url 密文 + sign 的微信/QQ 扫码页
//   2. 用户扫码确认后，浏览器停在 https://yybadaccess.3g.qq.com/oauth.html?nas_token=…
//   3. 把该地址（或 nas_token）交给 claimNasLogin → /v3/marvis_nas_login_claim
//      返回 login_info + access_token（2 小时），再用 refreshNasToken 续期。
//
// 签名密钥与加密算法与 libmarvis_crypto.so 逐字节一致（见 protocol.mjs）。

import { randomInt } from "node:crypto"
import { BASE, WX_APP_ID, QQ_APP_ID, BROWSER_UA } from "../context.mjs"
import { nasEncryptCallbackUrl, nasLoginSign, ualSignature } from "./protocol.mjs"

const BUSINESS_ID = "marvis_client"
const LOGIN_CALLBACK = `${BASE}/marvis_client_login/marvis_oauth`
const CLAIM_PATH = "/v3/marvis_nas_login_claim"
const REFRESH_PATH = "/v3/marvis_refresh_token"

/** 官方 state 格式：整数 0-99 + '.' + 16 位随机数字 */
export function generateNasState() {
  let frac = ""
  for (let i = 0; i < 16; i++) frac += String(randomInt(0, 10))
  return `${randomInt(0, 100)}.${frac}`
}

/**
 * 拼 NAS 登录二维码页地址。
 * @param {"QC"|"WX"} loginType
 * @param {string} guid
 * @param {string} state
 * @returns {string}
 */
export function buildNasAuthorizeUrl(loginType, guid, state) {
  const lt = loginType === "QQ" ? "QC" : loginType
  const callbackUrl = `${BASE}/oauth.html`
  const cbCipher = nasEncryptCallbackUrl(callbackUrl)
  const sign = nasLoginSign({ callbackUrl: cbCipher, guid, loginType: lt, state })
  const loginCallback = new URL(LOGIN_CALLBACK)
  const params = {
    login_type: lt,
    domain: lt === "QC" ? "graph.qq.com" : "open.weixin.qq.com",
    appid: lt === "QC" ? QQ_APP_ID : WX_APP_ID,
    guid,
    client_type: "nas",
    callback_url: cbCipher,
    sign,
    signature_version: "v1",
  }
  for (const [k, v] of Object.entries(params)) loginCallback.searchParams.set(k, v)

  if (lt === "QC") {
    const url = new URL("https://graph.qq.com/oauth2.0/authorize")
    url.searchParams.set("which", "Login")
    url.searchParams.set("display", "pc")
    url.searchParams.set("response_type", "code")
    url.searchParams.set("client_id", QQ_APP_ID)
    url.searchParams.set("redirect_uri", loginCallback.toString())
    url.searchParams.set("state", state)
    return url.toString()
  }
  const url = new URL("https://open.weixin.qq.com/connect/qrconnect")
  url.searchParams.set("appid", WX_APP_ID)
  url.searchParams.set("redirect_uri", loginCallback.toString())
  url.searchParams.set("response_type", "code")
  url.searchParams.set("scope", "snsapi_login")
  url.searchParams.set("state", state)
  url.hash = "wechat_redirect"
  return url.toString()
}

/**
 * 从用户粘贴的文本中取 nas_token：
 *   完整回调地址 oauth.html?nas_token=… / nas_token=… 片段 / 裸 token。
 * @param {unknown} input
 * @returns {string}
 */
export function extractNasToken(input) {
  const s = String(input ?? "").trim()
  if (!s) return ""
  try {
    const u = new URL(s)
    const t = u.searchParams.get("nas_token")
    if (t) return t
  } catch {}
  const m = /[?&]nas_token=([^&\s"'#]+)/.exec(s)
  if (m) return decodeURIComponent(m[1])
  if (/^[A-Za-z0-9_-]{30,80}$/.test(s)) return s
  return ""
}

/**
 * UAL 业务签名头（accessKeyId=marvis_client，即 ualSignature 内置 ACCESS_KEY）。
 * ⚠ claim 不能带 Marvis-Auth-Type: nas —— 带了上游回 -107「nas login ticket is invalid or expired」
 *   （实测同一 ticket 无此头 200 / 有头 -107）；refresh 必须带（否则 401）。
 */
function nasUalHeaders(body, withNasAuth) {
  const ts = String(Date.now())
  const nonce = String(Math.floor(Math.random() * 10000))
  return {
    "Content-Type": "application/json",
    // 官方 postJson 用 undici 默认 UA；实测 Chrome UA 可用，Marvis Electron UA + Accept 头会被拒
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Ual-Access-Businessid": BUSINESS_ID,
    "Ual-Access-Timestamp": ts,
    "Ual-Access-Nonce": nonce,
    "Ual-Access-Signature": ualSignature(body, ts, nonce),
    ...(withNasAuth ? { "Marvis-Auth-Type": "nas" } : {}),
  }
}

async function postNas(path, payload, { withNasAuth = true } = {}) {
  const body = JSON.stringify(payload)
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: nasUalHeaders(body, withNasAuth),
    body,
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`NAS ${path} 返回非 JSON（HTTP ${res.status}）：${text.slice(0, 200)}`)
  }
  if (Number(json?.code ?? -1) !== 0) {
    throw new Error(`NAS ${path} 失败（code=${json?.code}）：${json?.message ?? json?.msg ?? text.slice(0, 200)}`)
  }
  return json
}

/**
 * 用 nas_token 领取登录态。
 * @param {string} nasToken
 * @param {string} guid 本次登录生成并用于签名的 guid
 */
export async function claimNasLogin(nasToken, guid) {
  const json = await postNas(CLAIM_PATH, { nas_token: nasToken }, { withNasAuth: false })
  const info = json.login_info ?? json.loginInfo ?? {}
  const accessToken = String(json.access_token ?? json.accessToken ?? "")
  const openid = String(info.open_id ?? info.openId ?? "")
  if (!accessToken || !openid) throw new Error("NAS 领取响应缺少 access_token / open_id")
  const expSec = Number(info.expire_time ?? info.expireTime ?? 0)
  return {
    openid,
    accessToken,
    expiresAt: expSec > 1e12 ? expSec : expSec > 0 ? expSec * 1000 : Date.now() + 2 * 3600_000,
    nickname: String(info.nickname ?? ""),
    avatar: String(info.avatar ?? ""),
    loginType: "6",
    guid,
    refreshToken: "",
  }
}

/**
 * NAS token 续期：POST /v3/marvis_refresh_token（Marvis-Auth-Type: nas）。
 * 实测返回同一个 access_token + expires_in 7200，只刷新有效期。
 * @param {{ openid: string, guid: string, accessToken: string }} acct
 * @returns {Promise<{ accessToken: string, expiresAt: number }>}
 */
export async function refreshNasToken(acct) {
  const json = await postNas(REFRESH_PATH, {
    userInfo: { openId: acct.openid, guid: acct.guid, accessToken: acct.accessToken },
  })
  const info = json.user_info ?? json.userInfo ?? {}
  const accessToken = String(info.access_token ?? info.accessToken ?? "") || acct.accessToken
  const rel = Number(info.expires_in ?? info.expiresIn ?? 0)
  const abs = Number(info.access_token_expire_time ?? info.expireTime ?? 0)
  const expiresAt =
    abs > 0
      ? abs > 1e12
        ? abs
        : abs * 1000
      : rel > 0
        ? Date.now() + rel * 1000
        : Date.now() + 2 * 3600_000
  return { accessToken, expiresAt }
}
