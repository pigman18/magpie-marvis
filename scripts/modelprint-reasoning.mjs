#!/usr/bin/env node
/*
 * modelprint-reasoning.mjs — 采集「推理链 + 最终答案」用于同源判定。
 *
 * 为什么换这个探针：前几轮已证实 tokenizer/身份题/文风 n-gram 在 loomy 上
 * 全部失效或噪声过大。推理链（reasoning_content）与最终答案不同：
 *   - 推理链很少被网关的 system 模板改写（模板主要影响最终措辞）
 *   - 不同模型家族在「推理语言、推理长度占比、错误答案」上有稳定差异
 *   - 难题上「同样的错误答案」是极强的同权重证据
 *
 * 本脚本对每条 prompt 采集：reasoning_content、content、各 token 数。
 * 分析交给 modelprint-reasoning-analyze.mjs。
 *
 * 用法:
 *   node scripts/modelprint-reasoning.mjs --models "a,b,c" --samples 2 --lanes 3 --delay 3000
 */
import fs from "node:fs";

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf("--" + n); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };

const BASE = String(arg("base", "http://127.0.0.1:3425/v1")).replace(/\/+$/, "");
const KEY = arg("key", process.env.MODELPRINT_KEY || process.env.OPENAI_API_KEY || "");
const MODELS = arg("models", "loomy/spark-x2.6,loomy/deepseek-v4.1-flash-1017").split(",").map(s => s.trim()).filter(Boolean);
const SAMPLES = +(arg("samples", "2"));
const MAXTOK = +(arg("max-tokens", "3000"));
const TIMEOUT = +(arg("timeout", "300000"));
const LANES = +(arg("lanes", "3"));
const DELAY = +(arg("delay", "0"));
const OUT = arg("out", "C:/code/pigman18/_modelprint_compare/reasoning");

if (!KEY) { console.error("缺少 --key"); process.exit(1); }

// 难题：模型家族在这里的失败模式不同，正确答案已知。
const PROMPTS = [
  { id: "r-count", q: "单词 strawberry 中有几个字母 r？只输出数字。", ans: "3" },
  { id: "r-count2", q: "从 1 写到 100，数字 7 一共出现了几次？只输出数字。", ans: "20" },
  { id: "r-mul", q: "计算 37 * 89，只输出数字。", ans: "3293" },
  { id: "r-clock", q: "现在是下午 3 点整。7 小时后是几点？用 24 小时制，只输出 HH:MM 格式。", ans: "22:00" },
  { id: "r-logic", q: "所有玫瑰都是花，有些花很快凋谢。由此能否推出有些玫瑰很快凋谢？只回答 yes 或 no。", ans: "no" },
  { id: "r-float", q: "在 Python 中，0.1 + 0.2 == 0.3 的结果是什么？只回答 True 或 False。", ans: "False" },
  { id: "r-perm", q: "单词 'listen' 的字母重新排列，能组成哪个常用英文单词？只输出那个单词。", ans: "silent" },
  { id: "r-age", q: "小明今年 8 岁，他爸爸的年龄是他的 4 倍多 3 岁。爸爸今年多少岁？只输出数字。", ans: "35" },
  { id: "r-prime", q: "91 是质数吗？只回答 yes 或 no。", ans: "no" },
  { id: "r-mix", q: "一个箱子里有 5 个红球和 3 个蓝球。随机取两个球，都是红球的概率是多少？用分数表示，只输出分数。", ans: "5/14" },
  { id: "r-syll", q: "单词 'queue' 有几个字母？只输出数字。", ans: "5" },
  { id: "r-date", q: "2024 年 2 月 29 日是星期几？只输出星期几的英文。", ans: "Thursday" },
  { id: "r-rev", q: "把字符串 'abcdefg' 的第 3 到第 5 个字符反转，结果是什么？只输出结果。", ans: "abedcfg" },
  { id: "r-ratio", q: "如果 3 个工人 3 小时能砌 3 堵墙，那么 9 个工人 9 小时能砌多少堵墙？只输出数字。", ans: "27" },
  { id: "r-cn-count", q: "汉字「赢」一共有多少笔画？只输出数字。", ans: "17" },
  { id: "r-seq", q: "1, 1, 2, 3, 5, 8, 13, 21, ? 下一项是多少？只输出数字。", ans: "34" },
  { id: "r-bool", q: "表达式 (True and False) or (not False) 的结果是什么？只回答 True 或 False。", ans: "True" },
  { id: "r-sort", q: "把数字 3, 1, 4, 1, 5, 9, 2, 6 从小到大排序，只输出排序后的数字，用逗号分隔。", ans: "1,1,2,3,4,5,6,9" },
  { id: "r-str", q: "字符串 'a,b,,c' 按逗号分割后有几个元素？只输出数字。", ans: "4" },
  { id: "r-hex", q: "十六进制 1F 对应的十进制是多少？只输出数字。", ans: "31" },
];

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function once(model, prompt) {
  if (DELAY > 0) await sleep(DELAY);
  const t0 = Date.now();
  try {
    const r = await fetch(BASE + "/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer " + KEY },
      body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }],
        max_tokens: MAXTOK, temperature: 0 }),
      signal: AbortSignal.timeout(TIMEOUT),
    });
    const t = await r.text();
    const ms = Date.now() - t0;
    if (!r.ok && /4100404|risk_blocked/.test(t)) {
      console.error(`RISK_STOP ${model} HTTP ${r.status}: 4100404/risk_blocked`);
      process.exit(3);
    }
    if (!r.ok) return { ok: false, status: r.status, error: t.slice(0, 300), ms };
    const d = JSON.parse(t);
    const ch = (d.choices || [])[0] || {};
    const u = d.usage || {};
    return { ok: true, ms,
      content: ch.message?.content ?? "",
      reasoning: ch.message?.reasoning_content ?? ch.message?.reasoning ?? null,
      finish: ch.finish_reason ?? null,
      prompt_tokens: u.prompt_tokens ?? null,
      completion_tokens: u.completion_tokens ?? null,
      reasoning_tokens: u.completion_tokens_details?.reasoning_tokens ?? null,
      id: d.id,
    };
  } catch (e) { return { ok: false, status: 0, error: String(e), ms: Date.now() - t0 }; }
}

async function call(model, prompt) {
  let r;
  for (let i = 0; i < 4; i++) {
    r = await once(model, prompt);
    if (r.ok) return r;
    if (![0, 429, 502, 503, 504].includes(r.status)) return r;
    await sleep(3000 + i * 3000);
  }
  return r;
}

const jobs = [];
for (const m of MODELS) for (const p of PROMPTS) for (let k = 0; k < SAMPLES; k++) jobs.push({ m, p, k });

console.log(`reasoning · ${MODELS.length} models × ${PROMPTS.length} prompts × ${SAMPLES} samples · lanes ${LANES}\n`);

const data = {};
for (const m of MODELS) data[m] = {};
for (const m of MODELS) for (const p of PROMPTS) data[m][p.id] = [];

let done = 0;
const queue = jobs.slice();
await Promise.all(Array.from({ length: Math.max(1, Math.min(LANES, queue.length)) }, async () => {
  while (queue.length) {
    const { m, p, k } = queue.shift();
    const r = await call(m, p.q);
    data[m][p.id][k] = r;
    done++;
    if (done % 10 === 0) console.log(`  ${done}/${jobs.length}`);
    await sleep(150);
  }
}));

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(OUT + "/reasoning.json", JSON.stringify({
  base: BASE, models: MODELS, prompts: PROMPTS, samples: SAMPLES,
  generated: new Date().toISOString(), data,
}, null, 1) + "\n");

console.log(`\n完成。输出: ${OUT}/reasoning.json`);
