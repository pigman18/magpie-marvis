#!/usr/bin/env node
// marvis-cdp-capture.mjs —— 连到 Marvis.exe 的 Electron 调试端口，记录内部登录弹窗的
// 页面导航与网络请求（URL 路径、方法、状态、目标进程），不注入脚本、不修改客户端。
//
// 为什么需要它：2026-12-27 观察到 Marvis 登录从「调用系统浏览器」变成「应用内弹窗」，
// 说明登录页/回调链路可能改成了 Electron BrowserWindow/webview。普通进程监听只能看到
// IP:443；这个脚本能直接看到弹窗访问的 URL 与接口路径。
//
// 前置：Marvis 必须以调试端口启动。正常关闭 Marvis 后运行：
//   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-marvis-debug.ps1
// 或手工：
//   & "E:\Program Files\Tencent\Marvis\Application\1.60.3800.108\Marvis.exe" --remote-debugging-port=9222
//
// 用法：
//   node scripts/marvis-cdp-capture.mjs --port 9222
//   node scripts/marvis-cdp-capture.mjs --port 9222 --out C:\Temp\marvis-login.jsonl
//   node scripts/marvis-cdp-capture.mjs --port 9222 --duration 600
//
// 输出 JSONL：kind=target/request/response/failed/websocket；URL 查询参数值会替换成
// <redacted>，避免把 code/state/token 写进日志。Ctrl+C 结束。
//
// Node 22+ 自带 fetch / WebSocket；不需要第三方依赖。

import { appendFileSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"

const args = process.argv.slice(2)
function arg(name, fallback = "") {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback
}
const port = Number(arg("--port", "9222"))
const duration = Number(arg("--duration", "0"))
const out = arg("--out", join(tmpdir(), `marvis-cdp-${Date.now()}.jsonl`))
const intervalMs = Number(arg("--interval", "1500"))
if (!Number.isInteger(port) || port <= 0) throw new Error("--port 必须是整数")
mkdirSync(dirname(out), { recursive: true })

const log = (obj) => {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...obj })
  appendFileSync(out, `${line}\n`, "utf8")
  console.log(line)
}

function safeUrl(raw) {
  try {
    const u = new URL(String(raw))
    for (const key of [...u.searchParams.keys()]) u.searchParams.set(key, "<redacted>")
    u.hash = ""
    return u.toString()
  } catch {
    return String(raw).replace(/\?.*$/, "?<redacted>")
  }
}

function headerNames(headers) {
  return headers && typeof headers === "object" ? Object.keys(headers).sort() : []
}

const targets = new Map()
const sockets = new Map()
let stopped = false

async function listTargets() {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

function attach(target) {
  if (sockets.has(target.id)) return
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  sockets.set(target.id, ws)
  targets.set(target.id, target)
  let nextId = 0
  const send = (method, params = {}) => {
    try {
      ws.send(JSON.stringify({ id: ++nextId, method, params }))
    } catch {
      /* socket 关闭 */
    }
  }
  ws.addEventListener("open", () => {
    log({
      kind: "target",
      target: target.id,
      target_type: target.type,
      title: target.title,
      url: safeUrl(target.url),
    })
    send("Network.enable")
    send("Page.enable")
  })
  ws.addEventListener("message", (event) => {
    let msg
    try {
      msg = JSON.parse(String(event.data))
    } catch {
      return
    }
    const p = msg.params ?? {}
    if (msg.method === "Network.requestWillBeSent") {
      const r = p.request ?? {}
      log({
        kind: "request",
        target: target.id,
        request_id: p.requestId,
        method: r.method,
        url: safeUrl(r.url),
        resource_type: p.type,
        initiator: p.initiator?.type ?? "",
        header_names: headerNames(r.headers),
      })
      return
    }
    if (msg.method === "Network.responseReceived") {
      const r = p.response ?? {}
      log({
        kind: "response",
        target: target.id,
        request_id: p.requestId,
        status: r.status,
        mime_type: r.mimeType,
        remote_ip: r.remoteIPAddress ?? "",
        remote_port: r.remotePort ?? null,
        from_disk_cache: Boolean(r.fromDiskCache),
        url: safeUrl(r.url),
      })
      return
    }
    if (msg.method === "Network.loadingFailed") {
      log({
        kind: "failed",
        target: target.id,
        request_id: p.requestId,
        error: p.errorText ?? "",
        blocked_reason: p.blockedReason ?? "",
        canceled: Boolean(p.canceled),
      })
      return
    }
    if (msg.method === "Network.webSocketCreated") {
      log({ kind: "websocket", target: target.id, url: safeUrl(p.url) })
    }
  })
  const close = () => {
    sockets.delete(target.id)
    targets.delete(target.id)
  }
  ws.addEventListener("close", close)
  ws.addEventListener("error", () => {
    close()
  })
}

async function main() {
  let announced = false
  const started = Date.now()
  while (!stopped) {
    if (duration > 0 && Date.now() - started >= duration * 1000) break
    try {
      const list = await listTargets()
      if (!announced) {
        announced = true
        log({ kind: "connected", port, output: out, target_count: list.length })
      }
      for (const t of list) {
        if (t.webSocketDebuggerUrl) attach(t)
      }
    } catch (e) {
      if (!announced) {
        announced = true
        log({ kind: "waiting", port, error: String(e?.message ?? e).slice(0, 200) })
      }
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  for (const ws of sockets.values()) {
    try {
      ws.close()
    } catch {
      /* ignore */
    }
  }
  log({ kind: "stop", output: out })
}

process.on("SIGINT", () => {
  stopped = true
})

main().catch((e) => {
  console.error(String(e?.stack ?? e))
  process.exit(1)
})