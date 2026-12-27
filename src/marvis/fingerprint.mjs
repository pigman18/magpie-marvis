// 设备指纹 —— uskey 与 qimei36
//
// 默认（auto）优先按官方链路出票：
//   · 官方 MarvisAgent 运行在 Application\<版本>\win32-native\sandbox\sandbox_launcher.exe 沙箱中，
//     UskeyProvider 调用 marvis_sdk.get_uskey("7800255", busInfo)（busiid 来自官网 _internal/CONFIG）。
//   · 2026-12-27 实测：同参数非沙箱返回 504 字符，官方 sandbox + 进程名 MarvisAgent.exe 返回 524 字符。
//     所以不能只在本进程 require beacon_napi.node，必须通过 sandbox_launcher 拉起名为 MarvisAgent.exe
//     的 helper（src/marvis/uskey-helper.mjs）。
//   · 524 的 TLV 已于 2026-12-27 完整还原，纯 JS 也能离线生成（src/marvis/official-uskey.mjs）：
//     不需要 DLL、不需要 sandbox，只需要 qimei36 + 本次请求的 busInfo。
//   · MARVIS_USKEY_MODE=auto（默认）：先官方 sandbox（524）→ 纯 JS 524 → 旧 504。
//   · MARVIS_USKEY_MODE=official|native：强制官方沙箱链路，失败不回退纯 JS。
//   · MARVIS_USKEY_MODE=offline|js|js524：强制纯 JS 524（不启动 sandbox），qimei36 缺失直接报错。
//   · MARVIS_USKEY_MODE=local：强制旧 504 本地签名；qimei36 缺失/格式不对直接报错。
//   · MARVIS_USKEY_URL 外部出票服务：各链路失败后的兜底（Docker / 无本机客户端场景）
//   · MARVIS_ALLOW_RANDOM_USKEY=1：开发兜底随机串（正式环境会被 4100404 拦截）
//
// 版本默认值对齐 Marvis 1.60.3800.x 客户端：
//   · clientVersion（Agent）：1.60.3800.870 —— MARVIS_CLIENT_VERSION → MarvisAgent\<版本> 目录 → 默认
//     ⚠ MarvisHost.log 里的 `clientVersion` 字段是应用版本（如 1.60.3800.108），不是 Agent 版本；
//       官方 MarvisExt 用的是 MarvisAgent 目录版本（870）。不要再用日志字段猜 Agent 版本。
//   · clientPlatformVersion（应用）：1.60.3800.92 —— MARVIS_PLATFORM_VERSION → 安装目录 → 默认
//   · osVersion：Windows-10-<当前系统 release> —— MARVIS_OS_VERSION → 系统 release → 默认

import { createHash, randomBytes } from "node:crypto"
import { execFileSync, spawn } from "node:child_process"
import { createRequire } from "node:module"
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { release as osRelease, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { mintUskey } from "./local-uskey.mjs"
import { mintOfficialUskey, officialAppVersion } from "./official-uskey.mjs"

const require = createRequire(import.meta.url)
const HERE = dirname(fileURLToPath(import.meta.url))

/** 四件一起才有用（beacon_napi.node 靠同目录兄弟 DLL 动态加载） */
export const REQUIRED = ["beacon_napi.node", "qimei.dll", "beacon_sdk.dll", "beacon_wrapper.dll"]

/**
 * 官方 uskey 的 busiid —— 来自官方 `_internal/CONFIG` 解密后的
 * `client_env.uskey.busiid`（2026-12-27 实测 = "7800255"）。
 * 注意：不是旧插件写的 "marvis"，也不是 /v3 的 marvis_client。
 */
export const OFFICIAL_USKEY_BUS_ID = "7800255"

/** 官方 sandbox 现签的 uskey 长度（2026-12-27 官方抓包 / 本地复现均为 524；504 是未沙箱的旧值） */
export const OFFICIAL_USKEY_LENGTH = 524

/**
 * 官方 uskey 的最小可接受长度。504 是插件旧本地/非沙箱输出的长度，必须拒绝，
 * 避免 sandbox 未生效时静默发出 504。
 */
export const OFFICIAL_USKEY_MIN_LENGTH = OFFICIAL_USKEY_LENGTH

/** native SDK 的业务 id（不是 /v3 的 marvis_client） */
export const USKEY_BUS_ID = process.env.MARVIS_USKEY_BUSID || OFFICIAL_USKEY_BUS_ID

/** 由 sandbox 启动的 helper 脚本（同目录） */
const USKEY_HELPER = join(HERE, "uskey-helper.mjs")

/** 上游 appKey —— 来自 Marvis 的 resources/.env 的 MARVIS_QIMEI_APPKEY */
const APP_KEY = process.env.MARVIS_QIMEI_APPKEY || "0WIN06Y06DKV1IUQ"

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

function versionWeight(name) {
  return name.split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : -1))
}

function compareVersionNames(a, b) {
  const l = versionWeight(a)
  const r = versionWeight(b)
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

/** MarvisAgent\<版本> 目录里的版本号（官方 MarvisExt.clientVersion 的来源） */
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
    // 显式指向旧版本目录也先看同一 root 下有没有更高版本：
    // 客户端静默升级后不需要用户改 MARVIS_NATIVE_DIR。
    if (newest) return newest
  }
  if (hasAll(value)) return value
  return ""
}

/**
 * 找 native 四件套：
 *   MARVIS_NATIVE_DIR（兼容旧变量）→ MARVIS_CLIENT_ROOT（稳定根）
 *   → 插件 native/ → 注册表卸载项反推的安装根 → 常见路径。
 * 每一层都取同一安装根下**版本最高**的 win32-native。
 */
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

/** 当前 uskey 模式：auto（默认，先官方沙箱再纯 JS 524）/ official（native 别名）/ offline（纯 JS 524）/ local（旧 504） */
export function uskeyMode() {
  const raw = String(process.env.MARVIS_USKEY_MODE || "auto").trim().toLowerCase()
  if (raw === "local") return "local"
  if (raw === "native" || raw === "official") return "official"
  if (raw === "offline" || raw === "js" || raw === "js524") return "offline"
  return "auto"
}

function allowRandomUskey() {
  return process.env.MARVIS_ALLOW_RANDOM_USKEY === "1"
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
  const dir = ensureNativeDir()
  if (beaconTried && beacon && hasAll(dir)) return beacon
  // 客户端静默升级后旧版本目录会被删：清掉缓存，重新加载新版本。
  if (beaconTried && !hasAll(dir)) {
    beacon = null
    beaconTried = false
    beaconError = ""
  }
  if (beaconTried) return beacon
  beaconTried = true
  beaconVersion = String(appVersion || clientVersion())
  try {
    const missing = REQUIRED.filter((n) => !existsSync(join(dir, n)))
    if (missing.length) {
      beaconError = `缺 ${missing.join(" / ")}（目录 ${dir}）。装好 Marvis 客户端后重载插件即可；自定义安装用 MARVIS_CLIENT_ROOT 指到安装根目录（如 E:\\Program Files\\Tencent\\Marvis），MARVIS_NATIVE_DIR 仍可指到 win32-native。`
      return null
    }
    const mod = require(join(dir, "beacon_napi.node"))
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

/**
 * 官方沙箱链路是否可用（只做路径检查，不加载 DLL）。
 * 需要 Windows + win32-native 四件套 + 官方 sandbox_launcher.exe + helper。
 */
export function officialUskeyReady() {
  if (process.platform !== "win32") return false
  const dir = ensureNativeDir()
  return hasAll(dir) && existsSync(join(dir, "sandbox", "sandbox_launcher.exe")) && existsSync(USKEY_HELPER)
}

let stagedRuntimeExe = ""
let sandboxTagSeq = 0

const SANDBOX_ENV_KEYS = [
  "PATH",
  "SystemRoot",
  "windir",
  "SystemDrive",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "LOCALAPPDATA",
  "APPDATA",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "CommonProgramFiles",
  "CommonProgramFiles(x86)",
  "COMSPEC",
  "PATHEXT",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "USERNAME",
  "USERDOMAIN",
  "OS",
]

/** sandbox helper 只需要最小环境变量，不把宿主进程的 token/密钥环境带进去 */
function sandboxEnv() {
  const env = {}
  for (const key of SANDBOX_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  return env
}

/**
 * 准备一个名为 MarvisAgent.exe 的运行时副本/硬链接。
 *
 * 官方 uskey TLV 会带上进程名，只有进程名是 MarvisAgent.exe 时才是官方 524 结构；
 * 不能直接用 magpie-bun.exe / node.exe 的名字。
 */
function officialRuntimeExe() {
  const source = process.execPath
  let st = null
  try {
    st = statSync(source)
  } catch {
    /* ignore */
  }
  if (stagedRuntimeExe && existsSync(stagedRuntimeExe)) {
    try {
      if (st && statSync(stagedRuntimeExe).size === st.size) return stagedRuntimeExe
    } catch {
      /* ignore */
    }
    stagedRuntimeExe = ""
  }
  const cacheRoot = join(process.env.LOCALAPPDATA || tmpdir(), "magpie-marvis", "uskey-runtime")
  const key = createHash("sha1")
    .update(`${source}|${st?.size ?? 0}|${st?.mtimeMs ?? 0}`)
    .digest("hex")
    .slice(0, 12)
  const dir = join(cacheRoot, key)
  mkdirSync(dir, { recursive: true })
  const exe = join(dir, "MarvisAgent.exe")
  if (existsSync(exe)) {
    let ok = false
    try {
      ok = st ? statSync(exe).size === st.size : statSync(exe).size > 0
    } catch {
      ok = false
    }
    if (!ok) {
      try {
        unlinkSync(exe)
      } catch {
        /* ignore */
      }
    }
  }
  if (!existsSync(exe)) {
    try {
      linkSync(source, exe)
    } catch (err) {
      if (err?.code !== "EEXIST") {
        // 跨卷 / 非 NTFS：先写临时文件再 rename，避免中途失败留下半个 MarvisAgent.exe
        const tmp = `${exe}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`
        try {
          copyFileSync(source, tmp)
          renameSync(tmp, exe)
        } catch (copyErr) {
          try {
            unlinkSync(tmp)
          } catch {
            /* ignore */
          }
          throw copyErr
        }
      }
    }
  }
  // 清理旧运行时版本的缓存目录（仍被占用的文件删除失败就跳过）
  try {
    for (const name of readdirSync(cacheRoot)) {
      if (name === key) continue
      try {
        rmSync(join(cacheRoot, name), { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  stagedRuntimeExe = exe
  return exe
}

/**
 * 按官方链路离线出票：
 *   sandbox_launcher.exe（官方 sandbox）→ MarvisAgent.exe（helper）→ beacon_napi.node
 *   → getUskey("7800255", busInfo)
 *
 * 2026-12-27 实测：普通进程里同样调用返回 504；官方 sandbox 内返回 524（392 字节）。
 * sandbox_launcher 在 helper 写完后还会滞留 ~2.4s 才退出，所以这里轮询结果文件，
 * 拿到结果就结束 launcher，单次出票约 150-250ms。
 */
function officialUskey(busInfo, appVersion, accountGuid = "", timeoutMs = 15_000) {
  // 同一进程串行出票：sandbox_launcher 用的是固定日志路径，且一次请求只需要一张票
  const run = () => runOfficialUskey(busInfo, appVersion, accountGuid, timeoutMs)
  const next = officialUskeyChain.then(run, run)
  officialUskeyChain = next.then(
    () => {},
    () => {},
  )
  return next
}

let officialUskeyChain = Promise.resolve()

function runOfficialUskey(busInfo, appVersion, accountGuid, timeoutMs) {
  if (process.platform !== "win32") return Promise.reject(new Error("官方沙箱链路仅支持 Windows"))
  const dir = ensureNativeDir()
  const missing = REQUIRED.filter((n) => !existsSync(join(dir, n)))
  if (missing.length) return Promise.reject(new Error(`缺少官方原生组件 ${missing.join(" / ")}（目录 ${dir}）`))
  const launcher = join(dir, "sandbox", "sandbox_launcher.exe")
  if (!existsSync(launcher)) return Promise.reject(new Error(`缺少官方 sandbox_launcher.exe（${launcher}）`))
  if (!existsSync(USKEY_HELPER)) return Promise.reject(new Error(`缺少 uskey helper（${USKEY_HELPER}）`))

  const runtimeExe = officialRuntimeExe()
  const workDir = join(process.env.LOCALAPPDATA || tmpdir(), "magpie-marvis", "uskey-run")
  mkdirSync(workDir, { recursive: true })
  // 上次进程异常退出可能留下含 openid / uskey 的临时文件：超过 10 分钟的一并清掉
  try {
    const now = Date.now()
    for (const name of readdirSync(workDir)) {
      if (!/^(req|res)-/.test(name)) continue
      const file = join(workDir, name)
      try {
        if (now - statSync(file).mtimeMs > 10 * 60_000) unlinkSync(file)
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  const stamp = `${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`
  const reqFile = join(workDir, `req-${stamp}.json`)
  const resFile = join(workDir, `res-${stamp}.json`)
  const args = [
    "--launcher-tag",
    `S-${process.pid}-${Date.now()}-${(sandboxTagSeq++ % 1000) + 1}`,
    "--crash-reporter-dll",
    join(dir, "beacon_wrapper.dll"),
    "--target-cwd",
    dirname(runtimeExe),
    "--",
    runtimeExe,
    USKEY_HELPER,
    reqFile,
    resFile,
  ]

  return new Promise((resolve, reject) => {
    let child = null
    let poll = null
    let timer = null
    let done = false
    const cleanup = () => {
      if (poll) clearInterval(poll)
      if (timer) clearTimeout(timer)
      for (const f of [reqFile, resFile]) {
        try {
          unlinkSync(f)
        } catch {
          /* 清理失败不影响出票 */
        }
      }
    }
    const finish = (fn, value) => {
      if (done) return
      done = true
      // launcher 写完后还会滞留 ~2.4s；拿到结果/失败即可结束它
      try {
        child?.kill()
      } catch {
        /* ignore */
      }
      cleanup()
      fn(value)
    }
    const checkResult = () => {
      if (done || !existsSync(resFile)) return
      let parsed
      try {
        parsed = JSON.parse(readFileSync(resFile, "utf8"))
      } catch {
        return // helper 可能还没写完
      }
      if (!parsed?.ok) {
        finish(reject, new Error(`sandbox helper 失败：${parsed?.error || "unknown"}`))
        return
      }
      const ticket = String(parsed.uskey ?? "").trim()
      // 官方当前固定 524 字符（392 字节）；qimei 为空时 SDK 会返回 1760 等异常兜底串，必须拒绝
      if (!ticket || !/^[A-Za-z0-9+/]+={0,2}$/.test(ticket) || ticket.length !== OFFICIAL_USKEY_LENGTH) {
        finish(
          reject,
          new Error(
            `官方链路 uskey 长度异常：收到 ${ticket.length} 字符（期望 ${OFFICIAL_USKEY_LENGTH}）`,
          ),
        )
        return
      }
      const qimei36 = String(parsed.qimei36 ?? "").trim()
      finish(resolve, { uskey: ticket, qimei36: LOCAL_QIMEI_RX.test(qimei36) ? qimei36.toLowerCase() : "" })
    }

    try {
      writeFileSync(
        reqFile,
        JSON.stringify({
          nativeDir: dir,
          appKey: APP_KEY,
          appVersion: String(appVersion || clientVersion()),
          busiid: USKEY_BUS_ID,
          busInfo,
          // 虚拟设备账号：让 SDK common_params.guid 与请求头 Ual-Access-Guid / token 绑定的一致
          guid: /^[0-9a-f]{32}$/i.test(String(accountGuid || ""))
            ? String(accountGuid).trim().toLowerCase()
            : "",
        }),
      )
      child = spawn(launcher, args, {
        windowsHide: true,
        stdio: "ignore",
        env: sandboxEnv(),
      })
    } catch (err) {
      finish(reject, err)
      return
    }
    child.on("error", (err) => finish(reject, err))
    child.on("exit", (code, signal) => {
      checkResult()
      if (!done) {
        finish(
          reject,
          new Error(
            `sandbox helper 未产出结果（exit=${code ?? "null"}${signal ? ` signal=${signal}` : ""}）`,
          ),
        )
      }
    })
    poll = setInterval(checkResult, 15)
    timer = setTimeout(() => finish(reject, new Error(`sandbox helper 超时（${timeoutMs}ms）`)), timeoutMs)
  })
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

const LOCAL_QIMEI_RX = /^[0-9a-f]{36}$/i

/**
 * 按请求上下文出票，并返回实际使用的 qimei36 与后端。
 *
 * 请求头 `Ual-Access-MarvisExt.qimei36` 必须取这里的 `qimei36`，不能自己再读一次，
 * 否则官方沙箱 / 离线 524 / 504 的内嵌 qimei 与请求头可能对不上。
 *
 * @param {string} busInfo
 * @param {string} appVersion Agent 版本（传给官方 sandbox SDK）
 * @param {{ guid?: string, login_openid?: string, login_type?: string }} [account]
 * @param {string} [qimeiOverride] 面板/选项提供的 qimei36（36 位 hex）；无效或空则按 qimei36Of() 读取
 * @returns {Promise<{ uskey: string, qimei36: string, backend: "official"|"offline"|"local"|"external"|"random" }>}
 */
export async function getUskeyTicket(busInfo, appVersion, account = {}, qimeiOverride = "") {
  if (!busInfo) throw new Error("getUskey 需要 busInfo")

  const common = {
    guid: String(account.guid ?? ""),
    login_openid: String(account.login_openid ?? ""),
    login_type: String(account.login_type ?? "6"),
  }
  const mode = uskeyMode()
  const sandboxEligible = mode === "auto" || mode === "official"
  const sandboxReady = sandboxEligible && officialUskeyReady()
  let officialError = ""

  // auto / official：先走官方沙箱链路（524 字符）
  if (sandboxEligible) {
    try {
      const res = await officialUskey(busInfo, appVersion, account?.guid ?? "")
      beaconError = ""
      return {
        uskey: res.uskey,
        qimei36: res.qimei36 || qimei36Of({ ignoreEnv: true }),
        backend: "official",
      }
    } catch (err) {
      officialError = `官方沙箱链路：${err?.message ?? err}`
      beaconError = officialError
      if (mode === "official") {
        // 显式 official/native：不静默回退到纯 JS，只允许外部出票 / 开发兜底
        const external = await externalUskey(common, busInfo)
        if (external) {
          return {
            uskey: external,
            qimei36: LOCAL_QIMEI_RX.test(externalQimei) ? externalQimei.toLowerCase() : "",
            backend: "external",
          }
        }
        if (allowRandomUskey()) {
          warn(`${officialError}，使用随机 uskey（MARVIS_ALLOW_RANDOM_USKEY=1 仅开发兜底）；上游会 4100404。`)
          return { uskey: randomUskey(), qimei36: "", backend: "random" }
        }
        throw new Error(
          `Marvis 设备指纹出票失败：${officialError}。` +
            `请确认本机装过最新版 Marvis 客户端（需 win32-native + sandbox_launcher.exe），` +
            `Docker 场景可设置 MARVIS_USKEY_URL，或设置 MARVIS_USKEY_MODE=offline 改用纯 JS 524 签名。`,
        )
      }
    }
  }

  const forced = /^[0-9a-f]{36}$/i.test(String(qimeiOverride || "").trim())
    ? String(qimeiOverride).trim().toLowerCase()
    : ""
  // 官方 sandbox 会跑时，header 已经忽略面板/环境 qimei；这里也必须用同一个来源。
  // 但 sandbox 失败后允许退回 MARVIS_QIMEI36，否则“qimei.dll 空、面板有值”会白白落到 504。
  let qimei = forced || qimei36Of({ ignoreEnv: sandboxReady })
  if (sandboxReady && !LOCAL_QIMEI_RX.test(qimei)) {
    const envQimei = qimei36Of({ ignoreEnv: false })
    if (LOCAL_QIMEI_RX.test(envQimei) && envQimei !== qimei) qimei = envQimei
  }
  const qimeiError = LOCAL_QIMEI_RX.test(qimei)
    ? ""
    : !qimei
      ? "缺少 qimei36"
      : /^[0-9a-f]{40}$/i.test(qimei)
        ? "qimei36 需要 36 位 hex（当前 40 位，请提供 36 位）"
        : `qimei36 必须是 36 位 hex（当前 ${qimei.length} 位）`

  // 纯 JS 离线 524：offline 显式模式，或 auto 在官方沙箱失败后的首选回落。
  let offlineError = ""
  if (mode !== "local" && !qimeiError) {
    try {
      return { uskey: mintOfficialUskey(qimei, busInfo), qimei36: qimei, backend: "offline" }
    } catch (err) {
      offlineError = `纯 JS 524 签名失败：${err?.message ?? err}`
      if (mode === "auto") {
        warn(`${officialError ? `${officialError}；` : ""}${offlineError}；回落到旧 504 本地签名`)
      }
    }
  }

  if (mode === "offline") {
    const external = await externalUskey(common, busInfo)
    if (external) {
      return {
        uskey: external,
        qimei36: LOCAL_QIMEI_RX.test(externalQimei) ? externalQimei.toLowerCase() : qimei,
        backend: "external",
      }
    }
    if (allowRandomUskey()) {
      warn(`${offlineError || qimeiError}，使用随机 uskey（MARVIS_ALLOW_RANDOM_USKEY=1 仅开发兜底）；上游会 4100404。`)
      return { uskey: randomUskey(), qimei36: qimei, backend: "random" }
    }
    throw new Error(
      `Marvis 设备指纹出票失败（MARVIS_USKEY_MODE=offline）：${offlineError || qimeiError}。` +
        `请设置 MARVIS_QIMEI36（36 位 hex）或把 qimei36 放到 native/qimei36.txt；` +
        `Docker 场景可设置 MARVIS_USKEY_URL。`,
    )
  }

  // local 模式，或 auto 在 524 也失败时：旧 504 本地签名。
  let localError = ""
  if (!qimeiError) {
    try {
      return { uskey: mintUskey(qimei, busInfo), qimei36: qimei, backend: "local" }
    } catch (err) {
      localError = `本地签名失败：${err?.message ?? err}`
    }
  } else {
    localError = qimeiError
  }

  // 显式配置了外部出票服务时仍允许兜底（Docker / 本机无 qimei 的场景）
  const external = await externalUskey(common, busInfo)
  if (external) {
    return {
      uskey: external,
      qimei36: LOCAL_QIMEI_RX.test(externalQimei) ? externalQimei.toLowerCase() : qimei,
      backend: "external",
    }
  }

  if (allowRandomUskey()) {
    warn(`${officialError || offlineError || localError}，使用随机 uskey（MARVIS_ALLOW_RANDOM_USKEY=1 仅开发兜底）；上游会 4100404。`)
    return { uskey: randomUskey(), qimei36: qimei, backend: "random" }
  }

  const modeLabel = mode === "local" ? "（MARVIS_USKEY_MODE=local）" : "（auto 回落 local）"
  const detail = [officialError, offlineError, localError].filter(Boolean).join("；")
  throw new Error(
    `Marvis 设备指纹出票失败${modeLabel}：${detail}。` +
      `请设置 MARVIS_QIMEI36（36 位 hex）或把 qimei36 放到 native/qimei36.txt；` +
      `Docker 场景可设置 MARVIS_USKEY_URL；或确认最新版 Marvis 客户端安装完整以使用官方沙箱链路。`,
  )
}

/**
 * 只要 uskey 字符串的兼容入口。
 *
 * @param {string} busInfo
 * @param {string} appVersion
 * @param {{ guid?: string, login_openid?: string, login_type?: string }} [account]
 * @param {string} [qimeiOverride]
 * @returns {Promise<string>}
 */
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
 * 设备 qimei36：MARVIS_QIMEI36 → native/qimei36.txt → 客户端数据 → Beacon.getQimei()
 *
 * ⚠ 显式设置了 MARVIS_QIMEI36 但格式无效时返回空串（不悄悄改用本机另一个设备的值），
 *   让本地签名给出明确报错。
 */
export function qimei36Of(options = {}) {
  const envRaw = options.ignoreEnv ? "" : String(process.env.MARVIS_QIMEI36 ?? "").trim()
  if (envRaw) {
    if (/^[0-9a-f]{36,40}$/i.test(envRaw)) return envRaw.toLowerCase()
    warn("MARVIS_QIMEI36 格式无效（需要 36 位 hex），不会自动改用客户端数据")
    return ""
  }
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

/**
 * 客户端版本（Marvis-Agent/Agent，写进 MarvisExt.clientVersion）。
 *
 * 官方客户端的 `Ual-Access-MarvisExt.clientVersion` 取的是 MarvisAgent 目录版本
 * （例如 `1.60.3800.870`），不是 MarvisHost.log 里 title_rewrite 的应用版本
 * （当前可能是 `1.60.3800.108`）。后者曾导致插件把头写成应用版本。
 */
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

/** 当前是否具备官方沙箱出票条件（诊断用；只查路径，不加载 DLL） */
export function usingNativeFingerprint() {
  return officialUskeyReady()
}

export function fingerprintStatus() {
  const mode = uskeyMode()
  const qimei = qimei36Of()
  const localReady = LOCAL_QIMEI_RX.test(qimei)
  // 诊断状态不主动 require 官方 native / 启动 sandbox：只报告路径是否齐全。
  ensureNativeDir()
  const native = hasAll(NATIVE_DIR)
  const officialReady = officialUskeyReady()
  const offlineReady = localReady
  const external = Boolean(uskeyUrl())
  const fallback =
    external ? "external" : allowRandomUskey() ? "random" : "none"
  const backend =
    mode === "local"
      ? localReady
        ? "local"
        : fallback
      : mode === "offline"
        ? offlineReady
          ? "offline"
          : fallback
        : officialReady
          ? "official"
          : offlineReady
            ? "offline"
            : fallback
  return {
    mode,
    native,
    officialReady,
    offlineReady,
    appVersion: mode === "local" ? "" : officialAppVersion(),
    nativeDir: NATIVE_DIR,
    beaconVersion,
    beaconError,
    qimei36: qimei ? `${qimei.slice(0, 6)}…` : "",
    qimei36Length: qimei.length,
    localReady,
    external,
    backend,
  }
}

/** 给用户看的说明 */
export function fingerprintHint() {
  const mode = uskeyMode()
  const qimei = qimei36Of()
  if (mode === "local") {
    if (LOCAL_QIMEI_RX.test(qimei)) {
      return "使用纯 JS 本地算法现签设备指纹（qimei36 来自 MARVIS_QIMEI36 / 本机客户端数据）"
    }
    if (uskeyUrl()) return "本地缺少 qimei36，将回落到外部出票服务（MARVIS_USKEY_URL / native/uskey-url.txt）"
    if (officialUskeyReady()) {
      return "本地签名缺少 36 位 qimei36：设置 MARVIS_QIMEI36 或 native/qimei36.txt，或切 MARVIS_USKEY_MODE=offline / official"
    }
    return "本地签名缺少 36 位 qimei36：设置 MARVIS_QIMEI36 或 native/qimei36.txt"
  }
  if (mode === "offline") {
    if (LOCAL_QIMEI_RX.test(qimei)) {
      return "使用纯 JS 离线算法生成官方形状设备指纹（默认 524 字符 uskey；不调用客户端 DLL）"
    }
    if (uskeyUrl()) return "纯 JS 524 缺少 qimei36，将回落到外部出票服务（MARVIS_USKEY_URL / native/uskey-url.txt）"
    return "纯 JS 524 签名缺少 36 位 qimei36：设置 MARVIS_QIMEI36 或 native/qimei36.txt"
  }
  if (officialUskeyReady()) {
    return "使用官方 Marvis 客户端 sandbox 链路现签设备指纹（busiid=7800255，524 字符 uskey）"
  }
  if (mode === "auto" && LOCAL_QIMEI_RX.test(qimei)) {
    return "未找到可用官方客户端 sandbox，auto 使用纯 JS 离线 524 签名（失败才回落 504）"
  }
  if (uskeyUrl()) return "使用外部出票服务（MARVIS_USKEY_URL / native/uskey-url.txt）"
  if (mode === "official") {
    return "官方沙箱链路不可用：需要 Windows + 最新版客户端（win32-native 四件套 + sandbox_launcher.exe）"
  }
  return "未配置真实出票：随机 uskey 会被上游 4100404 拦截（MARVIS_ALLOW_RANDOM_USKEY=1 仅开发兜底）"
}
