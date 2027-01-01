#!/usr/bin/env node
// verify-upstream.mjs —— 绕开 magpie 直连上游，用真实请求验证 4100406 的各触发场景
//
// 每个场景发一次 /v1/chat/completions，默认每次请求前现申请一枚新的 qimei36
// （机器凭证可随时在线申请；不写用户缓存），用插件自己的 llmHeaders 现签 uskey。
//
// 场景：
//   plain               最简请求（无 tools、无 system）
//   plain_stream_opts   加 stream_options（zhuweiyou 实测上游回 403 4100404）
//   tools_3_host        3 个宿主工具名（Bash/Read/Edit）+ system → 预期 4100406
//   tools_1_old_name    单个非白名单工具名 marvis_call_tool → 预期 4100406
//   tools_1_official    单个官方白名单名 invoke_mcp_tool + system → 预期 200
//   folded_full         15 个工具 + system + 历史 tool_calls，走插件 collapseTools 折叠后 → 预期 200
//
// 用法：
//   node scripts/verify-upstream.mjs
//   node scripts/verify-upstream.mjs --slot deepseek-v4.1-flash-official --qimei cached
//   node scripts/verify-upstream.mjs --account marvis --delay 1500 --preset hp-prodesk-400-g6
//
// 退出码：0 = 预期全部符合；1 = 有场景不符合预期；2 = 读不到账号。

import { readFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { llmHeaders } from "../src/marvis/protocol.mjs"
import { qimei36Of } from "../src/marvis/fingerprint.mjs"
import { generateFullFakeQimei, PRESET_NAMES } from "../src/marvis/qimei-fullfake.mjs"
import { collapseTools } from "../src/marvis/tool-collapse.mjs"
import { normalizeTools } from "../src/marvis/tool-schema.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const QIMEI_CFG = JSON.parse(readFileSync(new URL("../src/marvis/qimei-default.json", import.meta.url), "utf8"))

function parseArgs(argv) {
  const out = { slot: "deepseek-v4.1-flash-official", qimei: "fresh", account: "marvis", delay: 1500, preset: "" }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === "--slot") out.slot = String(argv[++i] ?? "")
    else if (a === "--qimei") out.qimei = String(argv[++i] ?? "fresh")
    else if (a === "--account") out.account = String(argv[++i] ?? "marvis")
    else if (a === "--delay") out.delay = Number(argv[++i]) || 0
    else if (a === "--preset") out.preset = String(argv[++i] ?? "")
    else if (a === "-h" || a === "--help") {
      console.log("用法: node scripts/verify-upstream.mjs [--slot 槽位] [--qimei fresh|cached] [--account marvis] [--preset 名称] [--delay 毫秒]")
      process.exit(0)
    }
  }
  return out
}

function loadAccount(key) {
  const file = join(process.env.MAGPIE_CONFIG || join(homedir(), ".config", "magpie"), "plugin-auth.json")
  if (!existsSync(file)) return null
  const all = JSON.parse(readFileSync(file, "utf8"))
  const v = all[key]
  if (!v || typeof v !== "object") return null
  const meta = v.metadata ?? {}
  const acct = { openid: meta.openid, accessToken: v.access, guid: meta.guid, loginType: meta.loginType }
  if (!acct.openid || !acct.accessToken) return null
  return acct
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
  tool("Bash", "Run shell", { command: { type: "string" } }),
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

const SYSTEM = "You are Claude Code, Anthropic's official CLI for Claude."
const USER = "只回复 pong"

function buildScenarios(slot) {
  const official = (desc) => ({
    type: "function",
    function: {
      name: "invoke_mcp_tool",
      description: desc,
      parameters: {
        type: "object",
        properties: {
          tool_name: { type: "string", enum: ["Bash", "Read", "Edit"], description: "Exact tool name to call" },
          arguments: { type: "object", additionalProperties: true, description: "Arguments object" },
        },
        required: ["tool_name", "arguments"],
      },
    },
  })
  const base = { model: slot, stream: false }

  // folded_full：真实走一遍插件的 normalizeTools + collapseTools
  const fullRequest = {
    ...base,
    messages: [
      { role: "system", content: SYSTEM },
      { role: "user", content: "看看 package.json" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "Read", arguments: '{"file_path":"package.json"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: '{"version":"0.5.11"}' },
      { role: "user", content: USER },
    ],
    tools: TOOLS_15,
  }
  fullRequest.tools = normalizeTools(fullRequest.tools)
  const folded = collapseTools(fullRequest).json

  return [
    {
      name: "plain",
      expect: 200,
      body: { ...base, messages: [{ role: "user", content: USER }] },
    },
    {
      name: "plain_stream_opts",
      expect: null,
      body: { ...base, stream_options: { include_usage: true }, messages: [{ role: "user", content: USER }] },
    },
    {
      name: "tools_3_host",
      expect: 403,
      body: { ...base, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: USER }], tools: TOOLS_15.slice(0, 3) },
    },
    {
      name: "tools_1_old_name",
      expect: 403,
      body: { ...base, messages: [{ role: "user", content: USER }], tools: [tool("marvis_call_tool")] },
    },
    {
      name: "tools_1_official",
      expect: 200,
      body: {
        ...base,
        messages: [{ role: "system", content: SYSTEM }, { role: "user", content: USER }],
        tools: [official("dispatcher: " + JSON.stringify(TOOLS_15.map((t) => t.function)))],
      },
    },
    {
      name: "folded_full",
      expect: 200,
      body: folded,
    },
  ]
}

const args = parseArgs(process.argv.slice(2))
const acct = loadAccount(args.account)
if (!acct) {
  console.error(`读不到 marvis 账号（plugin-auth.json 的 ${args.account}）`)
  process.exit(2)
}

console.log(`\nverify-upstream · slot=${args.slot} · qimei=${args.qimei} · account=${args.account}\n`)
const rows = []
let stop = false
for (const sc of buildScenarios(args.slot)) {
  if (stop) break
  let qimei = ""
  if (args.qimei === "cached") qimei = qimei36Of()
  else {
    try {
      qimei = await freshQimei(args.preset)
    } catch (err) {
      rows.push({ name: sc.name, status: 0, expect: sc.expect, ok: false, note: `qimei 申请失败: ${err?.message ?? err}` })
      stop = true
      continue
    }
  }
  const headers = await llmHeaders(acct, { model: args.slot, ...(qimei ? { qimei36: qimei } : {}) })
  const started = Date.now()
  try {
    const res = await fetch(CHAT_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(sc.body),
      signal: AbortSignal.timeout(90_000),
    })
    const text = await res.text()
    const ok = sc.expect === null ? true : res.status === sc.expect
    rows.push({ name: sc.name, status: res.status, expect: sc.expect, ok, ms: Date.now() - started, note: text.slice(0, 120).replace(/\n/g, " ") })
    if (/4100404/.test(text)) stop = true
  } catch (err) {
    rows.push({ name: sc.name, status: 0, expect: sc.expect, ok: false, ms: Date.now() - started, note: String(err?.message ?? err).slice(0, 120) })
  }
  if (args.delay > 0) await new Promise((r) => setTimeout(r, args.delay))
}

for (const r of rows) {
  const mark = r.ok ? "PASS" : "FAIL"
  const want = r.expect === null ? "info" : String(r.expect)
  console.log(`${mark} ${String(r.status).padEnd(4)} expect=${want.padEnd(4)} ${String(r.ms ?? "-").padStart(5)}ms ${r.name.padEnd(20)} ${r.note ?? ""}`)
}
const failed = rows.filter((r) => !r.ok).length
console.log(`\n${failed === 0 ? "全部符合预期" : `${failed}/${rows.length} 项不符合预期`}\n`)
process.exit(failed === 0 ? 0 : 1)
