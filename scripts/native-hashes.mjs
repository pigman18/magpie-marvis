#!/usr/bin/env node
// native-hashes.mjs —— 记录/核对 Marvis 客户端四件套与本体 Marvis.exe 的哈希
//
// 用法：
//   node scripts/native-hashes.mjs            # 打印当前哈希（JSON）
//   node scripts/native-hashes.mjs --write    # 写入 scripts/native-hashes.json 作为基线
//   node scripts/native-hashes.mjs --check    # 与基线比较；四件套或本体 exe 变了退出码 1
//
// 目录解析复用 src/marvis/fingerprint.mjs：
//   MARVIS_NATIVE_DIR → MARVIS_CLIENT_ROOT → 插件 native/ → 注册表/常见 Windows 安装路径
// 自定义安装示例：
//   MARVIS_CLIENT_ROOT="E:\\Program Files\\Tencent\\Marvis" node scripts/native-hashes.mjs --write
//
// 只读文件，不启动客户端、不联网。

import { createHash } from "node:crypto"
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  REQUIRED,
  clientVersion,
  clientPlatformVersion,
  resolveNativeDir,
} from "../src/marvis/fingerprint.mjs"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const BASELINE = join(ROOT, "scripts", "native-hashes.json")
const ARGS = process.argv.slice(2)
const MODE = ARGS.includes("--check") ? "check" : ARGS.includes("--write") ? "write" : "print"

function digest(file) {
  const buf = readFileSync(file)
  return {
    size: buf.length,
    md5: createHash("md5").update(buf).digest("hex"),
    sha256: createHash("sha256").update(buf).digest("hex"),
  }
}

function fileEntry(file) {
  if (!existsSync(file)) return null
  return digest(file)
}

function current() {
  const nativeDir = resolveNativeDir()
  if (!nativeDir) throw new Error("没有找到 Marvis 的 win32-native 目录")
  const missing = REQUIRED.filter((name) => !existsSync(join(nativeDir, name)))
  if (missing.length) {
    throw new Error(`win32-native 目录缺文件：${missing.join(" / ")}（目录 ${nativeDir}）`)
  }
  const native = {}
  for (const name of REQUIRED) native[name] = fileEntry(join(nativeDir, name))
  const clientPath = join(dirname(nativeDir), "Marvis.exe")
  return {
    schema: 1,
    recordedAt: new Date().toISOString(),
    platformVersion: clientPlatformVersion(),
    agentVersion: clientVersion(),
    native,
    client: clientPath && existsSync(clientPath) ? { "Marvis.exe": fileEntry(clientPath) } : {},
  }
}

function compare(expected, actual) {
  const problems = []
  const expectedFiles = { ...(expected.native || {}), ...(expected.client || {}) }
  const actualFiles = { ...(actual.native || {}), ...(actual.client || {}) }
  for (const [name, wanted] of Object.entries(expectedFiles)) {
    const got = actualFiles[name]
    if (!got) {
      problems.push(`${name}: 当前找不到`)
      continue
    }
    for (const field of ["size", "md5", "sha256"]) {
      if (wanted?.[field] !== got?.[field]) {
        problems.push(`${name}: ${field} ${wanted?.[field] ?? "?"} → ${got?.[field] ?? "?"}`)
      }
    }
  }
  return problems
}

const data = current()

if (MODE === "write") {
  writeFileSync(BASELINE, `${JSON.stringify(data, null, 2)}\n`, "utf8")
  console.log(`wrote ${BASELINE}`)
  for (const [name, info] of Object.entries({ ...data.native, ...data.client })) {
    console.log(`${name}\t${info.size}\t${info.md5}`)
  }
  process.exit(0)
}

if (MODE === "check") {
  if (!existsSync(BASELINE)) {
    console.error(`没有基线文件 ${BASELINE}；先运行 node scripts/native-hashes.mjs --write`)
    process.exit(1)
  }
  const expected = JSON.parse(readFileSync(BASELINE, "utf8"))
  const problems = compare(expected, data)
  if (problems.length) {
    console.error("native/客户端哈希已变化：")
    for (const line of problems) console.error(`  ✗ ${line}`)
    process.exit(1)
  }
  console.log("native/客户端哈希与基线一致")
  process.exit(0)
}

console.log(JSON.stringify(data, null, 2))