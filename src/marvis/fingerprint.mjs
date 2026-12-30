// 设备指纹 —— 纯 JS 离线 524 uskey 与 qimei36
//
// 运行时统一使用 src/marvis/official-uskey.mjs 的纯 JS 524 算法：
//   · 不启动官方 sandbox、不拉起本地 exe / helper、不加载 beacon_napi.node；
//   · 只需要 qimei36 + 本次请求的 busInfo；
//   · 本地 504 算法（local-uskey.mjs）仅保留给单元测试做参考对拍，运行时不会调用。
//
// 版本默认值对齐 Marvis 1.60.3800.x 客户端：
//   · clientVersion（Agent）：1.60.3800.870 —— MARVIS_CLIENT_VERSION → MarvisAgent\<版本> 目录 → 默认
//   · clientPlatformVersion（应用）：1.60.3800.92 —— MARVIS_PLATFORM_VERSION → 安装目录 → 默认
//   · osVersion：Windows-10-<当前系统 release> —— MARVIS_OS_VERSION → 系统 release → 默认

import { createHash, randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { homedir, release as osRelease } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { mintOfficialUskey, officialAppVersion, OFFICIAL_USKEY_LENGTH } from "./official-uskey.mjs"
import { generateFullFakeQimei, PRESET_NAMES } from "./qimei-fullfake.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))

/** 四件一起才有用（仅用于定位客户端 native 目录 / 单测齐全检查；运行时不加载 DLL） */
export const REQUIRED = ["beacon_napi.node", "qimei.dll", "beacon_sdk.dll", "beacon_wrapper.dll"]

/** 官方 524 uskey 的业务 id（不用于请求签名，仅诊断/兼容导出） */
export const USKEY_BUS_ID = "7800255"

/** 旧版随机兜底的字节长度；只在开发兜底时使用 */
export const USKEY_BYTES = 376

/** 0.4.0 默认版本（本机客户端 1.60.3800.x 实测来源） */
export const DEFAULT_AGENT_VERSION = "1.60.3800.870"
export const DEFAULT_PLATFORM_VERSION = "1.60.3800.92"
export const DEFAULT_OS_VERSION = "Windows-10-10.0.19045"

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

function compareVersionNames(a, b) {
  const l = String(a).split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : -1))
  const r = String(b).split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : -1))
  for (let i = 0; i < Math.max(l.length, r.length); i += 1) {
    const d = (r[i] ?? -1) - (l[i] ?? -1)
    if (d !== 0) return d
  }
  return 0
}

function newestUnderApplication(root) {
  const appDir = join(root, "Application")
  if (!existsSync(appDir)) return null
  let versions
  try {
    versions = readdirSync(appDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort(compareVersionNames)
  } catch {
    return null
  }
  for (const v of versions) {
    const cand = join(appDir, v, "win32-native")
    if (hasAll(cand)) return cand
  }
  return null
}

function newestAgentVersionUnder(root) {
  const agentDir = join(root, "MarvisAgent")
  if (!existsSync(agentDir)) return ""
  try {
    return (
      readdirSync(agentDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^\d+(?:\.\d+)+$/.test(e.name))
        .map((e) => e.name)
        .sort(compareVersionNames)[0] ?? ""
    )
  } catch {
    return ""
  }
}

function agentVersionFromInstall() {
  for (const hint of [process.env.MARVIS_CLIENT_ROOT, process.env.MARVIS_NATIVE_DIR, NATIVE_DIR]) {
    const root = rootOf(hint)
    if (!root) continue
    const version = newestAgentVersionUnder(root)
    if (version) return version
  }
  return ""
}

/** `...\Application\<版本>\win32-native` / `...\Application` → 安装根目录（Windows / POSIX 路径都认） */
function rootOf(path) {
  const normalized = String(path ?? "").replace(/[\\/]+$/, "")
  const lower = normalized.toLowerCase()
  const idx = Math.max(lower.lastIndexOf("\\application"), lower.lastIndexOf("/application"))
  if (idx <= 0) return normalized
  return normalized.slice(0, idx)
}

let registryRootsCache = null

/** 从卸载项 DisplayIcon 反推安装根目录；静默升级不会改这个路径 */
function uninstallRoots() {
  if (registryRootsCache) return registryRootsCache
  if (process.platform !== "win32") {
    registryRootsCache = []
    return registryRootsCache
  }
  const keys = [
    "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Marvis",
    "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Marvis",
    "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Marvis",
  ]
  const roots = new Set()
  for (const key of keys) {
    try {
      const out = execFileSync("reg", ["query", key, "/v", "DisplayIcon"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 3000,
      })
      const match = /DisplayIcon\s+REG_SZ\s+(.+)/i.exec(out)
      if (!match) continue
      const icon = match[1].trim().replace(/^"|"$/g, "").replace(/,\d+$/, "")
      const lower = icon.toLowerCase()
      const idx = lower.lastIndexOf("\\application\\")
      if (idx > 0) roots.add(icon.slice(0, idx))
      else roots.add(dirname(icon))
    } catch {
      /* 没有这个卸载项就跳过 */
    }
  }
  registryRootsCache = [...roots]
  return registryRootsCache
}

/** 把一个提示路径解析成当前最高版本的 win32-native */
function resolveFromHint(hint) {
  const value = String(hint ?? "").trim()
  if (!value) return ""
  const root = rootOf(value)
  if (root) {
    const newest = newestUnderApplication(root)
    if (newest) return newest
  }
  if (hasAll(value)) return value
  return ""
}

/** 本次请求使用的纯 JS 524 版本（离线算法内部读注册表，此处只做诊断/兼容） */
export { officialAppVersion, OFFICIAL_USKEY_LENGTH }

/** 找 native 四件套 */
export function resolveNativeDir() {
  const explicit = String(process.env.MARVIS_NATIVE_DIR || "").trim()
  if (explicit) {
    const resolved = resolveFromHint(explicit)
    if (resolved) return resolved
  }
  const clientRoot = String(process.env.MARVIS_CLIENT_ROOT || "").trim()
  if (clientRoot) {
    const resolved = resolveFromHint(clientRoot)
    if (resolved) return resolved
  }
  const bundled = join(HERE, "..", "..", "native")
  if (hasAll(bundled)) return bundled
  for (const root of uninstallRoots()) {
    const found = newestUnderApplication(root)
    if (found) return found
  }
  for (const root of CLIENT_ROOTS) {
    const found = newestUnderApplication(root)
    if (found) return found
  }
  return explicit || bundled
}

/** live binding：客户端静默升级后旧目录失效时，ensureNativeDir() 会重新解析 */
export let NATIVE_DIR = resolveNativeDir()

function ensureNativeDir() {
  if (hasAll(NATIVE_DIR)) return NATIVE_DIR
  const next = resolveNativeDir()
  if (next) NATIVE_DIR = next
  return NATIVE_DIR
}

let qimeiCache = ""

function warn(message) {
  try {
    console.warn(`[marvis-fingerprint] ${message}`)
  } catch {
    /* 日志失败不影响请求 */
  }
}

/**
 * 当前 uskey 模式：运行时固定为纯 JS 离线 524。
 * 显式设置 local/native 不会触发本地 exe / 504 算法，仅提示后继续使用纯 JS 524。
 */
export function uskeyMode() {
  const raw = String(process.env.MARVIS_USKEY_MODE || "offline").trim().toLowerCase()
  if (raw === "local" || raw === "native" || raw === "official") {
    warn(`MARVIS_USKEY_MODE=${raw} 在当前版本已禁用运行时本地算法，统一使用纯 JS 524`)
  }
  return "offline"
}

function allowRandomUskey() {
  return process.env.MARVIS_ALLOW_RANDOM_USKEY === "1"
}

const LOCAL_QIMEI_RX = /^[0-9a-f]{36}$/i

/** 从 busInfo 里取 openid（形如 marvisAgentTag=...&originOpenID=...） */
function openidOfBusInfo(busInfo) {
  const m = /(?:^|&)originOpenID=([^&\s]+)/.exec(String(busInfo || ""))
  return m ? m[1] : ""
}

/**
 * uskey 里的 dev18：同一账号 + 同一 qimei36 固定派生，不每次随机。
 * 每次请求换 dev18 会被上游当成"另一个设备"，同一台设备连续请求很快吃 4100404
 * （对齐 zhuweiyou/magpie-marvis 的 deriveDev18 实现）。
 *
 * @param {string} openid
 * @param {string} qimei36
 * @returns {Buffer} 18 字节
 */
export function deriveDev18(openid, qimei36) {
  const qb = Buffer.from(String(qimei36), "hex")
  if (qb.length !== 18) throw new Error("qimei36 必须是 36 个 hex 字符")
  const key = String(openid ?? "").trim().toUpperCase()
  return createHash("sha256")
    .update(Buffer.concat([Buffer.from("marvis-dev18-v1\0"), Buffer.from(key), Buffer.from("\0"), qb]))
    .digest()
    .subarray(0, 18)
}

/**
 * 按请求上下文出票（纯 JS 524）。
 *
 * @param {string} busInfo
 * @param {string} appVersion
 * @param {{ guid?: string, login_openid?: string, login_type?: string }} [account]
 * @param {string} [qimeiOverride] 面板/选项提供的 qimei36（36 位 hex）
 * @returns {Promise<{ uskey: string, qimei36: string, backend: "offline"|"random" }>}
 */
export async function getUskeyTicket(busInfo, appVersion, account = {}, qimeiOverride = "") {
  if (!busInfo) throw new Error("getUskey 需要 busInfo")
  const forced = LOCAL_QIMEI_RX.test(String(qimeiOverride || "").trim())
    ? String(qimeiOverride).trim().toLowerCase()
    : ""
  let qimei = forced || qimei36Of()
  // 没有任何来源（且没设 MARVIS_QIMEI36）→ 自动生成一枚整份伪造真机画像的 qimei36 并缓存
  if (!LOCAL_QIMEI_RX.test(qimei) && !String(process.env.MARVIS_QIMEI36 ?? "").trim()) {
    try {
      qimei = await generateQimeiForUskey()
    } catch (err) {
      warn(`自动申请机器凭证失败：${err?.message ?? err}`)
    }
  }
  if (!LOCAL_QIMEI_RX.test(qimei)) {
    const detail = !qimei
      ? "缺少 qimei36"
      : /^[0-9a-f]{40}$/i.test(qimei)
        ? "qimei36 需要 36 位 hex（当前 40 位，请提供 36 位）"
        : `qimei36 必须是 36 位 hex（当前 ${qimei.length} 位）`
    if (allowRandomUskey()) {
      warn(`${detail}，使用随机 uskey（MARVIS_ALLOW_RANDOM_USKEY=1 仅开发兜底）；上游会 4100404。`)
      return { uskey: randomUskey(), qimei36: qimei, backend: "random" }
    }
    throw new Error(
      `Marvis 设备指纹出票失败（纯 JS 524）：${detail}。` +
        `请设置 MARVIS_QIMEI36（36 位 hex），或让插件自动申请（需要能连上 snowflake.qq.com）。`,
    )
  }
  const openid = String(account?.login_openid || openidOfBusInfo(busInfo) || "").trim()
  return { uskey: mintOfficialUskey(qimei, busInfo, { dev18: deriveDev18(openid, qimei) }), qimei36: qimei, backend: "offline" }
}

/** 生成一枚新 qimei36（整份伪造真机画像，随机预设）并写入生成缓存 */
export async function generateQimeiForUskey(preset) {
  const cfg = JSON.parse(readFileSync(join(HERE, "qimei-default.json"), "utf8"))
  const name = preset && PRESET_NAMES.includes(preset) ? preset : PRESET_NAMES[Math.floor(Math.random() * PRESET_NAMES.length)]
  const r = await generateFullFakeQimei(cfg, { preset: name })
  const v = String(r?.qimei36 ?? "").trim().toLowerCase()
  if (!/^[0-9a-f]{36}$/.test(v)) throw new Error(`返回的 qimei36 不合法: ${JSON.stringify(r?.qimei36)}`)
  saveGeneratedQimei(v, { preset: name, mac: r.mac })
  return v
}

/** 只要 uskey 字符串的兼容入口。 */
export async function getUskey(busInfo, appVersion, account = {}, qimeiOverride = "") {
  const ticket = await getUskeyTicket(busInfo, appVersion, account, qimeiOverride)
  return ticket.uskey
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

/**
 * 插件自己生成的 qimei36 缓存文件（「生成机器凭证」卡片按钮写入）。
 * 读取顺序：MARVIS_QIMEI36 → native/qimei36.txt → 本缓存 → 客户端数据。
 * `MAGPIE_MARVIS_QIMEI_FILE` 可覆盖路径（测试用）。
 */
export function generatedQimeiFile() {
  const custom = String(process.env.MAGPIE_MARVIS_QIMEI_FILE ?? "").trim()
  return custom || join(homedir(), ".cache", "magpie", "marvis-qimei36.json")
}

/** 保存生成好的 qimei36 到缓存（并清空内存缓存，下一个请求生效） */
export function saveGeneratedQimei(qimei36, meta = {}) {
  const v = String(qimei36 || "").trim().toLowerCase()
  if (!/^[0-9a-f]{36}$/.test(v)) throw new Error("qimei36 必须是 36 位 hex")
  const file = generatedQimeiFile()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ qimei36: v, ...meta, savedAt: Date.now() }, null, 2) + "\n", "utf8")
  qimeiCache = ""
  return v
}

/** 清掉 qimei36 的内存缓存（下一次 qimei36Of 重新读文件） */
export function clearQimeiCache() {
  qimeiCache = ""
}

/**
 * 设备 qimei36：MARVIS_QIMEI36 → 生成缓存（按钮/自动 regen 写入）→ native/qimei36.txt → 客户端数据
 * 生成缓存优先于本地客户端：regen 换过的新 qimei 不能被客户端旧值盖回去。
 * 不调用本地 DLL / Beacon SDK（本地算法仅单元测试使用）。
 */
export function qimei36Of() {
  const envRaw = String(process.env.MARVIS_QIMEI36 ?? "").trim()
  if (envRaw) {
    if (/^[0-9a-f]{36,40}$/i.test(envRaw)) return envRaw.toLowerCase()
    warn("MARVIS_QIMEI36 格式无效（需要 36 位 hex），不会自动改用客户端数据")
    return ""
  }
  if (qimeiCache) return qimeiCache

  try {
    const j = JSON.parse(readFileSync(generatedQimeiFile(), "utf8"))
    const v = String(j?.qimei36 ?? "").trim().toLowerCase()
    if (/^[0-9a-f]{36}$/.test(v)) {
      qimeiCache = v
      return qimeiCache
    }
  } catch {
    /* 没有缓存文件就继续 */
  }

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
  return ""
}

/** 兼容旧名字（测试 / 旧调用方） */
export const qimei36 = qimei36Of

/** 客户端版本（Marvis-Agent/Agent，写进 MarvisExt.clientVersion）。 */
export function clientVersion() {
  const env = String(process.env.MARVIS_CLIENT_VERSION || "").trim()
  if (env) return env
  const fromInstall = agentVersionFromInstall()
  if (fromInstall) return fromInstall
  return DEFAULT_AGENT_VERSION
}

function platformVersionFromPath(path) {
  const match = /[\\/]Application[\\/]([^\\/]+)(?:[\\/]|$)/i.exec(String(path ?? ""))
  return match ? match[1].trim() : ""
}

function platformVersionFromInstall() {
  for (const hint of [process.env.MARVIS_CLIENT_ROOT, process.env.MARVIS_NATIVE_DIR, NATIVE_DIR]) {
    const v = platformVersionFromPath(hint)
    if (v) return v
    const root = rootOf(hint)
    if (root) {
      const newest = newestUnderApplication(root)
      const resolved = platformVersionFromPath(newest)
      if (resolved) return resolved
    }
  }
  return ""
}

/** 平台/应用版本（写进 MarvisExt.clientPlatformVersion） */
export function clientPlatformVersion() {
  const env = String(process.env.MARVIS_PLATFORM_VERSION || "").trim()
  if (env) return env
  return platformVersionFromInstall() || DEFAULT_PLATFORM_VERSION
}

/** 系统版本（写进 MarvisExt.osVersion）。Windows 使用当前系统 release，避免默认值过期。 */
export function osVersion() {
  const env = String(process.env.MARVIS_OS_VERSION || "").trim()
  if (env) return env
  if (process.platform === "win32") {
    const rel = String(osRelease() || "").trim()
    if (/^\d+\.\d+\.\d+/.test(rel)) {
      const build = Number(rel.split(".")[2] || 0)
      return `${build >= 22000 ? "Windows-11" : "Windows-10"}-${rel}`
    }
  }
  return DEFAULT_OS_VERSION
}

/** 开发兜底随机 uskey —— 正式环境必 4100404 */
export function randomUskey() {
  return randomBytes(USKEY_BYTES).toString("base64")
}

/** 旧名字：本地随机兜底（不是 0.4.0 的本地签名；新代码请用 local-uskey.mjs） */
export function localUskey() {
  return randomUskey()
}

/** 旧名字：`localUskey()` 的别名 */
export function syntheticUskey() {
  return randomUskey()
}

/** 当前是否调用本地 exe/DLL：运行时固定 false（本地 504 只在单元测试中使用） */
export function usingNativeFingerprint() {
  return false
}

export function officialUskeyReady() {
  return false
}

export function fingerprintStatus() {
  const qimei = qimei36Of()
  const ready = LOCAL_QIMEI_RX.test(qimei)
  return {
    mode: "offline",
    native: false,
    nativeDir: NATIVE_DIR,
    beaconVersion: "",
    beaconError: "",
    qimei36: qimei ? `${qimei.slice(0, 6)}…` : "",
    qimei36Length: qimei.length,
    localReady: ready,
    offlineReady: ready,
    officialReady: false,
    external: false,
    backend: ready ? "offline" : allowRandomUskey() ? "random" : "none",
  }
}

/** 给用户看的说明 */
export function fingerprintHint() {
  const qimei = qimei36Of()
  if (LOCAL_QIMEI_RX.test(qimei)) {
    return "使用纯 JS 离线 524 算法现签设备指纹（qimei36 来自 MARVIS_QIMEI36 / 本机客户端数据，不调用本地 exe）"
  }
  return "纯 JS 524 缺少 36 位 qimei36：设置 MARVIS_QIMEI36 或 native/qimei36.txt"
}
