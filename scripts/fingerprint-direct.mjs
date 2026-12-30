// 直接打上游的 modelprint 指纹 runner：客户端抓包头 + 纯 JS offline 524 uskey。
// 只打印探针结果，不打印 token / uskey / qimei。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const CAP = process.env.MARVIS_CAPTURE_FILE || path.resolve(ROOT, "..", "_marvis_capture", "collect-20261229-0436", "requests.jsonl");
const BASE = "https://yybadaccess.3g.qq.com/v1";
const REPO = path.join(HERE, "modelprint");
const model = process.argv[2];
const delayMs = Number(process.argv[3] || 5000);
const outRoot = process.argv[4] || path.resolve(ROOT, "..", "_modelprint_compare", "run-20261229-actual");
if (!model) throw new Error("usage: fingerprint-direct.mjs <model> [delayMs] [outRoot]");

function latestAgentChat() {
  let last = null;
  const fd = fs.openSync(CAP, "r");
  const size = fs.fstatSync(fd).size;
  const buf = Buffer.alloc(8 * 1024 * 1024);
  let pos = 0, carry = "";
  while (pos < size) {
    const n = fs.readSync(fd, buf, 0, buf.length, pos); pos += n;
    const text = carry + buf.subarray(0, n).toString("utf8");
    const lines = text.split("\n"); carry = lines.pop() || "";
    for (const line of lines) {
      if (!line.includes("/v1/chat/completions")) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      if (r.ev !== "request" || r.path !== "/v1/chat/completions" || !r.req_headers) continue;
      const h = r.req_headers;
      if (h["Marvis-Scene"] !== "agent_chat") continue;
      let m = null; try { m = JSON.parse(r.req_body || "{}").model; } catch {}
      if (m !== "main-auto") continue;
      let ext = {}; try { ext = JSON.parse(h["Ual-Access-MarvisExt"] || "{}"); } catch {}
      if (String(ext.uskey || "").length !== 524) continue;
      last = { h, ext };
    }
  }
  fs.closeSync(fd); return last;
}
const src = latestAgentChat();
if (!src) throw new Error("没有找到最新的 main-auto + 524 抓包");
const { h, ext } = src;
process.env.MARVIS_USKEY_MODE = "offline";
process.env.MARVIS_QIMEI36 = ext.qimei36;
const { llmHeaders } = await import(pathToFileURL(path.join(ROOT, "src", "marvis", "protocol.mjs")).href);
const acct = {
  openid: h["Ual-Access-Openid"],
  accessToken: h["Ual-Access-Access-Token"],
  guid: h["Ual-Access-Guid"],
  loginType: "6",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class RiskStopError extends Error { constructor(status, body) { super(`4100404/risk_blocked (HTTP ${status})`); this.status = status; this.body = body; } }
const RETRYABLE = new Set([429, 502, 503, 504]);
const pickHeaders = (r) => { const o = {}; r.headers.forEach((v, k) => { o[k.toLowerCase()] = v; }); return o; };

async function chatOnce(payload) {
  if (delayMs > 0) await sleep(delayMs);
  const t0 = Date.now();
  try {
    const headers = await llmHeaders(acct, { model });
    const r = await fetch(`${BASE}/chat/completions`, {
      method: "POST", headers,
      body: JSON.stringify({ model, ...payload }),
      signal: AbortSignal.timeout(240000),
    });
    const hs = pickHeaders(r);
    const text = await r.text();
    const ms = Date.now() - t0;
    if (!r.ok && /4100404|risk_blocked/.test(text)) throw new RiskStopError(r.status, text.slice(0, 500));
    if (!r.ok) return { ok: false, status: r.status, error: text, ms, ttftMs: ms, headers: hs };
    let d; try { d = JSON.parse(text); } catch { return { ok: false, status: r.status, error: "invalid JSON: " + text.slice(0, 800), ms, headers: hs }; }
    const choice = (d.choices || [])[0] || {};
    const u = d.usage || {};
    return {
      ok: true, status: r.status, ms, ttftMs: ms, headers: hs,
      id: d.id, reportedModel: d.model, systemFingerprint: d.system_fingerprint,
      metadata: d.openrouter_metadata,
      usage: { prompt_tokens: u.prompt_tokens, completion_tokens: u.completion_tokens },
      reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? u.output_tokens_details?.reasoning_tokens ?? null,
      logprobs: choice.logprobs?.content?.[0]?.top_logprobs ?? choice.logprobs ?? null,
      finish: choice.native_finish_reason || choice.finish_reason,
      text: choice.message?.content || "",
    };
  } catch (e) {
    if (e instanceof RiskStopError) throw e;
    return { ok: false, status: 0, error: String(e), ms: Date.now() - t0 };
  }
}
async function chat(payload) {
  let last;
  for (let i = 0; i < 3; i++) {
    last = await chatOnce(payload);
    if (last.ok || !RETRYABLE.has(last.status)) return last;
    await sleep(2000 + i * 2000);
  }
  return last;
}
async function http(pathOrUrl) {
  try {
    const url = /^https?:/.test(pathOrUrl) ? pathOrUrl : new URL(BASE).origin + pathOrUrl;
    const r = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30000) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { ok: r.ok, status: r.status, text, json, headers: pickHeaders(r) };
  } catch (e) { return { ok: false, status: 0, text: String(e), json: null, headers: {} }; }
}

const index = await import(pathToFileURL(path.join(REPO, "probes/index.js")).href);
const wanted = String(process.env.FP_PROBES || "").split(",").map((s) => s.trim()).filter(Boolean);
const files = (index.REGISTRY || []).filter((f) => {
  const id = f.replace(/\.js$/, "");
  if (id === "cap-contextceiling") return false;
  return wanted.length ? wanted.includes(id) : true;
});
const probes = [];
for (const f of files) {
  const mod = await import(pathToFileURL(path.join(REPO, "probes", f)).href);
  if (!mod.meta || typeof mod.probe !== "function") throw new Error(`探针加载失败 ${f}`);
  probes.push(mod);
}
const values = {}, raws = {}, timings = {}, unavailable = [];
const t0 = Date.now();
console.log(`model ${model} probes ${probes.length} delay ${delayMs}ms`);
try {
  for (let i = 0; i < probes.length; i++) {
    const { meta, probe } = probes[i];
    const pt0 = Date.now();
    let out;
    try {
      out = await probe({ chat, http, model });
    } catch (e) {
      if (e instanceof RiskStopError) throw e;
      out = { value: "probe-failed: " + String(e?.message || e).slice(0, 120) };
    }
    const value = String(out?.value ?? "");
    timings[meta.id] = Date.now() - pt0;
    if (out?.raw !== undefined) raws[meta.id] = out.raw;
    const bad = /^model busy|^model overloaded|^model timed out|^model too slow|^network error|^probe-failed|^key rejected|^unstable|^harness-lacks|NaN|undefined/.test(value);
    if (bad) unavailable.push({ probe: meta.id, why: value }); else values[meta.id] = value;
    console.log(`[${i + 1}/${probes.length}] ${meta.id} = ${value.slice(0, 160)} (${Math.round((Date.now() - pt0) / 1000)}s)`);
  }
  const dir = path.join(outRoot, model.replace(/[^a-zA-Z0-9._-]/g, "-").toLowerCase());
  fs.mkdirSync(dir, { recursive: true });
  const slug = model.replace(/[^a-zA-Z0-9._-]/g, "-").toLowerCase();
  const file = path.join(dir, `${slug}.json`);
  let doc = {
    model, endpoint: `${BASE}/chat/completions`, generated: new Date().toISOString(),
    probe_set: fs.readFileSync(path.join(REPO, "VERSION"), "utf8").trim(),
    values, raws, timings_ms: timings, unavailable,
  };
  if (process.env.FP_MERGE === "1" && fs.existsSync(file)) {
    const prev = JSON.parse(fs.readFileSync(file, "utf8"));
    const rerun = new Set(Object.keys(timings));
    prev.values = Object.fromEntries(Object.entries(prev.values || {}).filter(([k]) => !rerun.has(k)));
    prev.unavailable = (prev.unavailable || []).filter((x) => !rerun.has(x.probe));
    Object.assign(prev.values, values);
    Object.assign(prev.raws ||= {}, raws);
    Object.assign(prev.timings_ms ||= {}, timings);
    prev.unavailable.push(...unavailable);
    prev.generated = new Date().toISOString();
    doc = prev;
  }
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
  console.log(`DONE ${probes.length} probes in ${Math.round((Date.now() - t0) / 1000)}s -> ${dir}/${slug}.json`);
} catch (e) {
  if (e instanceof RiskStopError) {
    console.error("RISK_BLOCKED: 4100404 / risk_blocked — stopped immediately, no further requests");
    process.exitCode = 2;
  } else {
    console.error("FAILED:", e?.message || e);
    process.exitCode = 1;
  }
}
