// 设备指纹 —— uskey 与 qimei36
//
// 2026-11-17 之后，/v1/chat/completions 会校验 MarvisExt.uskey 是否由官方
// Beacon SDK 按**本次请求的 busInfo** 现算；随机串必 4100404。
//
// 实现逐行对齐 magpie-marvis-single 0.1.0（2026-12 实测可用）：
//   · native 四件套随 Marvis 客户端安装：<安装目录>\Application\<版本>\win32-native\
//   · 优先级：MARVIS_NATIVE_DIR → 插件 native/ → 自动扫描安装目录（取版本最高）
//   · init(appKey, appVersion) + getUskey("marvis", busInfo) —— 官方签名
//   · qimei36 从客户端数据/日志里抠真值；clientVersion 也从日志读
//
// 额外保留（不影响 Windows 主路径）：
//   · MARVIS_USKEY_URL 外部出票服务（Docker / 无 native 的场景）
//   · MARVIS_ALLOW_RANDOM_USKEY=1 时的开发兜底（正式环境会 4100404，默认关闭）

import { randomBytes } from "node:crypto"
import { createRequire } from "node:module"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const HERE = dirname(fileURLToPath(import.meta.url))

/** 四件一起才有用（beacon_napi.node 靠同目录兄弟 DLL 动态加载） */
export const REQUIRED = ["beacon_napi.node", "qimei.dll", "beacon_sdk.dll", "beacon_wrapper.dll"]

/** native SDK 的业务 id（不是 /v3 的 marvis_client） */
export const USKEY_BUS_ID = process.env.MARVIS_USKEY_BUSID || "marvis"

/** 上游 appKey —— 来自 Marvis 的 resources/.env 的 MARVIS_QIMEI_APPKEY */
const APP_KEY = process.env.MARVIS_QIMEI_APPKEY || "0WIN06Y06DKV1IUQ"

/** 旧版随机兜底的字节长度；只在开发兜底时使用 */
export const USKEY_BYTES = 376

const CLIENT_ROOTS = [
  "D:\\Code\\Editer\\Marvis",
  "C:\\Program Files\\Tencent\\Marvis",
  "C:\\Program Files\\Marvis",
  "C:\\Program Files (x86)\\Tencent\\Marvis",
  "C:\\Program Files (x86)\\Marvis",
  "D:\\Program Files\\Tencent\\Marvis",
  "E:\\Program Files\\Tencent\\Marvis",
  "F:\\Program Files\\Tencent\\Marvis",
  join(process.env.LOCALAPPDATA ?? "", "Programs", "Marvis"),
].filter(Boolean)

function hasAll(dir) {
  return REQUIRED.every((name) => existsSync(join(dir, name)))
}

function newestUnderApplication(root) {
  const appDir = join(root, "Application")
  if (!existsSync(appDir)) return null
  let versions
  try {
    versions = readdirSync(appDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  } catch {
    return null
  }
  const weight = (name) => name.split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : -1))
  versions.sort((a, b) => {
    const l = weight(a)
    const r = weight(b)
    for (let i = 0; i < Math.max(l.length, r.length); i += 1) {
      const d = (r[i] ?? -1) - (l[i] ?? -1)
      if (d !== 0) return d
    }
    return 0
  })
  for (const v of versions) {
    const cand = join(appDir, v, "win32-native")
    if (hasAll(cand)) return cand
  }
  return null
}

/** 找 native 四件套：环境变量 → 插件 native/ → 本机客户端安装目录（最高版本） */
export function resolveNativeDir() {
  const explicit = process.env.MARVIS_NATIVE_DIR
  if (explicit) return explicit
  const bundled = join(HERE, "..", "..", "native")
  if (hasAll(bundled)) return bundled
  for (const root of CLIENT_ROOTS) {
    const found = newestUnderApplication(root)
    if (found) return found
  }
  return bundled
}

export const NATIVE_DIR = resolveNativeDir()

let beacon = null
let beaconTried = false
let beaconError = ""
let beaconVersion = ""
let qimeiCache = ""
let externalQimei = ""

function warn(message) {
  try {
    console.warn(`[marvis-fingerprint] ${message}`)
  } catch {
    /* 日志失败不影响请求 */
  }
}

/**
 * 加载官方 Beacon SDK。
 *
 * ⚠ 真实签名是 `init(appKey, appVersion)`，不是 `init({ appKey, appVersion })`；
 *   `getUskey` 的第二参是 **busInfo 字符串**，不是 `{ reqScene, taskType }`。
 *   旧实现两处都传错，所以即使放了 native/ 也拿不到与请求上下文绑定的票。
 *
 * @param {string} appVersion
 * @returns {object | null}
 */
function loadBeacon(appVersion) {
  if (beaconTried) return beacon
  beaconTried = true
  beaconVersion = String(appVersion || clientVersion())
  try {
    const missing = REQUIRED.filter((n) => !existsSync(join(NATIVE_DIR, n)))
    if (missing.length) {
      beaconError = `缺 ${missing.join(" / ")}（目录 ${NATIVE_DIR}）。装好 Marvis 客户端后重载插件即可；自定义安装用 MARVIS_NATIVE_DIR 指到 win32-native。`
      return null
    }
    const mod = require(join(NATIVE_DIR, "beacon_napi.node"))
    try {
      mod.init(APP_KEY, beaconVersion)
    } catch (err) {
      beaconError = `Beacon init 失败：${err?.message ?? err}`
    }
    beacon = mod
    return mod
  } catch (err) {
    beaconError = `Beacon 加载失败：${err?.name ?? "Error"}: ${err?.message ?? err}`
    return null
  }
}

/** 外部出票服务地址：环境变量优先，其次插件 native/uskey-url.txt */
function uskeyUrl() {
  const env = String(process.env.MARVIS_USKEY_URL || "").trim()
  if (env) return env
  for (const name of ["uskey-url.txt", "uskey_url.txt"]) {
    try {
      const v = readFileSync(join(NATIVE_DIR, name), "utf8").trim()
      if (v) return v
    } catch {
      /* 文件不存在就继续 */
    }
  }
  return ""
}

/**
 * 从外部出票服务取一张 uskey。
 * 请求：POST `MARVIS_USKEY_URL` body `{busid, businfo, common}`；响应 `{uskey}` 或纯文本。
 */
async function externalUskey(common, busInfo) {
  const url = uskeyUrl()
  if (!url) return ""
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ busid: USKEY_BUS_ID, businfo: busInfo, common }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) return ""
    const text = await res.text()
    try {
      const json = JSON.parse(text)
      const q = String(json?.qimei36 || json?.data?.qimei36 || "").trim()
      if (q) externalQimei = q
      return String(json?.uskey || json?.data?.uskey || "").trim()
    } catch {
      return text.trim()
    }
  } catch {
    return ""
  }
}

/**
 * 按请求上下文出票（single 的主路径）。
 *
 * @param {string} busInfo
 * @param {string} appVersion
 * @param {{ guid?: string, login_openid?: string, login_type?: string }} [account]
 * @returns {Promise<string>}
 */
export async function getUskey(busInfo, appVersion, account = {}) {
  if (!busInfo) throw new Error("getUskey 需要 busInfo")

  const common = {
    guid: String(account.guid ?? ""),
    login_openid: String(account.login_openid ?? ""),
    login_type: String(account.login_type ?? "6"),
  }
  const mod = loadBeacon(appVersion)
  if (mod && typeof mod.getUskey === "function") {
    try {
      const ticket = String(mod.getUskey(USKEY_BUS_ID, busInfo) ?? "").trim()
      if (ticket && ticket !== "null") return ticket
      beaconError = beaconError || "getUskey 返回空"
    } catch (err) {
      beaconError = `getUskey 失败：${err?.message ?? err}`
    }
  }

  const external = await externalUskey(common, busInfo)
  if (external) return external

  if (process.env.MARVIS_ALLOW_RANDOM_USKEY === "1") {
    warn(`没有可用的 Beacon 出票（${beaconError || "native 不可用"}），使用随机 uskey；上游会 4100404。`)
    return localUskey()
  }

  throw new Error(
    `Marvis 设备指纹出票失败：${beaconError || "Beacon 不可用"}。` +
      `请确认本机装过 Marvis 客户端并登录过（或设置 MARVIS_NATIVE_DIR 指向 win32-native），` +
      `Docker 场景可设置 MARVIS_USKEY_URL。`,
  )
}

/** Marvis 客户端数据目录候选 */
function clientRoots() {
  const bases = [process.env.APPDATA, process.env.LOCALAPPDATA, process.env.TEMP].filter(Boolean)
  return bases.flatMap((b) => [join(String(b), "Tencent", "Marvis"), join(String(b), "Marvis")])
}

const QIMEI_RX = /qimei36\W{0,3}([0-9a-f]{36,40})\b/i
const SKIP_DIR = /(Cache|GPUCache|Code Cache|Crashpad|node_modules)/i
const MAX_FILE = 16 * 1024 * 1024

function scanForQimei(dir, depth) {
  if (depth > 5) return ""
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return ""
  }
  for (const e of entries) {
    const full = join(dir, e.name)
    if (e.isDirectory()) {
      if (SKIP_DIR.test(e.name)) continue
      const hit = scanForQimei(full, depth + 1)
      if (hit) return hit
      continue
    }
    if (!/\.(log|txt|json)$/i.test(e.name)) continue
    try {
      if (statSync(full).size > MAX_FILE) continue
      const m = QIMEI_RX.exec(readFileSync(full, "utf8"))
      if (m) return m[1]
    } catch {
      /* skip */
    }
  }
  return ""
}

/** 设备 qimei36：MARVIS_QIMEI36 → native/qimei36.txt → 客户端数据 → Beacon.getQimei() */
export function qimei36Of() {
  const env = String(process.env.MARVIS_QIMEI36 || "").trim()
  if (/^[0-9a-f]{36,40}$/i.test(env)) return env.toLowerCase()
  if (qimeiCache) return qimeiCache
  if (externalQimei) return externalQimei

  for (const name of ["qimei36.txt", "qimei.txt"]) {
    try {
      const v = readFileSync(join(NATIVE_DIR, name), "utf8").trim()
      if (/^[0-9a-f]{36,40}$/i.test(v)) {
        qimeiCache = v.toLowerCase()
        return qimeiCache
      }
    } catch {
      /* 文件不存在就继续 */
    }
  }

  for (const root of clientRoots()) {
    if (!existsSync(root)) continue
    const found = scanForQimei(root, 0)
    if (found) {
      qimeiCache = found
      return found
    }
  }

  const mod = loadBeacon(clientVersion())
  if (mod && typeof mod.getQimei === "function") {
    try {
      const v = String(mod.getQimei() ?? "").trim()
      if (v) {
        qimeiCache = v
        return v
      }
    } catch {
      /* ignore */
    }
  }
  return ""
}

/** 兼容旧名字（测试 / 旧调用方） */
export const qimei36 = qimei36Of

/** 客户端版本（写进 MarvisExt 的 clientVersion / clientPlatformVersion） */
export function clientVersion() {
  const env = String(process.env.MARVIS_CLIENT_VERSION || "").trim()
  if (env) return env
  const candidates = [
    join(String(process.env.TEMP || ""), "Tencent", "Marvis", "logs", "MarvisHost.log"),
    join(String(process.env.APPDATA || ""), "Tencent", "Marvis", "logs", "MarvisHost.log"),
    join(String(process.env.LOCALAPPDATA || ""), "Tencent", "Marvis", "logs", "MarvisHost.log"),
  ]
  for (const logPath of candidates) {
    try {
      if (!existsSync(logPath)) continue
      const text = readFileSync(logPath, "utf8")
      const all = [...text.matchAll(/clientVersion":"([0-9][0-9.]{2,})"/g)]
      if (all.length) return all[all.length - 1][1]
    } catch {
      /* 读不了就换下一个 */
    }
  }
  return "1.60.3700.78"
}

/** 本地随机 uskey —— 只用于开发兜底（正式环境必 4100404） */
export function localUskey() {
  return randomBytes(USKEY_BYTES).toString("base64")
}

/** `localUskey()` 的别名，保留旧名字方便迁移 */
export function syntheticUskey() {
  return localUskey()
}

/** 当前是否在用官方 Beacon SDK 签指纹（诊断用） */
export function usingNativeFingerprint() {
  return loadBeacon(clientVersion()) !== null
}

export function fingerprintStatus() {
  const native = usingNativeFingerprint()
  const qimei = qimei36Of()
  return {
    native,
    nativeDir: NATIVE_DIR,
    beaconVersion,
    beaconError,
    qimei36: qimei ? `${qimei.slice(0, 6)}…` : "",
    qimei36Length: qimei.length,
    backend: native ? "native" : uskeyUrl() ? "external" : "random",
  }
}

/** 给用户看的说明 */
export function fingerprintHint() {
  if (usingNativeFingerprint()) return "使用本机 Marvis 客户端的 Beacon SDK 现签设备指纹"
  if (uskeyUrl()) return "使用外部出票服务（MARVIS_USKEY_URL / native/uskey-url.txt）"
  return "未配置真实出票：随机 uskey 会被上游 4100404 拦截"
}
