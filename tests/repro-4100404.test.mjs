// 复刻 Marvis 请求（用新生成的 qimei36）——验证是否还会 4100404
//
// 凭据来源（按新鲜度择优）：
//   1. 环境变量 MARVIS_TOKEN / MARVIS_OPENID / MARVIS_GUID
//   2. ~/.config/magpie/marvis-credentials.json
//   3. %TEMP%\Tencent\Marvis\logs\MarvisHost.log（客户端登录日志）
//
// qimei36：每次用 scripts/qimei/qimei-gen.mjs 随机 MAC 新生成（不用本机真机 qimei）。
// 可用 QIMEI_GEN 环境变量覆盖脚本路径。
//
// 跑法：MARVIS_LIVE=1 node --test tests/repro-4100404.test.mjs（默认跳过，避免 CI/日常 npm test 发真实请求）

import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, "..")

process.env.MAGPIE_MARVIS_QIMEI_FILE = process.env.MAGPIE_MARVIS_QIMEI_FILE || join(tmpdir(), `magpie-marvis-repro-qimei-${process.pid}.json`)
process.env.MAGPIE_MARVIS_QIMEI_POOL_FILE = process.env.MAGPIE_MARVIS_QIMEI_POOL_FILE || join(tmpdir(), `magpie-marvis-repro-qimei-${process.pid}.pool.json`)
if (!process.env.MARVIS_COOLDOWN_FILE) {
  process.env.MARVIS_COOLDOWN_FILE = join(tmpdir(), `magpie-marvis-cooldown-repro-${process.pid}.json`)
}

const LOGIN_RX = /open_id=([0-9A-Za-z_-]{16,64}) login_type=(\w+) guid=([0-9a-fA-F]{32}) expire_time=(\d{9,11})/g
const TOKEN_RX = /"Ual-Access-Access-Token":"([^"]+)"/g

function parseLog(text) {
  let last = null
  for (const m of text.matchAll(LOGIN_RX)) last = m
  if (!last) return null
  let token = ""
  for (const m of text.matchAll(TOKEN_RX)) token = m[1]
  if (!token) return null
  return { openid: last[1], guid: last[3].toLowerCase(), accessToken: token, source: "client-log" }
}

function readAccount() {
  const openid = String(process.env.MARVIS_OPENID ?? "").trim()
  const token = String(process.env.MARVIS_TOKEN ?? "").trim()
  const guid = String(process.env.MARVIS_GUID ?? "").trim()
  if (openid && token && guid) return { openid, accessToken: token, guid: guid.toLowerCase(), source: "env" }

  let cache = null
  const cachePath = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie", "marvis-credentials.json")
  if (existsSync(cachePath)) {
    try {
      const j = JSON.parse(readFileSync(cachePath, "utf8"))
      cache = { openid: j.openid, accessToken: j.accessToken, guid: String(j.guid).toLowerCase(), mtime: Number(j.savedAt ?? 0), source: "cache" }
    } catch { /* skip */ }
  }
  let log = null
  const logPath = join(String(process.env.TEMP || tmpdir()), "Tencent", "Marvis", "logs", "MarvisHost.log")
  if (existsSync(logPath)) {
    try {
      const acct = parseLog(readFileSync(logPath, "utf8"))
      if (acct) log = { ...acct, mtime: statSync(logPath).mtimeMs }
    } catch { /* skip */ }
  }
  if (!log) return cache
  if (!cache) return log
  if (log.mtime > cache.mtime + 2000) return log
  if (cache.openid !== log.openid && log.mtime >= cache.mtime) return log
  return cache
}

function newQimei() {
  const script = process.env.QIMEI_GEN || join(REPO, "..", "..", "scripts", "qimei", "qimei-gen.mjs")
  const out = execFileSync(process.execPath, [script, "--json"], { encoding: "utf8", timeout: 30000 })
  const j = JSON.parse(out)
  assert.match(j.qimei36, /^[0-9a-f]{36}$/i)
  return j
}

const LIVE = process.env.MARVIS_LIVE === "1"

test("新生成 qimei + 插件 loader 复刻请求", { skip: !LIVE && "真实请求：设 MARVIS_LIVE=1 才跑（需要本机 Marvis 凭据）" }, async () => {
  const acct = readAccount()
  assert.ok(acct, "找不到 Marvis 凭据（env / ~/.config/magpie/marvis-credentials.json / MarvisHost.log）")
  console.log("account:", { openidLen: acct.openid.length, guid: acct.guid, source: acct.source })

  const q = newQimei()
  console.log("new qimei:", q.qimei36, "mac:", q.mac, "cpt2:", JSON.stringify(q.cpt2))
  process.env.MARVIS_QIMEI36 = q.qimei36

  const AUTH = { access: acct.accessToken, metadata: { openid: acct.openid, guid: acct.guid, loginType: "6" } }
  const { MarvisAuthPlugin } = await import("../index.mjs")
  const plugin = await MarvisAuthPlugin({})
  const loader = await plugin.auth.loader(async () => AUTH)

  const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek-v4.1-flash-external",
      messages: [{ role: "user", content: "1+1=?" }],
      stream: false,
    }),
  })
  const text = await res.text()
  console.log("HTTP", res.status, text.slice(0, 300))
  assert.equal(res.status, 200, `请求失败：HTTP ${res.status} ${text.slice(0, 300)}`)
})
