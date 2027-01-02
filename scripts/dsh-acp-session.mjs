#!/usr/bin/env node
// Run one DeepSeek Harness (DSH) ACP session against a chosen model and capture
// streamed reasoning, assistant text, tool calls and permission events.
//
// Usage:
//   node scripts/dsh-acp-session.mjs --task "..." [--cwd DIR] [--model marvis/deepseek-v4-flash-official]
//        [--out DIR] [--timeout-ms 180000] [--effort high]
//
// DSH's built-in ACP profile reads providers/settings from $DSH_HOME (.dsh).
// We spawn the same CLI entry the desktop dsh.cmd wraps, speak ACP JSON-RPC over
// newline-delimited stdio, select the Magpie/Marvis model and auto-approve tool
// permission prompts.

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync, appendFileSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import readline from "node:readline"

function parseArgs(argv) {
  const out = {
    task: "",
    cwd: process.cwd(),
    model: "marvis/deepseek-v4-flash-official",
    effort: "",
    out: "",
    taskFile: "",
    timeoutMs: 180000,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === "--task") out.task = String(argv[++i] ?? "")
    else if (a === "--task-file") out.taskFile = String(argv[++i] ?? "")
    else if (a === "--cwd") out.cwd = resolve(String(argv[++i] ?? out.cwd))
    else if (a === "--model") out.model = String(argv[++i] ?? out.model)
    else if (a === "--effort") out.effort = String(argv[++i] ?? "")
    else if (a === "--out") out.out = resolve(String(argv[++i] ?? ""))
    else if (a === "--timeout-ms") out.timeoutMs = Number(argv[++i]) || out.timeoutMs
    else if (a === "-h" || a === "--help") {
      console.log("Usage: node scripts/dsh-acp-session.mjs --task TEXT [--task-file FILE] [--cwd DIR] [--model marvis/...] [--effort LEVEL] [--out DIR] [--timeout-ms N]")
      process.exit(0)
    }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (args.taskFile) {
  args.task = readFileSync(resolve(args.taskFile), "utf8")
}
if (!args.task.trim()) {
  console.error("missing --task or --task-file")
  process.exit(2)
}

const exe = process.env.DSH_EXE || "C:\\Users\\pigman\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe"
const cli =
  process.env.DSH_CLI ||
  "C:\\Users\\pigman\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js"
if (!existsSync(exe)) {
  console.error("DSH desktop runtime not found:", exe)
  process.exit(2)
}
if (!existsSync(args.cwd)) mkdirSync(args.cwd, { recursive: true })

const stamp = new Date().toISOString().replace(/[:.]/g, "-")
const outDir = args.out || join(process.cwd(), ".dsh-acp-runs", stamp)
mkdirSync(outDir, { recursive: true })
const rawPath = join(outDir, "events.jsonl")
const summaryPath = join(outDir, "summary.json")
const transcriptPath = join(outDir, "transcript.md")

const child = spawn(exe, ["--expose-internals", cli, "--profile", "acp"], {
  cwd: args.cwd,
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
})

const pending = new Map()
let nextId = 1
const send = (method, params) => {
  const id = nextId++
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id)
        reject(new Error(`ACP request timeout: ${method}`))
      }
    }, args.timeoutMs)
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolvePromise(v) },
      reject: (e) => { clearTimeout(timer); reject(e) },
    })
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
  })
}
const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n")

let sessionId = ""
let stopReason = null
let thought = ""
let text = ""
const toolCalls = new Map()
const updates = []
const stderrLines = []
const permissionEvents = []

function record(ev) {
  appendFileSync(rawPath, JSON.stringify(ev) + "\n")
}
function handleUpdate(update) {
  updates.push(update)
  record({ ts: new Date().toISOString(), kind: "session_update", update })
  if (update.sessionUpdate === "agent_thought_chunk") {
    const piece = update.content?.text ?? ""
    if (piece) thought += piece
  } else if (update.sessionUpdate === "agent_message_chunk") {
    const piece = update.content?.text ?? ""
    if (piece) text += piece
  } else if (update.sessionUpdate === "tool_call") {
    toolCalls.set(update.toolCallId, { ...update })
  } else if (update.sessionUpdate === "tool_call_update") {
    const prev = toolCalls.get(update.toolCallId) || {}
    toolCalls.set(update.toolCallId, { ...prev, ...update })
  }
}

const rl = readline.createInterface({ input: child.stdout })
rl.on("line", (line) => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    record({ ts: new Date().toISOString(), kind: "stdout_raw", line })
    return
  }
  if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
    const p = pending.get(msg.id)
    if (p) {
      pending.delete(msg.id)
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)))
      else p.resolve(msg.result)
    }
    return
  }
  if (msg.method === "session/update") {
    handleUpdate(msg.params?.update ?? {})
    return
  }
  if (msg.method && msg.id !== undefined) {
    // Server-initiated request.
    const p = msg.params ?? {}
    record({ ts: new Date().toISOString(), kind: "server_request", method: msg.method, params: p })
    if (msg.method === "session/request_permission") {
      const opts = Array.isArray(p.options) ? p.options : []
      const pick = opts.find((o) => /allow_always/i.test(o.kind || "")) || opts.find((o) => /allow/i.test(o.kind || "")) || opts[0]
      permissionEvents.push({ toolCallId: p.toolCall?.toolCallId, title: p.toolCall?.title, options: opts, picked: pick })
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { outcome: { outcome: "selected", optionId: pick?.optionId ?? "allow_once" } },
        }) + "\n",
      )
    } else {
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unsupported: ${msg.method}` } }) + "\n",
      )
    }
    return
  }
  record({ ts: new Date().toISOString(), kind: "event", msg })
})
child.stderr.on("data", (d) => {
  const s = d.toString()
  stderrLines.push(s)
  if (stderrLines.length > 200) stderrLines.shift()
  if (!/model listing/.test(s)) {
    // keep raw stderr in events for diagnosis
    record({ ts: new Date().toISOString(), kind: "stderr", text: s.slice(0, 2000) })
  }
})

let exited = false
child.on("exit", (code) => {
  exited = true
  for (const [, p] of pending) p.reject(new Error(`dsh-acp exited ${code}`))
  pending.clear()
})

async function main() {
  const timeout = args.timeoutMs
  const killer = setTimeout(async () => {
    try {
      if (sessionId) notify("session/cancel", { sessionId })
    } catch {}
  }, timeout)

  try {
    const init = await send("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "magpie-marvis-investigator", version: "0.1.0" },
    })
    record({ ts: new Date().toISOString(), kind: "initialize_result", result: init })
    const sess = await send("session/new", { cwd: args.cwd, mcpServers: [] })
    sessionId = sess.sessionId
    record({ ts: new Date().toISOString(), kind: "session_new", sessionId, configOptions: sess.configOptions })

    const modelOpt = (sess.configOptions || []).find((o) => o.id === "model")
    if (!modelOpt) throw new Error("no model config option in session/new")
    let target = null
    const needles = [args.model]
    if (!args.model.startsWith("marvis/")) needles.push(`marvis/${args.model}`)
    for (const x of modelOpt.options || []) {
      const opts = x.options || [x]
      for (const y of opts) {
        const val = String(y.value ?? "")
        let parsed = val
        try { parsed = JSON.parse(val) } catch {}
        const modelId = Array.isArray(parsed) ? parsed[1] : val
        if (needles.includes(String(modelId))) target = val
      }
    }
    if (!target) throw new Error(`model not found in ACP configOptions: ${args.model}`)
    const setModel = await send("session/set_config_option", {
      sessionId,
      configId: "model",
      value: target,
    })
    record({ ts: new Date().toISOString(), kind: "set_model", value: target, result: setModel })
    if (args.effort) {
      const effOpt = (setModel.configOptions || sess.configOptions || []).find((o) => o.id === "reasoning_effort")
      if (effOpt) {
        const val = effOpt.options?.some((o) => o.value === args.effort) ? args.effort : args.effort
        try {
          const r = await send("session/set_config_option", { sessionId, configId: "reasoning_effort", value: val })
          record({ ts: new Date().toISOString(), kind: "set_effort", value: val, result: r })
        } catch (e) {
          record({ ts: new Date().toISOString(), kind: "set_effort_error", value: val, error: e.message })
        }
      }
    }

    const promptRes = await send("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: args.task }],
    })
    stopReason = promptRes?.stopReason ?? null
    await new Promise((r) => setTimeout(r, 500))
    try { await send("session/close", { sessionId }) } catch {}
  } catch (err) {
    record({ ts: new Date().toISOString(), kind: "error", message: String(err?.stack ?? err) })
    stopReason = "error"
    stderrLines.push(String(err?.stack ?? err))
  } finally {
    clearTimeout(killer)
    const summary = {
      ts: new Date().toISOString(),
      task: args.task,
      cwd: args.cwd,
      requestedModel: args.model,
      sessionId,
      stopReason,
      updates: updates.length,
      thoughtChars: thought.length,
      textChars: text.length,
      toolCalls: [...toolCalls.values()].map((t) => ({
        id: t.toolCallId,
        title: t.title,
        kind: t.kind,
        status: t.status,
        rawInput: t.rawInput,
        rawOutput: t.rawOutput,
      })),
      permissionEvents,
      thought,
      text,
      stderrTail: stderrLines.slice(-20),
    }
    writeFileSync(summaryPath, JSON.stringify(summary, null, 2))
    const md = [
      `# DSH ACP session ${sessionId}`,
      "",
      `- Task: ${args.task}`,
      `- Model: ${args.model}`,
      `- Stop: ${stopReason}`,
      `- Updates: ${updates.length}, thought=${thought.length} chars, text=${text.length} chars, tools=${toolCalls.size}`,
      "",
      "## Thinking",
      "",
      "```text",
      thought,
      "```",
      "",
      "## Assistant text",
      "",
      "```text",
      text,
      "```",
      "",
      "## Tool calls",
      "",
      ...([...toolCalls.values()].map((t) => `- ${t.status ?? "?"} ${t.kind ?? ""} ${t.title ?? ""} ${JSON.stringify(t.rawInput ?? null).slice(0, 500)}`)),
    ].join("\n")
    writeFileSync(transcriptPath, md)
    console.log(JSON.stringify({ outDir, sessionId, stopReason, thoughtChars: thought.length, textChars: text.length, tools: toolCalls.size, permissionEvents: permissionEvents.length }))
    try { if (!exited) child.kill() } catch {}
    process.exit(0)
  }
}

main()
