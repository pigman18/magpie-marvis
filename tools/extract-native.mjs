// 从本机已安装的 Marvis Windows 客户端提取 Beacon SDK 的 4 个文件到插件 native/。
// 用法：node tools/extract-native.mjs [Marvis 安装目录或 win32-native 目录]
//
// 查找顺序：
//   1. 命令行参数或 MARVIS_HOME
//   2. Windows 注册表里的 Tencent\Marvis InstallPath、卸载项和 App Paths
//   3. 开始菜单、桌面快捷方式的目标
//   4. Program Files / LOCALAPPDATA 等标准目录兜底
//
// 只复制，不改客户端。复制前请确认你使用本插件的方式符合腾讯的服务条款。

import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const NATIVE = join(ROOT, "native")
const FILES = ["beacon_napi.node", "qimei.dll", "beacon_sdk.dll", "beacon_wrapper.dll"]
const IS_WINDOWS = process.platform === "win32"

function isFile(path) {
  try {
    const stat = statSync(path)
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

function isNativeDir(dir) {
  return FILES.every((file) => isFile(join(dir, file)))
}

function compareVersions(left, right) {
  const a = left.split(/[^0-9]+/).filter(Boolean).map(Number)
  const b = right.split(/[^0-9]+/).filter(Boolean).map(Number)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] || 0) - (b[i] || 0)
    if (diff !== 0) return diff
  }
  return 0
}

function nativeDirsUnderApplication(appDir) {
  if (!appDir || !existsSync(appDir)) return []
  let versions = []
  try {
    versions = readdirSync(appDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(compareVersions)
      .reverse()
  } catch {
    return []
  }
  const out = []
  for (const version of versions) {
    const dir = join(appDir, version, "win32-native")
    if (isNativeDir(dir)) out.push(dir)
  }
  return out
}

function cleanPath(raw) {
  let value = String(raw || "").trim()
  const quoted = value.match(/^"([^"]+)"/)
  if (quoted) {
    value = quoted[1]
  } else {
    value = value.replace(/,\s*-?\d+\s*$/, "").trim()
    const exe = value.match(/^(.*?\.exe)(?:\s|$)/i)
    if (exe) value = exe[1]
  }
  return value
}

function addInstallPath(raw, out) {
  const value = cleanPath(raw)
  if (!value || !existsSync(value)) return
  let current
  try {
    current = resolve(statSync(value).isFile() ? dirname(value) : value)
  } catch {
    return
  }
  for (let depth = 0; depth < 6; depth++) {
    if (basename(current).toLowerCase() === "win32-native" && isNativeDir(current)) out.push(current)
    const appDir = basename(current).toLowerCase() === "application"
      ? current
      : join(current, "Application")
    out.push(...nativeDirsUnderApplication(appDir))
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
}

function regValue(key, name) {
  const args = ["query", key]
  if (name) args.push("/v", name)
  else args.push("/ve")
  try {
    const out = execFileSync("reg.exe", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    })
    for (const line of out.split(/\r?\n/)) {
      const match = line.match(/\s+REG_(?:EXPAND_)?SZ\s+(.*)$/i)
      if (match) return match[1].trim()
    }
  } catch {
  }
  return ""
}

function registryCandidates(out) {
  for (const hive of ["HKLM", "HKCU"]) {
    for (const key of [
      `${hive}\\SOFTWARE\\Tencent\\Marvis`,
      `${hive}\\SOFTWARE\\WOW6432Node\\Tencent\\Marvis`,
    ]) {
      addInstallPath(regValue(key, "InstallPath"), out)
    }
    for (const key of [
      `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Marvis`,
      `${hive}\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Marvis`,
    ]) {
      if (!regValue(key, "DisplayName")) continue
      for (const name of ["InstallLocation", "DisplayIcon", "UninstallString"]) {
        addInstallPath(regValue(key, name), out)
      }
    }
    for (const key of [
      `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Marvis.exe`,
    ]) {
      addInstallPath(regValue(key), out)
    }
  }
}

function shortcutCandidates(out) {
  if (!IS_WINDOWS) return
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$ws=New-Object -ComObject WScript.Shell",
    "$dirs=@($env:ProgramData + '\\Microsoft\\Windows\\Start Menu\\Programs', $env:APPDATA + '\\Microsoft\\Windows\\Start Menu\\Programs', $env:USERPROFILE + '\\Desktop', $env:PUBLIC + '\\Desktop')",
    "Get-ChildItem -LiteralPath $dirs -Recurse -Filter '*.lnk' | ForEach-Object { $t=$ws.CreateShortcut($_.FullName).TargetPath; if ($t -match 'Marvis.*\\.exe$') { Write-Output $t } }",
  ].join("; ")
  try {
    const outText = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    })
    for (const path of outText.split(/\r?\n/)) addInstallPath(path, out)
  } catch {
  }
}

function standardCandidates(out) {
  const bases = []
  for (const env of ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "LOCALAPPDATA"]) {
    if (process.env[env]) bases.push(process.env[env])
  }
  for (let code = 67; code <= 90; code++) {
    const root = `${String.fromCharCode(code)}:\\`
    if (!existsSync(root)) continue
    bases.push(join(root, "Program Files"), join(root, "Program Files (x86)"))
  }
  for (const base of [...new Set(bases)]) {
    for (const suffix of [
      join("Tencent", "Marvis"),
      join("Programs", "Marvis"),
      "Marvis",
    ]) {
      addInstallPath(join(base, suffix), out)
    }
  }
}

function candidates() {
  const out = []
  addInstallPath(process.argv[2] || process.env.MARVIS_HOME, out)
  if (out.length === 0 && IS_WINDOWS) registryCandidates(out)
  if (out.length === 0 && IS_WINDOWS) shortcutCandidates(out)
  if (out.length === 0) standardCandidates(out)
  return out
}

const uniqueDirs = new Map()
for (const dir of candidates()) {
  const resolved = resolve(dir)
  const key = resolved.toLowerCase()
  if (!uniqueDirs.has(key)) uniqueDirs.set(key, resolved)
}
const dirs = [...uniqueDirs.values()]
if (dirs.length === 0) {
  console.error("没有找到包含完整 4 个文件的 Marvis win32-native 目录。")
  console.error("请传入 Marvis 安装目录，例如：node tools\\extract-native.mjs \"D:\\path\\to\\Marvis\"")
  process.exit(1)
}

mkdirSync(NATIVE, { recursive: true })
const src = dirs[0]
for (const file of FILES) {
  const from = join(src, file)
  if (!existsSync(from)) {
    console.error(`缺少 ${file}（目录 ${src}）`)
    process.exit(1)
  }
  copyFileSync(from, join(NATIVE, file))
  console.log(`copied ${file}`)
}
console.log(`完成：${NATIVE}`)
console.log(`来源：${src}`)
console.log("可选：把真实 qimei36 写进 native/qimei36.txt，或设置 MARVIS_QIMEI36。")
