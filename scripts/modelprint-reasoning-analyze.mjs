#!/usr/bin/env node
/*
 * modelprint-reasoning-analyze.mjs — 用推理链做同源判定。
 *
 * 判据（每条都有实测基线，不是猜）：
 *  1) 推理语言：中文 / 英文。同一模型家族通常固定。控制组已验证：
 *     auto/deepseek-v4-flash 与 auto/glm-5.3-flash 用英文推理。
 *  2) 口头禅：'等一下'、'对吧'、'不对'、'Let me'、'Wait' 等出现率。
 *  3) 错误模式：答案与标准答案不一致的题目集合（同权重模型错误高度重合）。
 *  4) 推理长度：rtok 中位数。
 *  5) 推理链 trigram 相似度（同家族基线来自控制组）。
 *
 * 用法: node scripts/modelprint-reasoning-analyze.mjs --in <reasoning.json>
 */
import fs from "node:fs";

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf("--" + n); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };

const IN = arg("in", "C:/code/pigman18/_modelprint_compare/reasoning/reasoning.json");
const J = JSON.parse(fs.readFileSync(IN, "utf8"));
const { models, prompts, data } = J;

const median = xs => { const a = xs.filter(v => typeof v === "number").sort((x, y) => x - y);
  if (!a.length) return null;
  return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2; };
const pct = v => v == null ? "—" : (v * 100).toFixed(0) + "%";

const cjkRatio = s => {
  const t = String(s || "");
  if (!t.length) return null;
  const cjk = (t.match(/[\u4e00-\u9fa5]/g) || []).length;
  return cjk / t.length;
};
const has = (s, w) => String(s || "").includes(w);
const tri = s => { const x = new Set(); for (let i = 0; i + 3 <= s.length; i++) x.add(s.slice(i, i + 3)); return x; };
const jac = (a, b) => {
  if (!a.size || !b.size) return null;
  let k = 0; const sm = a.size <= b.size ? a : b, bg = a.size <= b.size ? b : a;
  for (const x of sm) if (bg.has(x)) k++;
  return k / (a.size + b.size - k);
};
const normAns = s => String(s || "").toLowerCase().replace(/[\s`*"'。，、；：！？,.;:!?]/g, "");

const rows = {};
for (const m of models) {
  const rs = [], cjk = [], ctoks = [], rtoks = [];
  let wenda = 0, duiba = 0, budui = 0, letme = 0, wait = 0, total = 0;
  const wrongSet = new Set();
  const correctSet = new Set();
  const allTri = [];
  for (const p of prompts) {
    const arr = (data[m]?.[p.id] || []).filter(x => x && x.ok);
    for (const x of arr) {
      total++;
      const R = x.reasoning || "";
      rs.push(R);
      const c = cjkRatio(R); if (c !== null) cjk.push(c);
      ctoks.push(x.completion_tokens); rtoks.push(x.reasoning_tokens);
      if (has(R, "等一下")) wenda++;
      if (has(R, "对吧")) duiba++;
      if (has(R, "不对")) budui++;
      if (has(R, "Let me") || has(R, "let me")) letme++;
      if (has(R, "Wait") || has(R, "wait")) wait++;
      if (R) allTri.push(tri(R));
      const ans = normAns(x.content);
      const ok = ans === normAns(p.ans) || ans.startsWith(normAns(p.ans)) || normAns(p.ans).startsWith(ans);
      (ok ? correctSet : wrongSet).add(p.id);
    }
  }
  rows[m] = {
    samples: total,
    reasoning_cjk_ratio: median(cjk),
    completion_tokens: median(ctoks),
    reasoning_tokens: median(rtoks),
    wenda_rate: total ? wenda / total : null,
    duiba_rate: total ? duiba / total : null,
    budui_rate: total ? budui / total : null,
    letme_rate: total ? letme / total : null,
    wait_rate: total ? wait / total : null,
    correct: [...correctSet].sort(),
    wrong: [...wrongSet].sort(),
    tri: allTri,
    sampleReasoning: rs.find(x => x) || "",
  };
}

const lines = [];
lines.push("# 推理链同源分析", "");
lines.push(`数据源 ${IN}`);
lines.push(`模型 ${models.length} 个 × 题目 ${prompts.length} 道 × 每题 ${J.samples} 次`, "");

lines.push("## 推理特征总览", "");
lines.push("| 模型 | 样本 | 中文占比 | rtok中位 | 等一下 | 对吧 | 不对 | Let me | Wait | 答对/总 |");
lines.push("|---|---|---|---|---|---|---|---|---|---|");
for (const m of models) {
  const r = rows[m];
  lines.push(`| ${m} | ${r.samples} | ${pct(r.reasoning_cjk_ratio)} | ${r.reasoning_tokens ?? "—"} | `
    + `${pct(r.wenda_rate)} | ${pct(r.duiba_rate)} | ${pct(r.budui_rate)} | ${pct(r.letme_rate)} | ${pct(r.wait_rate)} | `
    + `${r.correct.length}/${prompts.length} |`);
}

lines.push("", "## 答错题目集合（同权重 → 错得一样）", "");
lines.push("| 模型 | 答错题 |");
lines.push("|---|---|");
for (const m of models) lines.push(`| ${m} | ${rows[m].wrong.join(", ") || "（全对）"} |`);

lines.push("", "## 错误集合两两 Jaccard", "");
lines.push("| A | B | 错误重合 |");
lines.push("|---|---|---|");
const pairErr = [];
for (let i = 0; i < models.length; i++) for (let j = i + 1; j < models.length; j++) {
  const a = new Set(rows[models[i]].wrong), b = new Set(rows[models[j]].wrong);
  const u = new Set([...a, ...b]);
  const inter = [...a].filter(x => b.has(x)).length;
  const v = u.size ? inter / u.size : null;
  pairErr.push({ a: models[i], b: models[j], v, inter, union: u.size });
}
pairErr.sort((x, y) => (y.v ?? -1) - (x.v ?? -1));
for (const p of pairErr) lines.push(`| ${p.a} | ${p.b} | ${pct(p.v)} (${p.inter}/${p.union}) |`);

lines.push("", "## 推理链 trigram 相似度（同家族基线）", "");
lines.push("| A | B | 推理相似度 |");
lines.push("|---|---|---|");
const pairTri = [];
for (let i = 0; i < models.length; i++) for (let j = i + 1; j < models.length; j++) {
  const A = rows[models[i]].tri, B = rows[models[j]].tri;
  const vals = [];
  for (const a of A) for (const b of B) { const v = jac(a, b); if (v !== null) vals.push(v); }
  pairTri.push({ a: models[i], b: models[j], v: median(vals), n: vals.length });
}
pairTri.sort((x, y) => (y.v ?? -1) - (x.v ?? -1));
for (const p of pairTri) lines.push(`| ${p.a} | ${p.b} | ${pct(p.v)} |`);

lines.push("", "## 每模型首条推理链样本", "");
for (const m of models) {
  lines.push(`### ${m}`, "```", String(rows[m].sampleReasoning).slice(0, 700), "```", "");
}

const out = lines.join("\n") + "\n";
const OUTMD = IN.replace(/\.json$/, "") + "-analysis.md";
fs.writeFileSync(OUTMD, out);
fs.writeFileSync(IN.replace(/\.json$/, "") + "-rows.json", JSON.stringify(
  Object.fromEntries(models.map(m => [m, { ...rows[m], tri: undefined }])), null, 1) + "\n");
console.log(out);
console.log(`输出: ${OUTMD}`);
