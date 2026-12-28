// 凭据 —— 复用本机 Marvis 客户端的登录态（single 的日志导入路径）
//
// 从 magpie-marvis-single 0.1.0 的 src/credentials.mjs 移植，供多账号版增加
// 「不依赖客户端进程、直接读日志/缓存」的导入方式。
//
// 来源优先级：
//   1. 环境变量 MARVIS_OPENID / MARVIS_ACCESS_TOKEN / MARVIS_GUID / MARVIS_REFRESH_TOKEN（调试用）
//   2. 本地缓存 <config>/magpie/marvis-credentials.json
//   3. 客户端日志 %TEMP%\Tencent\Marvis\logs\MarvisHost.log
//
// 关键：缓存与日志按**新鲜度**择优。客户端换号/重登会让 refreshToken 成对轮换，
// 只看缓存会一直用旧号 → 上游回 4100403「登录态已失效」。
//
// 续期：POST /marvis_client_login/marvis_refresh_token
//   body {"userInfo":{"openId","refreshToken","accessToken","loginType":"Marvis"}}
//   实测 access_token 不变、只重置有效期；refresh_token 可能回空串（表示没给新值）。

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { BASE, REFRESH_PATH } from "../context.mjs"
import { businessHeaders } from "./protocol.mjs"

const CONFIG_HOME = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
export const CACHE_PATH = join(CONFIG_HOME, "magpie", "marvis-credentials.json")

const TOKEN_TTL_SEC = 7200
const REFRESH_LEAD_MS = TOKEN_TTL_SEC * 1000 * 0.15

const LOGIN_RX =
  /open_id=([0-9A-Za-z_-]{16,64}) login_type=(\w+) guid=([0-9a-fA-F]{32}) expire_time=(\d{9,11})/g
const TOKEN_RX = /"Ual-Access-Access-Token":"([^"]+)"/g
const REFRESH_RX = /"refreshToken":"([^"]{20,})"/g

export function maskOpenid(openid) {
  const s = String(openid ?? "")
  return s.length <= 8 ? s : `${s.slice(0, 4)}…${s.slice(-4)}`
}

export function fromEnv() {
  const openid = String(process.env.MARVIS_OPENID ?? "").trim()
  const accessToken = String(process.env.MARVIS_ACCESS_TOKEN ?? "").trim()
  const guid = String(process.env.MARVIS_GUID ?? "").trim()
  if (!openid || !accessToken || !guid) return null
  return {
    openid,
    accessToken,
    guid: guid.toLowerCase(),
    refreshToken: String(process.env.MARVIS_REFRESH_TOKEN ?? "").trim(),
    expiresAt: Number(process.env.MARVIS_EXPIRES_AT ?? 0) || 0,
    loginType: "6",
    server: "env",
    mtime: Number.MAX_SAFE_INTEGER,
  }
}

export function readCache() {
  if (!existsSync(CACHE_PATH)) return null
  try {
    const j = JSON.parse(readFileSync(CACHE_PATH, "utf8"))
    if (typeof j?.openid !== "string" || typeof j?.accessToken !== "string") return null
    if (typeof j?.guid !== "string" || !j.guid) return null
    return {
      openid: j.openid,
      accessToken: j.accessToken,
      guid: String(j.guid).toLowerCase(),
      refreshToken: typeof j.refreshToken === "string" ? j.refreshToken : "",
      expiresAt: Number(j.expiresAt ?? 0) || 0,
      loginType: "6",
      server: "cache",
      mtime: Number(j.savedAt ?? 0) || 0,
    }
  } catch {
    return null
  }
}

export function saveCache(account) {
  try {
    mkdirSync(dirname(CACHE_PATH), { recursive: true })
    writeFileSync(
      CACHE_PATH,
      JSON.stringify(
        {
          openid: account.openid,
          accessToken: account.accessToken,
          guid: account.guid,
          refreshToken: account.refreshToken ?? "",
          expiresAt: account.expiresAt ?? 0,
          savedAt: Date.now(),
        },
        null,
        2,
      ),
      { encoding: "utf8", mode: 0o600 },
    )
    return true
  } catch {
    return false
  }
}

/** 客户端日志目录候选 */
function logFiles() {
  const files = []
  const bases = [process.env.TEMP, process.env.APPDATA, process.env.LOCALAPPDATA].filter(Boolean)
  for (const base of bases) {
    for (const dir of [
      join(String(base), "Tencent", "Marvis", "logs"),
      join(String(base), "Marvis", "logs"),
    ]) {
      const p = join(dir, "MarvisHost.log")
      if (existsSync(p)) {
        try {
          files.push({ path: p, mtime: statSync(p).mtimeMs })
        } catch {
          /* skip */
        }
      }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime)
  return files
}

/**
 * 从一行 `account.onLoginStateChanged` 的 Rust Debug `raw_params` 里取字段。
 * 2026-12-29 实测格式（MarvisHost.log）：
 *   raw_params=Some(Object {"accessToken": String("mv_..."), "action": String("login"),
 *     "expireTime": Number(1801071828), "guid": String("a949..."),
 *     "loginType": String("Marvis"), "openId": String("55C0..."),
 *     "qimei36": String("a90c..."), "refreshToken": String("...")})
 * 旧格式是普通 JSON `"openid":"..."` / `"accessToken":"..."`；两种都认。
 *
 * @param {string} line
 * @returns {{ openid: string, accessToken: string, refreshToken: string, guid: string, expiresAt: number, loginType: string, server: string } | null}
 */
function parseLoginStateLine(line) {
  const text = String(line ?? "")
  if (!text) return null
  const str = (name) => {
    const rx = new RegExp(`"${name}"\\s*:\\s*(?:String\\("([^"]*)"\\)|"([^"]*)")`)
    const m = rx.exec(text)
    return m ? (m[1] ?? m[2] ?? "") : ""
  }
  const num = (name) => {
    const rx = new RegExp(`"${name}"\\s*:\\s*(?:Number\\((\\d+)\\)|(\\d+))`)
    const m = rx.exec(text)
    return m ? Number(m[1] ?? m[2] ?? 0) : 0
  }
  const openid = str("openId") || str("openid") || str("open_id")
  const accessToken = str("accessToken") || str("access_token")
  if (!openid || !accessToken) return null
  const guid = str("guid").toLowerCase()
  const expire = num("expireTime") || num("access_token_expire_time")
  return {
    openid,
    accessToken,
    refreshToken: str("refreshToken") || str("refresh_token"),
    guid: /^[0-9a-f]{32}$/i.test(guid) ? guid : "",
    expiresAt: expire ? expire * 1000 : 0,
    loginType: "6",
    server: "client-log",
  }
}

/**
 * 解析 MarvisHost.log：
 *   1. 优先取最后一条带 accessToken 的 `account.onLoginStateChanged` raw_params（2026-12-29 客户端格式）；
 *   2. 旧日志格式回退到 `open_id=... login_type=... guid=... expire_time=...` + 请求头里的 token。
 *
 * @param {string} text
 */
export function parseClientLog(text) {
  let latest = null
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.includes("account.onLoginStateChanged")) continue
    if (!line.includes("accessToken") || !(line.includes("openId") || line.includes("openid"))) continue
    const parsed = parseLoginStateLine(line)
    if (parsed?.openid && parsed?.accessToken) latest = parsed
  }
  if (latest) {
    if (!latest.guid) latest.guid = clientGuidFromText(text)
    if (!latest.expiresAt) latest.expiresAt = Date.now() + 30 * 24 * 3600 * 1000
    return latest
  }

  let last = null
  for (const m of text.matchAll(LOGIN_RX)) last = m
  if (!last) return null
  const openid = last[1]
  const guid = last[3].toLowerCase()
  const expiresAt = Number(last[4]) * 1000

  let token = ""
  for (const m of text.matchAll(TOKEN_RX)) token = m[1]
  if (!token) return null

  let refreshToken = ""
  for (const m of text.matchAll(REFRESH_RX)) {
    if (m[1] !== "[REDACTED]") refreshToken = m[1]
  }

  return { openid, accessToken: token, guid, refreshToken, expiresAt, loginType: "6", server: "client-log" }
}

function clientGuidFromText(text) {
  let guid = ""
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.includes("account.onLoginStateChanged")) continue
    const m = /"guid"\s*:\s*(?:String\("([0-9a-fA-F]{32})"\)|"([0-9a-fA-F]{32})")/.exec(line)
    if (m) guid = (m[1] ?? m[2] ?? "").toLowerCase()
  }
  return guid
}

export function readClientLog() {
  for (const { path, mtime } of logFiles()) {
    try {
      const acct = parseClientLog(readFileSync(path, "utf8"))
      if (acct) return { ...acct, mtime }
    } catch {
      /* next */
    }
  }
  return null
}

/** 按新鲜度择优 */
export function resolveClientAccount() {
  const env = fromEnv()
  if (env) return env
  const cache = readCache()
  const log = readClientLog()
  if (!log) return cache
  if (!cache) return log
  if (log.mtime > cache.mtime + 2000) return log
  if (cache.openid !== log.openid && log.mtime >= cache.mtime) return log
  return cache
}

/** 续期；返回新的 account（会写缓存） */
export async function refreshClientAccount(account) {
  const token = String(account.refreshToken ?? "")
  if (!token) throw new Error("没有 refreshToken，无法续期")

  const body = JSON.stringify({
    userInfo: {
      openId: account.openid,
      refreshToken: token,
      accessToken: account.accessToken,
      loginType: "Marvis",
    },
  })

  const res = await fetch(`${BASE}${REFRESH_PATH}`, {
    method: "POST",
    headers: businessHeaders(account, { query: body, method: "POST" }),
    body,
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`续期接口返回的不是 JSON（HTTP ${res.status}）：${text.slice(0, 200)}`)
  }
  const info = json?.user_info ?? json?.data ?? null
  const code = Number(json?.code ?? -1)
  if (code !== 0 || !info) {
    const err = new Error(`Marvis 续期失败（code=${code}）：${json?.msg ?? text.slice(0, 200)}`)
    if (code === -107 || code === -101) err.signIn = "expired"
    throw err
  }

  const accessToken = String(info.access_token ?? "") || account.accessToken
  const refreshToken = String(info.refresh_token ?? "") || account.refreshToken
  const ttlSec = Number(info.expires_in ?? 0) || TOKEN_TTL_SEC
  const next = {
    ...account,
    accessToken,
    refreshToken,
    expiresAt: Date.now() + ttlSec * 1000,
    server: account.server === "client-log" ? "client-log+refresh" : account.server,
  }
  saveCache(next)
  return next
}

function needsRefresh(account) {
  if (!account.refreshToken) return false
  if (!account.expiresAt) return true
  return Date.now() >= account.expiresAt - REFRESH_LEAD_MS
}

let inflight = null

/** 取当前可用账号（必要时续期一次） */
export async function getClientAccount() {
  const account = resolveClientAccount()
  if (!account) {
    throw new Error(
      `找不到 Marvis 登录态。请先打开 Marvis 客户端并登录一次（之后可关掉），或设置 MARVIS_OPENID / MARVIS_ACCESS_TOKEN / MARVIS_GUID。已查找：环境变量、${CACHE_PATH}、客户端日志`,
    )
  }
  if (account.server === "client-log" && account.refreshToken) saveCache(account)

  if (!needsRefresh(account) || !account.refreshToken) return account
  if (inflight) return inflight
  inflight = (async () => {
    try {
      return await refreshClientAccount(account)
    } catch (err) {
      if (err?.signIn === "expired") {
        const fatal = new Error(`Marvis 登录态已失效（${err.message}）。请在客户端重新登录一次。`)
        fatal.signIn = "expired"
        throw fatal
      }
      return account
    } finally {
      inflight = null
    }
  })()
  return inflight
}
