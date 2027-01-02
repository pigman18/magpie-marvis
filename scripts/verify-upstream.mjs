#!/usr/bin/env node
// verify-upstream.mjs —— 走真实插件 loader 的上游复测（Hello 文本桥接，2027-01-02）
//
// 覆盖 pigman18/magpie-marvis#17 与 #16 的复测点：
//   · 0-tool 小请求（#17：0.6.0 曾 100% 403 4100406）
//   · 15-tool 请求（#17：15-tool 形状同样曾 403）
//   · 15-tool 流式请求
//   · 长上下文 + 15 tools（#17：上下文长度不是触发源）
//   · 长工具历史 + deepseek-v4-flash-official（#16：Observation 角色冲突导致 should_compress 空 JSON）
//
// 每个场景用当前插件登录态 + 一枚新的 qimei36，走真实 loader（system=Hello、tools 折成文本、
// 请求体不带 tools、响应侧还原 <tool_call>）。遇到 4100404/4100406 立即停止，避免放大风控。
//
// 用法：
//   node scripts/verify-upstream.mjs
//   node scripts/verify-upstream.mjs --account marvis --slot deepseek-v4.1-flash-official --delay 1500

import { readFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { generateFullFakeQimei, PRESET_NAMES } from "../src/marvis/qimei-fullfake.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const QIMEI_CFG = JSON.parse(readFileSync(new URL("../src/marvis/qimei-default.json", import.meta.url), "utf8"))

function parseArgs(argv) {
  const out = { slot: "deepseek-v4.1-flash-official", account: "marvis", delay: 1500, preset: "" }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === "--slot") out.slot = String(argv[++i] ?? "")
    else if (a === "--account") out.account = String(argv[++i] ?? "marvis")
    else if (a === "--delay") out.delay = Number(argv[++i]) || 0
    else if (a === "--preset") out.preset = String(argv[++i] ?? "")
    else if (a === "-h" || a === "--help") {
      console.log("用法: node scripts/verify-upstream.mjs [--slot 槽位] [--account marvis] [--delay 毫秒] [--preset 名称]")
      process.exit(0)
    }
  }
  return out
}

function loadAuth(key) {
  const file = join(process.env.MAGPIE_CONFIG || join(homedir(), ".config", "magpie"), "plugin-auth.json")
  if (!existsSync(file)) return null
  const all = JSON.parse(readFileSync(file, "utf8"))
  const v = all[key]
  if (!v || typeof v !== "object") return null
  const meta = v.metadata ?? {}
  if (!meta.openid || !v.access) return null
  return {
    access: v.access,
    uid: meta.openid,
    metadata: {
      openid: meta.openid,
      guid: meta.guid,
      loginType: meta.loginType,
      // NAS 账号（metadata.nas=true）需要 NAS 头；旧导入账号保持原样。
      ...(meta.nas === true ? { nas: true, platform: meta.platform } : {}),
    },
  }
}

async function freshQimei(preset) {
  const name = preset && PRESET_NAMES.includes(preset) ? preset : PRESET_NAMES[Math.floor(Math.random() * PRESET_NAMES.length)]
  const r = await generateFullFakeQimei(QIMEI_CFG, { preset: name })
  return String(r.qimei36).toLowerCase()
}

function tool(name, description = "tool", props = { x: { type: "string" } }) {
  return { type: "function", function: { name, description, parameters: { type: "object", properties: props } } }
}

const TOOLS_15 = [
  tool("Bash", "Run shell", { command: { type: "string" }, description: { type: "string" } }),
  tool("Read", "Read file", { file_path: { type: "string" } }),
  tool("Edit", "Edit file", { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } }),
  tool("Write", "Write file", { file_path: { type: "string" }, content: { type: "string" } }),
  tool("Glob", "Find files", { pattern: { type: "string" } }),
  tool("Grep", "Search", { pattern: { type: "string" } }),
  tool("WebFetch", "Fetch URL", { url: { type: "string" } }),
  tool("WebSearch", "Search web", { query: { type: "string" } }),
  tool("Agent", "Sub agent", { prompt: { type: "string" } }),
  tool("TodoWrite", "Todos", { todos: { type: "array" } }),
  tool("NotebookEdit", "Edit notebook", { notebook_path: { type: "string" } }),
  tool("BashOutput", "Bash output", { bash_id: { type: "string" } }),
  tool("KillShell", "Kill shell", { shell_id: { type: "string" } }),
  tool("TaskOutput", "Task output", { task_id: { type: "string" } }),
  tool("mcp__github__get_issue", "Issue", { owner: { type: "string" }, repo: { type: "string" }, number: { type: "number" } }),
]

const SYSTEM = "You are Claude Code, Anthropic's CLI for Claude."
const USER = "只回复 pong"

function buildScenarios(slot) {
  const longContext = Array.from({ length: 500 }, (_, i) =>
    `context line ${i + 1}: INFO request id=${1000 + i} status=200 path=/api/v1/items/${i % 7} note=padding text for long context verification`,
  ).join("\n")
  const longToolLog = Array.from({ length: 300 }, (_, i) =>
    `build log ${i + 1}: module chunk-${i % 13} compiled ok elapsed=${10 + (i % 7)}ms`,
  ).join("\n") + "\nIMPORTANT: error code E42 in payment_id=PAY-9981"

  const fullHistory = [
    { role: "system", content: SYSTEM },
    { role: "user", content: "看看 package.json" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "Read", arguments: '{"file_path":"package.json"}' } }],
    },
    { role: "tool", tool_call_id: "call_1", content: '{"version":"0.6.0","name":"@pigman18/magpie-marvis"}' },
    { role: "user", content: "继续，只回复 pong" },
  ]

  return [
    {
      name: "zero_tool_nonstream",
      expect: 200,
      body: {
        model: slot,
        stream: false,
        max_tokens: 512,
        messages: [
          { role: "system", content: SYSTEM },
          { role: "user", content: USER },
        ],
      },
    },
    {
      name: "tools_15_nonstream",
      expect: 200,
      body: { model: slot, stream: false, max_tokens: 512, tools: TOOLS_15, messages: fullHistory },
    },
    {
      name: "tools_15_stream",
      expect: 200,
      stream: true,
      body: { model: slot, stream: true, max_tokens: 512, tools: TOOLS_15, messages: fullHistory },
    },
    {
      name: "long_context_15_tools",
      expect: 200,
      body: {
        model: slot,
        stream: false,
        max_tokens: 512,
        tools: TOOLS_15,
        messages: [
          { role: "system", content: SYSTEM },
          { role: "user", content: `以下是上下文，最后只回复 pong：\n${longContext}` },
        ],
      },
    },
    {
      name: "issue16_flash_long_tool_history",
      model: "deepseek-v4-flash-official",
      expect: 200,
      body: {
        model: "deepseek-v4-flash-official",
        stream: false,
        max_tokens: 512,
        tools: TOOLS_15,
        messages: [
          { role: "system", content: "You are a coding agent." },
          { role: "user", content: "排查构建失败并只回复 pong" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "Read", arguments: '{"file_path":"build.log"}' } }],
          },
          { role: "tool", tool_call_id: "call_1", content: longToolLog },
          { role: "user", content: "继续排查，最后只回复 pong" },
        ],
      },
    },
  ]
}

const args = parseArgs(process.argv.slice(2))
const auth = loadAuth(args.account)
if (!auth) {
  console.error(`读不到 marvis 账号（plugin-auth.json 的 ${args.account}）`)
  process.exit(2)
}

process.env.MARVIS_COOLDOWN_DISABLE = "1"
process.env.MARVIS_LOG_SERVED = "0"
delete process.env.MARVIS_MODEL_ROUTE

const { loaderHook } = await import("../src/hooks/loader.mjs")
const describe = await loaderHook({ magpie: { option: () => undefined } })(async () => auth)

const calls = []
const realFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const rec = { url, body: typeof init?.body === "string" ? init.body : null }
  const res = await realFetch(input, init)
  rec.status = res.status
  calls.push(rec)
  return res
}

console.log(`\nverify-upstream (Hello text bridge) · slot=${args.slot} · account=${args.account}\n`)
const rows = []
let stop = false
for (const sc of buildScenarios(args.slot)) {
  if (stop) break
  let qimei = ""
  try {
    qimei = await freshQimei(args.preset)
    process.env.MARVIS_QIMEI36 = qimei
  } catch (err) {
    rows.push({ name: sc.name, status: 0, expect: sc.expect, ok: false, note: `qimei 申请失败: ${err?.message ?? err}` })
    stop = true
    continue
  }
  calls.length = 0
  const started = Date.now()
  try {
    const res = await describe.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sc.body),
    })
    const text = await res.text()
    const ms = Date.now() - started
    const sent = calls[0]?.body ? JSON.parse(calls[0].body) : null
    const shape = sent
      ? `sys=${JSON.stringify(sent.messages?.[0]?.content ?? "")} tools=${"tools" in sent ? "LEAK" : "removed"} msgs=${sent.messages?.length ?? 0}`
      : "no-upstream-body"
    let summary = text.slice(0, 160).replace(/\s+/g, " ")
    if (sc.stream) {
      const events = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter((p) => p && p !== "[DONE]")
      let content = ""
      let toolCalls = 0
      let finish = ""
      for (const p of events) {
        try {
          const o = JSON.parse(p)
          const d = o.choices?.[0]?.delta || {}
          if (typeof d.content === "string") content += d.content
          if (d.tool_calls) toolCalls += d.tool_calls.length
          if (o.choices?.[0]?.finish_reason) finish = o.choices[0].finish_reason
        } catch {}
      }
      summary = `sseEvents=${events.length} contentLen=${content.length} toolCalls=${toolCalls} finish=${finish} content=${JSON.stringify(content.slice(0, 80))}`
    } else {
      try {
        const j = JSON.parse(text)
        const m = j.choices?.[0]?.message
        if (m) {
          summary = `finish=${j.choices?.[0]?.finish_reason} content=${JSON.stringify(String(m.content ?? "").slice(0, 100))} toolCalls=${(m.tool_calls ?? []).map((t) => t.function?.name).join(",") || "-"}`
          if (sc.name === "issue16_flash_long_tool_history") {
            summary += ` hasShouldCompress=${String(m.content ?? "").includes("should_compress")}`
          }
        }
      } catch {}
    }
    const ok = sc.expect === null ? true : res.status === sc.expect
    rows.push({ name: sc.name, status: res.status, expect: sc.expect, ok, ms, shape, note: summary })
    if (/4100404|4100406/.test(text) || res.status === 403) stop = true
  } catch (err) {
    rows.push({ name: sc.name, status: 0, expect: sc.expect, ok: false, ms: Date.now() - started, note: String(err?.message ?? err).slice(0, 160) })
  }
  if (args.delay > 0) await new Promise((r) => setTimeout(r, args.delay))
}

globalThis.fetch = realFetch
for (const r of rows) {
  const mark = r.ok ? "PASS" : "FAIL"
  const want = r.expect === null ? "info" : String(r.expect)
  console.log(`${mark} ${String(r.status).padEnd(4)} expect=${want.padEnd(4)} ${String(r.ms ?? "-").padStart(6)}ms ${r.name}`)
  if (r.shape) console.log(`     sent: ${r.shape}`)
  console.log(`     note: ${r.note ?? ""}`)
}
const failed = rows.filter((r) => !r.ok).length
console.log(`\n${failed === 0 ? "全部符合预期" : `${failed}/${rows.length} 项不符合预期`}\n`)
process.exit(failed === 0 ? 0 : 1)
