#!/usr/bin/env node
// 探测 Marvis 上游槽位（模型 id）是否存在 —— 通过本机 magpie 网关转发
//
// ⚠ 只在 WSL2 里运行（网关监听在 WSL2 的 127.0.0.1:3426；宿主机经 wslrelay 也能访问到，
//   所以这是纪律约束，不是网络隔离——不要在宿主机执行）：
//   wsl.exe -d Ubuntu-24.04-GUI -- bash -c \
//     'export PATH=/usr/local/bin:/usr/bin:/bin; node /mnt/c/code/pigman18/magpie-marvis/scripts/probe-model-slots.mjs'
//
// 原理：magpie 网关对未写进 provider 模型表的 `marvis/<槽位>` 也会原样交给插件，
//   插件对未知 id 原样转发上游（denylist 当前为空，不再本地拦截任何模型；
//   kimi-k2.5 不在模型表、也未做指纹采集，放开后单独实测 500/5104002）。
//   · HTTP 200            → 槽位存在（上游接受并开始生成）
//   · 4130001 / 4100402   → 槽位不存在（上游「无效模型id」）
//   · 4100404 / 403 风控  → 立即停止（不要继续打，避免触发账号风控）
//   · 401 登录失效        → 立即停止
//
// 用法：
//   node scripts/probe-model-slots.mjs                     # 默认：命名规律 + 历史槽位
//   node scripts/probe-model-slots.mjs --group pattern     # 只测按命名规律生成的候选
//   node scripts/probe-model-slots.mjs --group known       # 只测历史/已知槽位
//   node scripts/probe-model-slots.mjs --slots a,b,c       # 自定义候选
//   node scripts/probe-model-slots.mjs --json out.json     # 结果另存 JSON
//   --delay <ms>（默认 1200） --timeout <ms>（默认 45000） --gateway <url>

// ── 候选一：按当前模型 id 命名规律组合 ──────────────────────────────
// 现有槽位命名：deepseek-v4.1-flash-{official,external,router} /
//   deepseek-v4-flash-{official,volcengine} / deepseek-v4-pro-external 等。
// 版本 × 档位 × 槽位后缀 全组合。
const PATTERN_FAMILIES = [
  "deepseek-v4-flash",
  "deepseek-v4-pro",
  "deepseek-v4.1-flash",
  "deepseek-v4.1-pro",
]
const PATTERN_SUFFIXES = ["official", "external", "router", "volcengine"]

// ── 候选二：仓库里出现过的历史 / 已知槽位（不含 kimi-k2.5：不在模型表、未做指纹采集）──
const KNOWN_SLOTS = [
  // 当前模型表（context.mjs TABLE）里的 14 个对话槽位（marvis-image 走生图接口，不在探测范围）
  "deepseek-v4.1-flash-official",
  "deepseek-v4.1-flash-external",
  "deepseek-v4.1-flash-router",
  "deepseek-v4-flash-official",
  "deepseek-v4-flash-volcengine",
  "main-auto",
  "hy4",
  "hy4-flash",
  "deepseek-v3.2",
  "deepseek-v4-pro-official",
  "deepseek-v4-pro-external",
  "grounder-model",
  "hunyuan-turbos-vision",
  "venus-vision-llm",
  // 仍未收录的历史候选（旧 single / 2api / 历史记录里出现过的槽位名）
  "hy3-preview-agent-real",
  "hy3-preview-agent",
  "hy3",
  "hunyuan-2.0-instruct-20251111",
  "qwen-finetune-Dpo-1020",
  "file-auto",
  "computer-auto",
  "browser-auto",
  "app-auto",
  "deepseek-v4.1-flash-h20",
  "hy4-preview",
  "ark_deepseek-v4-flash-ga-260731",
  "qwen-finetune-Dpo-router-1112",
  "memory-episode-rewrite",
  "qwen-memory-compression-int8",
  "observation-compress-model",
  "record-model",
  "deepseek-v4-pro-202606",
  "deepseek-v4-flash-ga-260731",
  "deepseek-v4-flash-202605",
  "deepseek-v4-flash-0731",
  "deepseek-v4.1-flash-1017",
  "deepseek-v4.1-flash-1214",
  "deepseek-v4.1-flash-261017",
  "deepseek-v4-1-flash-1017",
  "deepseek-v4-1-flash-1214",
  "deepseek-v4-1-flash-261017",
  "deepseek-v4-1-flash",
  "deepseek-v4-flash",
  "h20",
  // 免费号回 4130001 的历史槽位（验证探测脚本能区分存在/不存在）
  "claude-sonnet-4-6",
  "claude-opus-4-6",
  "claude-opus-4-6-thinking",
  "gpt-5.4",
  "gpt-5.4-2026-03-05",
  "glm-5v-turbo-thinking",
  "memory-compress",
]

function parseArgs(argv) {
  const out = {
    gateway: process.env.MAGPIE_GATEWAY_URL || "http://127.0.0.1:3426",
    provider: process.env.MARVIS_PROVIDER || "marvis",
    group: "all",
    slots: null,
    delayMs: 1200,
    timeoutMs: 45000,
    maxTokens: 4,
    json: "",
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === "--gateway") out.gateway = argv[++i] ?? out.gateway
    else if (a === "--provider") out.provider = argv[++i] ?? out.provider
    else if (a === "--group") out.group = argv[++i] ?? out.group
    else if (a === "--slots") out.slots = String(argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean)
    else if (a === "--delay") {
      const n = Number(argv[++i])
      if (Number.isFinite(n) && n >= 0) out.delayMs = n
    }
    else if (a === "--timeout") out.timeoutMs = Number(argv[++i]) || out.timeoutMs
    else if (a === "--max-tokens") out.maxTokens = Number(argv[++i]) || out.maxTokens
    else if (a === "--json") out.json = argv[++i] ?? ""
    else if (a === "-h" || a === "--help") {
      console.log("用法: node scripts/probe-model-slots.mjs [--group all|pattern|known] [--slots a,b,c] [--json out.json] [--delay ms] [--timeout ms] [--gateway url]")
      process.exit(0)
    }
  }
  return out
}

function buildCandidates(group) {
  const pattern = []
  for (const fam of PATTERN_FAMILIES) for (const suf of PATTERN_SUFFIXES) pattern.push(`${fam}-${suf}`)
  let list
  if (group === "pattern") list = pattern
  else if (group === "known") list = KNOWN_SLOTS
  else list = [...pattern, ...KNOWN_SLOTS]
  return [...new Set(list)]
}

function classify(status, text, json) {
  const errMsg =
    (json && typeof json === "object" && (json.error?.message ?? (typeof json.error === "string" ? json.error : ""))) ||
    ""
  const raw = `${errMsg} ${text}`.slice(0, 600)
  if (status >= 200 && status < 300) {
    // 200 但 body 里带 error：上游软错误，不能算存在
    if (json && typeof json === "object" && json.error) {
      return { outcome: "other", detail: errMsg || JSON.stringify(json.error).slice(0, 200) }
    }
    return { outcome: "exists", detail: errMsg }
  }
  if (status === 403 || /4100404|风控|risk[_ ]?blocked/i.test(raw)) return { outcome: "blocked", detail: errMsg || raw }
  if (status === 401 || /sign.?in|登录失效|unauthorized/i.test(raw)) return { outcome: "auth", detail: errMsg || raw }
  if (
    /4130001|4100402|无效模型|模型不存在|not found|no such model|model[_ ]?unavailable|model.*not (found|exist|allowed|available)|不支持.*模型/i.test(
      raw,
    )
  )
    return { outcome: "missing", detail: errMsg || raw }
  return { outcome: "other", detail: errMsg || raw }
}

async function probe(slot, opts) {
  const url = `${opts.gateway.replace(/\/+$/, "")}/v1/chat/completions`
  const started = Date.now()
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs)
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        model: `${opts.provider}/${slot}`,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: opts.maxTokens,
        stream: false,
      }),
      signal: ctl.signal,
    })
    const text = await res.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {}
    const { outcome, detail } = classify(res.status, text, json)
    const choice = json?.choices?.[0]
    return {
      slot,
      outcome,
      http: res.status,
      ms: Date.now() - started,
      servedModel: json?.model ?? "",
      finish: choice?.finish_reason ?? "",
      detail: String(detail || "").replace(/\s+/g, " ").slice(0, 300),
    }
  } catch (e) {
    const aborted = e?.name === "AbortError"
    return {
      slot,
      outcome: aborted ? "timeout" : "error",
      http: 0,
      ms: Date.now() - started,
      servedModel: "",
      finish: "",
      detail: String(e?.message || e).slice(0, 300),
    }
  } finally {
    clearTimeout(timer)
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const candidates = opts.slots && opts.slots.length ? [...new Set(opts.slots)] : buildCandidates(opts.group)
  console.log(`网关 ${opts.gateway} · provider ${opts.provider} · 候选 ${candidates.length} 个 · 间隔 ${opts.delayMs}ms · 超时 ${opts.timeoutMs}ms`)
  const results = []
  let stopped = null
  for (let i = 0; i < candidates.length; i += 1) {
    const slot = candidates[i]
    const r = await probe(slot, opts)
    results.push(r)
    const tag = { exists: "存在", missing: "不存在", blocked: "风控", auth: "登录失效", timeout: "超时", error: "错误", other: "其他" }[r.outcome] || r.outcome
    console.log(`[${i + 1}/${candidates.length}] ${slot} → HTTP ${r.http} ${tag} (${r.ms}ms)${r.servedModel ? ` model=${r.servedModel}` : ""}${r.detail ? ` · ${r.detail}` : ""}`)
    if (r.outcome === "blocked" || r.outcome === "auth") {
      stopped = r.outcome
      console.log(`!! 遇到 ${tag}，立即停止后续探测`)
      break
    }
    if (i < candidates.length - 1) await new Promise((res) => setTimeout(res, opts.delayMs))
  }
  const by = (o) => results.filter((r) => r.outcome === o).map((r) => r.slot)
  console.log("\n===== 汇总 =====")
  console.log(`存在 (${by("exists").length}): ${by("exists").join(", ") || "-"}`)
  console.log(`不存在 (${by("missing").length}): ${by("missing").join(", ") || "-"}`)
  for (const o of ["timeout", "other", "error", "blocked", "auth"]) {
    if (by(o).length) console.log(`${o} (${by(o).length}): ${by(o).join(", ")}`)
  }
  if (stopped) console.log(`未测（因 ${stopped} 中止）: ${candidates.slice(results.length).join(", ")}`)
  if (opts.json) {
    const { writeFileSync } = await import("node:fs")
    writeFileSync(
      opts.json,
      JSON.stringify({ generatedAt: new Date().toISOString(), gateway: opts.gateway, provider: opts.provider, results, stopped, remaining: candidates.slice(results.length) }, null, 2),
      "utf8",
    )
    console.log(`JSON 已写入 ${opts.json}`)
  }
  process.exit(stopped === "blocked" ? 3 : stopped === "auth" ? 2 : 0)
}

main()
