#!/usr/bin/env node
// 自查：你的 marvis 账号「实际被路由到哪个模型」
//
// 0.4.0 起优先读响应头：
//   Marvis-Actual-Model / Marvis-Routed-Model / Marvis-Routed / Marvis-Model-Level / Marvis-Experiment-Id
// 响应头没有 Actual-Model 时才回落到读流式首帧的 `model` 字段。
// main-auto 是动态路由（declared=null），只看实测；显式槽位期望 served === 槽位名。
//
// 这个脚本完全绕开 magpie：直接用插件自己的 `llmHeaders()` 打上游，
// 所以供应商关掉、magpie 没开都能跑；也不动任何配置，只读本机的账号文件。
//
// 用法：
//   node scripts/probe-served-model.mjs                       # 全部账号 × 两个槽位
//   node scripts/probe-served-model.mjs --slots main-auto     # 只测某个槽位
//   node scripts/probe-served-model.mjs --json                # 机器可读
//
// 退出码：0 = 全部一致；2 = 有账号被路由到别的模型；1 = 没有可用账号 / 读不到配置

import { readFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { llmHeaders } from "../src/marvis/protocol.mjs"
import { parseServedMeta } from "../src/marvis/served.mjs"
import { BASE_V1, SERVED_BY_SLOT, expectedServedModel } from "../src/context.mjs"

const DEFAULT_SLOTS = ["main-auto", "deepseek-v4.1-flash-external"]
const TIMEOUT_MS = 60_000

function parseArgs(argv) {
  const out = { slots: DEFAULT_SLOTS, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === "--json") out.json = true
    else if (a === "--slots") out.slots = String(argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean)
    else if (a.startsWith("--slots=")) out.slots = a.slice(8).split(",").map((s) => s.trim()).filter(Boolean)
    else if (a === "-h" || a === "--help") {
      console.log("用法: node scripts/probe-served-model.mjs [--slots main-auto,deepseek-v4.1-flash-external] [--json]")
      process.exit(0)
    }
  }
  if (out.slots.length === 0) out.slots = DEFAULT_SLOTS
  return out
}

/** magpie 的配置目录：优先 MAGPIE_CONFIG，其次 ~/.config/magpie */
function configDir() {
  return process.env.MAGPIE_CONFIG || join(homedir(), ".config", "magpie")
}

/** 读出本机所有 marvis 账号（只读，不写回） */
function accounts() {
  const file = join(configDir(), "plugin-auth.json")
  if (!existsSync(file)) return { file, list: [] }
  let json = null
  try {
    json = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return { file, list: [] }
  }
  const list = []
  for (const [key, v] of Object.entries(json ?? {})) {
    if (!key.startsWith("marvis#") || !v || typeof v !== "object") continue
    const meta = v.metadata ?? {}
    list.push({
      key,
      accountId: v.accountId || meta.nickname || key,
      acct: {
        openid: meta.openid,
        accessToken: v.access,
        guid: meta.guid,
        loginType: meta.loginType,
      },
    })
  }
  return { file, list }
}

/**
 * 打一次上游：优先读响应头 `Marvis-Actual-Model`；响应头没有时才读**流式首帧**的 `model`。
 *
 * ⚠ 读流时只读到出现 `"model":` 为止就取消，不把整条流读完 —— 与插件 loader 里
 *   「不要在 fetch 里读流」是同一条约束的两个方向：这里读的是我们自己的一次性探针，
 *   不是要给宿主转发的响应。
 */
async function servedModel(acct, slot) {
  const res = await fetch(`${BASE_V1}/chat/completions`, {
    method: "POST",
    headers: await llmHeaders(acct, { model: slot }),
    body: JSON.stringify({
      model: slot,
      stream: true,
      max_tokens: 8,
      messages: [{ role: "user", content: "hi" }],
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const meta = parseServedMeta(res.headers)
  const metaInfo = {
    modelLevel: meta.modelLevel || null,
    routedModel: meta.routedModel || null,
    routed: meta.routed || null,
    experimentId: meta.experimentId || null,
  }
  if (!res.ok) {
    return { status: res.status, served: null, meta: metaInfo, error: (await res.text()).slice(0, 160) }
  }
  if (meta.actualModel) {
    try {
      await res.body?.cancel?.()
    } catch {
      /* ignore */
    }
    return { status: res.status, served: meta.actualModel, meta: metaInfo, error: null }
  }
  const reader = res.body?.getReader()
  const decoder = new TextDecoder()
  let text = ""
  try {
    while (reader) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
      if (/"model"\s*:/.test(text)) break
    }
  } finally {
    await reader?.cancel().catch(() => {})
  }
  const served = (/"model"\s*:\s*"([^"]+)"/.exec(text) ?? [])[1] ?? meta.routedModel ?? null
  return { status: res.status, served, meta: metaInfo, error: null }
}

const args = parseArgs(process.argv.slice(2))
const { file, list } = accounts()

if (list.length === 0) {
  console.error(`没有找到 marvis 账号：${file}`)
  console.error("先在 magpie 里登录一个账号，或用 MAGPIE_CONFIG 指向配置目录。")
  process.exit(1)
}

const rows = []
for (const { accountId, acct } of list) {
  for (const slot of args.slots) {
    // main-auto 是动态路由（declared=null）；没在表里的槽位同样没有固定预期，只看实测。
    const declared = slot in SERVED_BY_SLOT ? expectedServedModel(slot) : null
    let r
    try {
      r = await servedModel(acct, slot)
    } catch (err) {
      r = { status: 0, served: null, meta: {}, error: String(err?.message ?? err) }
    }
    rows.push({
      account: accountId,
      slot,
      declared,
      served: r.served,
      meta: r.meta,
      status: r.status,
      ok: declared === null ? Boolean(r.served) : Boolean(r.served) && r.served === declared,
      error: r.error,
    })
  }
}

const mismatch = rows.filter((r) => !r.ok)

if (args.json) {
  console.log(JSON.stringify({ accounts: list.length, rows }, null, 2))
} else {
  console.log(`\n探针 · marvis 账号实际服务模型（绕开 magpie 直连上游）\n`)
  for (const r of rows) {
    const mark = r.declared === null ? "ℹ️ " : r.ok ? "✅" : r.served ? "⚠️ " : "❌"
    const got = r.served ?? `(HTTP ${r.status || "-"}${r.error ? " " + r.error : ""})`
    const want = r.declared === null ? "（未声明/动态，只看实测）" : r.declared
    console.log(`${mark} ${r.account.padEnd(18)} ${r.slot.padEnd(26)} 声明 ${want.padEnd(38)} 实服务 ${got}`)
    const metaParts = []
    if (r.meta?.routedModel) metaParts.push(`routedModel=${r.meta.routedModel}`)
    if (r.meta?.routed) metaParts.push(`routed=${r.meta.routed}`)
    if (r.meta?.modelLevel) metaParts.push(`level=${r.meta.modelLevel}`)
    if (r.meta?.experimentId) metaParts.push(`experiment=${r.meta.experimentId}`)
    if (metaParts.length) console.log(`     ↳ 响应头：${metaParts.join(" ")}`)
    if (r.declared !== null && !r.ok && r.served) {
      console.log(`     ↳ 这个号被路由到了别的模型：${r.served}（不是声明里的 ${r.declared}）`)
      console.log(`       要显式指定可用槽位，可改用 deepseek-v4.1-flash-external`)
    }
  }
  console.log()
  if (mismatch.length > 0) {
    console.log(`⚠️  ${mismatch.length}/${rows.length} 条与声明不一致 —— 以响应头 Marvis-Actual-Model 或响应体 model 实测为准。`)
  } else {
    console.log(`全部与声明一致（${rows.length} 条）。`)
  }
  console.log()
}

process.exit(mismatch.length > 0 ? 2 : 0)
