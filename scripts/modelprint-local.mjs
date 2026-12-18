#!/usr/bin/env node
/*
 * modelprint-local.mjs — 用 unclecode/modelprint 的探针集对任意 OpenAI 兼容端点做指纹探测。
 *
 * 原仓库 (https://github.com/unclecode/modelprint) 的 Node 脚本把端点写死为
 * OpenRouter。本脚本复用它的 probes/ 与探针契约，只把 harness 换成通用
 * OpenAI-compatible /chat/completions。
 *
 * 用法:
 *   node scripts/modelprint-local.mjs --repo <modelprint-main> --base http://127.0.0.1:3425/v1 \
 *        --key sk-... --filter deepseek-flash
 *
 * 常用参数:
 *   --base <url>        端点 base（默认 http://127.0.0.1:3425/v1）
 *   --key <key>         API key（默认 $MODELPRINT_KEY / $OPENAI_API_KEY）
 *   --repo <path>       modelprint-main 目录（默认 C:/code/pigman18/_modelprint_repo/modelprint-main）
 *   --out <dir>         结果目录（默认 C:/code/pigman18/_modelprint_results）
 *   --filter a,b        从 /models 里筛选 id 同时包含所有子串的模型（不区分大小写）
 *   --models a,b        直接指定模型 id（与 --filter 二选一）
 *   --probes a,b        只跑指定探针
 *   --skip a,b          跳过指定探针
 *   --with-cap          启用 cap-contextceiling（默认跳过：单模型最贵、最长）
 *   --lanes N           模型并发数（默认 4）
 *   --delay MS          每个上游 HTTP 请求前的休眠毫秒数（默认 0；风控场景建议 3000+）
 *   --timeout MS        单次请求超时（默认 240000）
 *   --budget MS         单模型总预算（默认 900000）
 *   --list-probes       只列出探针
 */
import { pathToFileURL, fileURLToPath } from "node:url";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
function arg(name, def) {
  const i = argv.indexOf("--" + name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
}
const flag = (name) => argv.includes("--" + name);

const BASE = String(arg("base", "http://127.0.0.1:3425/v1")).replace(/\/+$/, "");
const KEY = arg("key", process.env.MODELPRINT_KEY || process.env.OPENAI_API_KEY || "");
const REPO = arg("repo", path.join(HERE, "modelprint"));
const OUT = arg("out", "C:/code/pigman18/_modelprint_results");
const LANES = +(arg("lanes", "4"));
const DELAY = +(arg("delay", "0"));
const TIMEOUT = +(arg("timeout", "240000"));
const BUDGET = +(arg("budget", "900000"));
const WITH_CAP = flag("with-cap");
const ONLY = arg("probes", "");
const SKIP = arg("skip", "");
const FILTER = arg("filter", "");
const MODELS_ARG = arg("models", "");

if (!KEY) { console.error("缺少 --key 或 MODELPRINT_KEY"); process.exit(1); }

const probesDir = path.join(REPO, "probes");
const registryMod = await import(pathToFileURL(path.join(probesDir, "index.js")).href);
const REGISTRY = registryMod.REGISTRY;

const only = ONLY ? new Set(ONLY.split(",").map(s => s.trim()).filter(Boolean)) : null;
const skip = new Set(SKIP.split(",").map(s => s.trim()).filter(Boolean));
if (!WITH_CAP) skip.add("cap-contextceiling");
const probeFiles = REGISTRY.filter(f => {
  const id = f.replace(/\.js$/, "");
  if (only && !only.has(id)) return false;
  return !skip.has(id);
});

if (flag("list-probes")) {
  for (const f of REGISTRY) {
    const id = f.replace(/\.js$/, "");
    console.log((skip.has(id) ? "  [skip] " : "  [run]  ") + id);
  }
  process.exit(0);
}

const probes = [];
for (const f of probeFiles) {
  const mod = await import(pathToFileURL(path.join(probesDir, f)).href);
  if (!mod.meta || typeof mod.probe !== "function") {
    console.error(`探针加载失败: ${f}`); process.exit(1);
  }
  probes.push(mod);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => performance.now();
const slug = s => String(s).replace(/[^a-zA-Z0-9._-]/g, "-").toLowerCase();

/* ---- 模型列表 ---- */
async function listModels() {
  const r = await fetch(BASE + "/models", {
    headers: { Authorization: "Bearer " + KEY }, signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error(`GET /models -> ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const j = await r.json();
  return (j.data || j.models || []).map(m => m.id || m.name || m.model).filter(Boolean);
}

let modelIds;
if (MODELS_ARG) modelIds = MODELS_ARG.split(",").map(s => s.trim()).filter(Boolean);
else if (FILTER) {
  const needles = FILTER.split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
  modelIds = (await listModels()).filter(id =>
    needles.every(n => id.toLowerCase().includes(n)));
} else {
  console.error("需要 --models 或 --filter"); process.exit(1);
}
modelIds = [...new Set(modelIds)];
if (!modelIds.length) { console.error("没有匹配的模型"); process.exit(1); }

/* ---- 通用 OpenAI-compatible 调用 ---- */
function pickHeaders(r) {
  const h = {};
  try { r.headers.forEach((v, k) => { h[k.toLowerCase()] = v; }); } catch { /* ignore */ }
  return h;
}

async function chatOnce(model, payload) {
  if (DELAY > 0) await sleep(DELAY);
  const t0 = now();
  try {
    const r = await fetch(BASE + "/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer " + KEY,
      },
      body: JSON.stringify({ model, ...payload }),
      signal: AbortSignal.timeout(TIMEOUT),
    });
    const headers = pickHeaders(r);
    const text = await r.text();
    const ms = now() - t0;
    if (!r.ok && /4100404|risk_blocked/.test(text)) {
      console.error(`RISK_STOP ${model} HTTP ${r.status}: 4100404/risk_blocked`);
      process.exit(3);
    }
    if (!r.ok) return { ok: false, status: r.status, error: text, ms, ttftMs: ms, headers };
    let d;
    try { d = JSON.parse(text); }
    catch { return { ok: false, status: r.status, error: "invalid JSON: " + text.slice(0, 800), ms, headers }; }
    const choice = (d.choices || [])[0] || {};
    const u = d.usage || {};
    return {
      ok: true, status: r.status, ms, ttftMs: ms, headers,
      id: d.id, reportedModel: d.model, systemFingerprint: d.system_fingerprint,
      metadata: d.openrouter_metadata,
      usage: {
        prompt_tokens: u.prompt_tokens,
        completion_tokens: u.completion_tokens,
      },
      reasoningTokens: u.completion_tokens_details?.reasoning_tokens
        ?? u.output_tokens_details?.reasoning_tokens ?? null,
      logprobs: choice.logprobs?.content?.[0]?.top_logprobs
        ?? choice.logprobs ?? null,
      finish: choice.native_finish_reason || choice.finish_reason,
      text: choice.message?.content || "",
    };
  } catch (e) {
    return { ok: false, status: 0, error: String(e), ms: now() - t0 };
  }
}

async function chat(model, payload) {
  // 只对常见的容量类状态重试；超时/网络错误不重试，避免重复烧大 prompt。
  const RETRYABLE = new Set([429, 502, 503, 504]);
  let last;
  for (let i = 0; i < 3; i++) {
    last = await chatOnce(model, payload);
    if (last.ok || !RETRYABLE.has(last.status)) return last;
    await sleep(2000 + i * 2000);
  }
  return last;
}

async function http(pathOrUrl) {
  try {
    const url = /^https?:/.test(pathOrUrl)
      ? pathOrUrl
      : new URL(BASE).origin + pathOrUrl;
    const r = await fetch(url, {
      headers: { Authorization: "Bearer " + KEY },
      signal: AbortSignal.timeout(30000),
    });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* keep null */ }
    return { ok: r.ok, status: r.status, text, json, headers: pickHeaders(r) };
  } catch (e) {
    return { ok: false, status: 0, text: String(e), json: null };
  }
}

/* ---- 单模型执行 ---- */
const NOT_A_MEASUREMENT = [
  /^model busy/, /^model overloaded/, /^model timed out/, /^model too slow/,
  /^network error/, /^probe-failed/, /^key rejected/, /^unstable/,
  /^model budget spent/, /^usage not reported/, /^busy after retries/,
  /^harness-lacks/, /NaN|undefined/,
];
const isUnavailable = v => typeof v === "string" && NOT_A_MEASUREMENT.some(re => re.test(v));

async function runModel(model) {
  const deadline = Date.now() + BUDGET;
  const ctx = { chat: p => chat(model, p), http, model };
  const values = {}, raws = {}, timings = {}, unavailable = [];
  for (const { meta, probe } of probes) {
    if (Date.now() > deadline) {
      unavailable.push({ probe: meta.id, why: "time budget spent" });
      continue;
    }
    const t0 = Date.now();
    let out;
    try { out = await probe(ctx); }
    catch (e) { out = { value: "probe-failed: " + String(e?.message || e).slice(0, 80) }; }
    const value = String(out?.value);
    timings[meta.id] = Date.now() - t0;
    if (out?.raw !== undefined) raws[meta.id] = out.raw;
    if (isUnavailable(value)) unavailable.push({ probe: meta.id, why: value });
    else values[meta.id] = value;
    console.log(`  ${model}  ${meta.id.padEnd(20)} ${value.slice(0, 110)}  (${timings[meta.id]}ms)`);
    await sleep(100);
  }
  return { model, values, raws, timings, unavailable };
}

/* ---- 并发执行 ---- */
mkdirSync(OUT, { recursive: true });
const startedAt = new Date().toISOString();
console.log(`endpoint ${BASE}`);
console.log(`models ${modelIds.length} · probes ${probes.length} · lanes ${LANES}`);
console.log(`probe set ${probeFiles.join(", ")}\n`);

const queue = modelIds.slice();
const results = [];
await Promise.all(Array.from({ length: Math.max(1, Math.min(LANES, queue.length)) }, async () => {
  while (queue.length) {
    const m = queue.shift();
    try {
      const r = await runModel(m);
      results.push(r);
      writeFileSync(path.join(OUT, slug(m) + ".json"),
        JSON.stringify({ model: m, endpoint: BASE, generated: startedAt,
          probe_set: readFileSync(path.join(REPO, "VERSION"), "utf8").trim(),
          values: r.values, raws: r.raws, timings_ms: r.timings,
          unavailable: r.unavailable }, null, 1) + "\n");
      console.log(`  ^ done ${m}\n`);
    } catch (e) {
      console.error(`  !! ${m} failed: ${e.message}\n`);
    }
  }
}));

/* ---- 汇总 ---- */
const ids = probes.map(p => p.meta.id);
const ordered = modelIds.map(m => results.find(r => r.model === m)).filter(Boolean);
const summary = { endpoint: BASE, generated: startedAt, probes: ids, models: ordered };
writeFileSync(path.join(OUT, "summary.json"), JSON.stringify(summary, null, 1) + "\n");

const md = [];
md.push(`# modelprint fingerprint · ${BASE}`);
md.push(`generated ${startedAt} · probe set ${readFileSync(path.join(REPO, "VERSION"), "utf8").trim()}`);
md.push("");
md.push("| probe | " + ordered.map(r => r.model).join(" | ") + " |");
md.push("|---|" + ordered.map(() => "---").join("|") + "|");
for (const id of ids) {
  md.push(`| ${id} | ` + ordered.map(r =>
    (r.values[id] ?? ("— " + (r.unavailable.find(u => u.probe === id)?.why || "n/a")))
      .replace(/\|/g, "\\|").replace(/\n/g, " ")
  ).join(" | ") + " |");
}
writeFileSync(path.join(OUT, "summary.md"), md.join("\n") + "\n");

console.log(`\n结果目录: ${OUT}`);
console.log(`表格: ${path.join(OUT, "summary.md")}`);
