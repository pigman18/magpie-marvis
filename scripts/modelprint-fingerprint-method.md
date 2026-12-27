# 模型指纹检测方法（modelprint + 自建补充探针）

> **magpie-marvis 工程副本说明**：本目录按本次指纹检测只带 `modelprint-local.mjs`、`modelprint-reasoning.mjs`、`modelprint-reasoning-analyze.mjs` 及 `scripts/modelprint/`（unclecode/modelprint 0.8.0 probes，MIT）；其余脚本见原 Desktop/scripts。`modelprint-local.mjs` 默认从同级 `scripts/modelprint/` 加载 probes；两个采集脚本新增 `--delay <ms>` 用于每个上游请求前休眠（风控场景建议 3000+）。

本文记录 2026-12-11 ～ 2026-12-15 在本机端点 `http://127.0.0.1:3425/v1`（magpie）上实测用过的指纹检测方法、判读规则、已失效手段和局限。**只有已实测验证过的内容写在这里；未验证或失效的地方已明确标注。**

---

## 0. 总体思路

"模型指纹"分三层，不同层解决的问题不一样：

| 层级 | 看什么 | 能证明什么 | 不能证明什么 |
|---|---|---|---|
| **模型层** | tokenizer 计数（4 项）、推理链形态（语言/长度/口头禅/错误模式） | 分词器家族、推理风格是否同源 | 不能证明权重完全相同 |
| **包装/网关层** | template-offset、响应头/id 格式、err-* 文案、usage 是否透传 | 网关怎么包装、是否透传上游 | 不能代表模型本身 |
| **能力/性能层** | 可用性、TK/S、难题正确率 | 服务质量 | 不能单独证明模型身份 |

**核心原则**：任何指纹必须先在"已知不同的模型"上验证有区分度，再去解释目标模型。没有对照的指纹等于没测。

---

## 1. 基础：取模型列表与路由关系

### 1.1 模型列表

```bash
curl -s http://127.0.0.1:3425/v1/models \
  -H "Authorization: Bearer $KEY" -o models.json
```

读 `data[].id / display_name / owned_by / context_length / max_output_tokens / reasoning`。

### 1.2 路由组（magpie 特有）

在 magpie 上，`group/*` 是路由组，实际会把请求分给成员 provider。配置在：

- `%USERPROFILE%/.config/magpie/providers.json` → `providers[]`（每个 provider 的 `models`、`pickedFrom`、`chat` 地址）和 `groups[]`（`id`、`name`、`members`、`routing`、`seen`）
- `%USERPROFILE%/.config/magpie/group-history.json` → 路由组的历史变更
- `%USERPROFILE%/AppData/Local/magpie/logs/app.log` → 每次真实调用走的是哪个 provider

**实测例子（2026-12-15）**：
- "DeepSeek V4.1 Flash 1214" 对应 routing group `group/auto-deepseek-flash`，成员是 `raccoon/sn-deepseek-v4-1-flash-1214` 和 `opencode-go/deepseek-v4.1-flash`；当时 raccoon 返回 400 积分不足，实际走 opencode-go。
- krow 的 DeepSeek V4.1 Flash 是 `krowork/krow-model-n`。
- 裸名 `deepseek-v4.1-flash-1214` 可以调通，返回 `gw-` 开头的 id，即路由到该组。

> 说明：`/v1/models` 不列出的模型名也可能被 magpie 接受（例如 `opencode-go/deepseek-v4.1-flash` 可直接调用）；失败时报错会列出"did you mean"候选。

---

## 2. 14 项 modelprint 探针

### 2.1 来源与脚本

复用 [unclecode/modelprint](https://github.com/unclecode/modelprint) 0.8.0 的探针集，脚本：

```bash
node scripts/modelprint-local.mjs \
  --base http://127.0.0.1:3425/v1 --key $KEY \
  --models "model-a,model-b" \
  --out C:/code/pigman18/_modelprint_compare/<name> --lanes 4
```

- 默认跑 14 个探针；`cap-contextceiling` 因成本高默认跳过（`--with-cap` 才启用）
- 输出 `summary.md` + 每个模型一个 JSON（含 raw）
- 可选 `--filter a,b` 从 `/v1/models` 里按子串筛模型

### 2.2 探针清单与作用

| 探针 | 读什么 | 判读 |
|---|---|---|
| `tok-english` / `tok-chinese` / `tok-code` / `tok-emoji` | 固定文本的 `prompt_tokens` 减去单字符基线（归一化，抵消隐藏模板） | **模型层强证据**。同家族 4/4 相同；不同家族不同 |
| `template-offset` | 1 token 与 9 token prompt 的模板偏移 `+N (delta 7)` | **网关层**，不是模型特征 |
| `err-temperature` | 发 `temperature: 2.0` 是否被拒、拒绝文案 | 网关/上游错误处理风格 |
| `err-maxtokens` | `max_tokens: 10^9` 的返回 | 同上 |
| `err-code-family` | 错误体的结构（numeric-code / type / param） | 同上 |
| `finish-vocab` | 正常结束与截断时的 `finish_reason` | 词表惯例 |
| `net-region` | OpenRouter 元数据 | 本端点恒为 `no-router-metadata` |
| `net-genrecord` | `/generation` 账本 | 本端点恒为 `no-generation-ledger` |
| `net-headerdna` | 响应头/id 前缀 | 反映网关响应格式（如 `id:gw-`、`xreq:krow-… · id:chatcmpl-krow-eb`） |
| `net-pathsplit` | 上游会不会拒绝某 payload | 本端点恒为 `no-upstream-reject-path` |
| `lp-geometry` | logprobs 分布 | 本端点恒为 `logprobs-unsupported` |

### 2.3 本端点上的实测表现（2026-12-11 ～ 12-15）

- **err-\* 探针在本端点几乎没有区分度**：所有可用模型都是 `accepts 2.0 (ceiling >= 2)`、`accepted 10^9 (silently capped)`、`no upstream error`、`stop · length`——这些是 magpie 网关统一处理的。
- **net-region / net-genrecord / net-pathsplit / lp-geometry 在本端点恒为固定值**（无元数据、无账本、无拒绝路径、不支持 logprobs），没有区分力。
- `net-headerdna` 有区分力，但区分的是**网关**：例如 `gw-` 前缀 vs `chatcmpl-krow-…`、有无 `x-request-id`。
- `template-offset` 有区分力，但区分的是**网关包装层**（实测：主群 `auto/deepseek-v4.1-flash` +12，opencode-go/deepseek-v4.1-flash +31，krowork/krow-model-n +31，loomy 实测到的 5 个模型均 +21，`loomy/auto` 一次网络错误未取到）。

### 2.4 实测参考（2026-12-15，新模型）

| 探针 | opencode-go/deepseek-v4.1-flash | krowork/krow-model-n | group/auto-deepseek-flash | auto/deepseek-v4.1-flash（主群参考） |
|---|---|---|---|---|
| tok-english | 49 | 49 | 49 | 49 |
| tok-chinese | 53 | 53 | 53 | 53 |
| tok-code | 62 | 62 | 62 | 62 |
| tok-emoji | 83 | 83 | 83 | 83 |
| template-offset | +31 | +31 | +31 | +12 |
| net-headerdna | id:gw- | xreq:krow-… · id:chatcmpl-krow-eb | id:gw- | xreq:… · id:chatcmpl- |

`krowork/krow-model-n` 的 `err-maxtokens` 返回 HTTP 500 `internal_error`（网关侧），≠ 模型指纹差异。

---

## 3. Tokenizer 探针的"网关伪影"陷阱（重要）

### 3.1 现象（实测，2026-12-11 ～ 12-14）

loomy 网关下 6 个不同家族模型返回完全相同的 tokenizer 值：

| 模型 | tok-en | tok-zh | tok-code | tok-emoji | template |
|---|---|---|---|---|---|
| loomy/deepseek-v4.1-flash-1017 | 56 | 52 | 73 | 102 | +21 |
| loomy/spark-x2.6 | 56 | 52 | 73 | 102 | +21 |
| loomy/GLM-5.3-Flash | 56 | 52 | 73 | 102 | +21 |
| loomy/qwen3.8-flash | 56 | 52 | 73 | 102 | +21 |
| loomy/Hy4-Flash | 56 | 52 | 73 | 102 | +21 |
| loomy/auto | 56 | 52 | 73 | 102 | — |

而同一端点上的正常路由各不相同（对照）：
`auto/glm-5.3-flash` = `64/56/60/90`，`auto/deepseek-v4-flash` = `49/53/62/83`，`workbuddy-ai/deepseek-v4.1-flash` = `49/53/62/83`。

**结论**：loomy 网关自己用一套统一分词器算 `prompt_tokens`，没有透传上游 usage。GLM 和 Qwen 不可能共用 DeepSeek 的分词器。→ **这些 tokenizer 值对 loomy 完全失效，不能用来判断底层模型。**

### 3.2 判读规则

- 一个网关下**所有**不同家族模型 tokenizer 全部一样 → 网关伪影，放弃该网关的 tokenizer 判据。
- 要确认探针本身有效，必须在**同一端点、同一时间**找到"已知不同"的对照（如 GLM vs DeepSeek 的值不同）。
- 一个网关内不同模型值不同 → 才能用 tokenizer 值去比对指纹。

### 3.3 附带坑：`usage` 不可信

same gateway 实测还有：loomy `temperature=0` 重测仍不确定（同一模型同一 prompt 输出长度 132–173 tok 不等）、`max_tokens` 不严格遵守、`logprobs` 不支持。这些都会影响下游判据。

---

## 4. 可用性 / TK-S 统计

脚本：
- `scripts/modelprint-stats.mjs`：可用性判定 + tokenizer 组探针 + 非流式 TK/S 初测
- `scripts/modelprint-tps-stream.mjs`：流式重新测 TK/S，并重写 `summary.md` / `summary.csv`

```bash
# 第一步：筛模型 + 可用性 + tokenizer
node scripts/modelprint-stats.mjs --base http://127.0.0.1:3425/v1 --key $KEY \
  --filter deepseek,flash --out C:/code/pigman18/_modelprint_stats --lanes 5

# 第二步：流式 TK/S（读上一步 summary.json，3 次采样取中位）
node scripts/modelprint-tps-stream.mjs --summary C:/code/pigman18/_modelprint_stats/summary.json \
  --key $KEY --samples 3 --max-tokens 512 --lanes 6
# 只重生成表格（不重测）：--report-only
```

### 口径（已实测实现）

- **可用性**：发一次 `hi`（`max_tokens=16`），HTTP 200 且有 `choices` 记为可用；失败重试 3 次。
- **TK/S**：流式请求，`temperature=0`，`max_tokens=512`；计时从第一个 `reasoning_content/content` delta 到 `finish_reason`，token 数取最后一个 chunk 的 `usage.completion_tokens`（含 reasoning tokens，不含 prefill）。每模型采样 3 次取中位数。
  - 网关把整段 SSE 缓冲到结束后一次性下发时，首尾 delta 间隔≈0（如 1–2 ms），样本判为无效并剔除。
  - 若有非流式回退，会标注 `method=end-to-end(...)` / `non-stream:...`。
  - 部分路由不遵守 `max_tokens=512`（实测生成过 2000–11850 tokens），按实际 completion_tokens 计算。
  - 波动大的路由会在表中给出 min–max（如 177.79–801.83、143.05–785.14），不要只看中位数。
  - 中位数与单次结果差异可能很大，报告里必须写 `method`（`stream-median(n/N)`）。

### 实测参考（2026-12-11，49 个 deepseek-flash 模型）

- 45 / 49 可用；4 个不可用原因都是账号/套餐/上游：403 套餐不含、502 上游、400 积分不足、401 上游鉴权失败。
- TK/S 中位 248.21，范围 34.36（`auto/deepseek-v4-flash-0731`）～ 853.96（`cursor/deepseek-v41-flash-1017`）。
- tokenizer：37 个模型命中主群 `49/53/62/83`；3 个为 `48/52/61/83`（差 1，复测一致）；4 个明显离群（`eazydata` ×2、`loomy`、`meituan`）；`doubao/deepseek-v4-1-flash` 全部 `unstable`（多宿主）。

---

## 5. 重复监控（判断是否随机切换）

脚本：`scripts/modelprint-watch.mjs`

```bash
node scripts/modelprint-watch.mjs --model loomy/deepseek-v4.1-flash-1017 \
  --rounds 40 --interval 4000 --probe-concurrency 5 --key $KEY \
  --out C:/code/pigman18/_modelprint_watch/loomy
```

- 每轮：一次 identity 调用（记录 id / reported model / 耗时）+ 5 个 tokenizer 组探针并发
- 每个探针内部仍是"同一文本两次 + 单字符基线"，两次不一致会报 `unstable`
- 输出 `rounds.jsonl`、`summary.json`、`summary.md`

**实测（2026-12-11，loomy）**：40 轮、约 600 次调用、200 次探针执行：40/40 全是 `56/52/73/102`，`template-offset` 40/40 `+21`，`unstable` 0/200。→ 该窗口内没有随机切换。
注意：loomy 的 tokenizer 值本身是网关伪影（见第 3 节），所以这只能证明"网关计数稳定"，不能证明"底层模型稳定"。

---

## 6. 推理链探针（目前最有效的模型层判据）

脚本：`scripts/modelprint-reasoning.mjs` + `scripts/modelprint-reasoning-analyze.mjs`

```bash
node scripts/modelprint-reasoning.mjs --key $KEY \
  --models "loomy/spark-x2.6,loomy/deepseek-v4.1-flash-1017,auto/deepseek-v4-flash" \
  --samples 2 --lanes 4 --max-tokens 3000 --out <dir>
node scripts/modelprint-reasoning-analyze.mjs --in <dir>/reasoning.json
```

### 6.1 为什么用它

- 前面的 tokenizer/身份题/文风 n-gram 在 loomy 上都失效或噪声过大（见第 7 节）。
- 推理链（`reasoning_content`）比最终措辞更少受 system 模板影响。
- 不同模型家族在**推理语言、推理长度、口头禅、错误题目集合**上有稳定差异。

### 6.2 题目与指标

- 20 道带标准答案的题：数 r、1–100 中数字 7 出现次数、乘法、时钟、逻辑、浮点、排列、年龄、质数、概率、音节、日期、字符串、比例、汉字笔画、数列、布尔、排序、分割、十六进制。
- 指标：`reasoning_cjk_ratio`（中文字符占比中位）、`reasoning_tokens` 中位、`等一下` / `对吧` / `不对` / `Let me` / `Wait` 出现率、答错题集合、推理链 trigram 相似度。

### 6.3 实测结果（2026-12-14，loomy vs 主群）

| 模型 | 中文占比 | rtok中位 | 等一下 | 对吧 | 不对 | Let me | 答对 |
|---|---|---|---|---|---|---|---|
| loomy/spark-x2.6 | 57% | 144.5 | 25% | 28% | 20% | 0% | 20/20 |
| loomy/deepseek-v4.1-flash-1017 | 57% | 118.5 | 15% | 35% | 15% | 0% | 19/20 |
| loomy/GLM-5.3-Flash | 57% | 125 | 13% | 23% | 10% | 0% | 20/20 |
| loomy/qwen3.8-flash | 56% | 137 | 23% | 20% | 20% | 0% | 19/20 |
| loomy/Hy4-Flash | 58% | 127 | 15% | 35% | 20% | 0% | 20/20 |
| loomy/auto | 59% | 121.5 | 20% | 20% | 20% | 0% | 19/20 |
| auto/deepseek-v4-flash | 0% | 60 | 0% | 0% | 0% | 0% | 20/20 |
| auto/glm-5.3-flash | 0% | 64 | 0% | 0% | 0% | 28% | 20/20 |
| auto/qwen3.8-flash | 6% | 82 | 0% | 0% | 5% | 0% | 20/20 |

推理链 trigram 相似度：loomy 内部 2–3%，`auto/deepseek-v4-flash ↔ auto/qwen3.8-flash` 13%，loomy 与主群之间 0%。

**结论**：loomy 六个模型推理风格高度同质（中文 56–59%、rtok 118–145、口头禅 13–35%），与主群 DeepSeek（英文/短）明显不同。这是 2026-12-14 能拿到的最有力证据。它支持"loomy 多个模型名路由到同一后端"，但仍不能证明后端就是 spark-x2.6（见第 10 节）。

### 6.4 实测结果（2026-12-15，opencode 1214 / krow）

| 模型 | 中文占比 | rtok中位 | 等一下 | 答对 |
|---|---|---|---|---|
| group/auto-deepseek-flash | 43% | 42.5 | 0% | 20/20 |
| opencode-go/deepseek-v4.1-flash | 33% | 41.5 | 0% | 20/20 |
| krowork/krow-model-n | 25% | 35 | 0% | 20/20 |
| auto/deepseek-v4.1-flash（参考） | 0%（中位，实际中英混用） | 36.5 | 0% | 20/20 |

→ 这三家都是短推理、中英混用、无口头禅、20/20，与 loomy 形态完全不同，与主群 DeepSeek 一致。

---

## 7. 已实测失效或不可靠的方法（别再重复踩坑）

| 方法 | 脚本 | 实测结果 | 为什么失效 |
|---|---|---|---|
| 身份题「你是什么模型」 | `modelprint-repeat.mjs` | 6 个 loomy 模型全自称讯飞星火；但 `auto/glm-5.3-flash` 也自称星火、`auto/deepseek-v4-flash` 自称 Claude、`workbuddy-ai/...` 自称 DeepSeek | 回答由网关 system 模板决定，与权重无关 |
| 25 道短答题一致率 | `modelprint-similarity.mjs` | 所有模型 92%+ 一致（最高 100%） | 题目太简单，无区分度 |
| 逐字前缀重合 | `modelprint-outputdiff.mjs` / `modelprint-style.mjs` | 同模型自身重测前缀重合仅 3.7–8.8% | `temperature=0` 在本端点也不确定 |
| bigram / trigram Jaccard | `modelprint-style-analyze.mjs` / `modelprint-trigram.mjs` | 自身基线 7.6–20.9%，跨模型比值 0.38–1.39 | 噪声与信号同量级 |
| 逐对专属短语、自身基线、池对齐 | `modelprint-pairphrases.mjs` / `modelprint-selfbaseline.mjs` / `modelprint-poolcompare.mjs` | 各对比值无法区分 | 同一原因；采样噪声过大 |
| 聚合文风（句长/标点/四字格） | `modelprint-stylometry.mjs` | loomy 内部互为最近邻但距离 1.60–2.12，无法给出结论 | 样本量小 + 模板影响 |
| 输出确定性对比 | `modelprint-routecheck.mjs` | 短答 3 题 exact，其余 4 different；自身重测也变 | 不是可复现判据 |
| `modelprint-watch.mjs` 的 tokenizer 值 | | loomy 40 轮稳定 | 稳定的是网关计数，不是模型 |
| 模型列表里的 `owned_by` / `max_output_tokens` | /v1/models | 声明值 | 只是元数据，不是实测指纹 |

---

## 8. 判读流程（SOP）

1. **列模型**：`/v1/models` + magpie `providers.json` / `group-history.json`，搞清楚模型 id、provider、路由组成员。
2. **验探针**：同一端点上找"已知不同"的对照模型，确认 tokenizer 探针有区分度。若同网关不同家族模型 tokenizer 全相同 → 该网关 tokenizer 探针作废。
3. **跑 14 项探针**：`modelprint-local.mjs`。只看模型层的 tok 四项；其余用来看网关层。
4. **跑推理链探针**：`modelprint-reasoning.mjs` + analyze。看推理语言、rtok、口头禅、错误集合、trigram 相似度。
5. **需要时重复采样**：`modelprint-watch.mjs`（看是否随机切换）、`modelprint-stats.mjs` + `modelprint-tps-stream.mjs`（可用性/TK-S）。
6. **结论写法**：写清"哪个判据 + 什么实测值 + 对照组 + 局限"。tokenizer 相同只能说明同家族；tokenizer 不同是强证据但非权重证明；推理链同质是强证据但不是身份证明。

---

## 9. 本轮关键实测结论（供以后对照）

### 9.1 2026-12-11 ～ 12-14：loomy

- loomy 网关自己算 prompt_tokens（6 个不同家族全部 `56/52/73/102`，template `+21`）→ tokenizer 探针失效。
- 3 天后（12-14）推理链：loomy 6 个模型中文占比 56–59%、rtok 中位 118–145、口头禅 13–35%、20 题错在 `r-cn-count`（赢的笔画数）和 `r-count2`（1–100 中 7 的出现次数）；主群 DeepSeek/GLM 是英文短推理、rtok 60–64、无口头禅、20/20 全对。
- 12-14 的 tokenizer 复测里 loomy 仍是 `56/52/73/102`，与 12-11 一致。
- **不能证明**"loomy 底层就是 spark-x2.6"：没有能直接读取权重的手段；当时做的身份题、文风、短答、逐字对比均无区分力。

### 9.2 2026-12-15：opencode 1214 / krow

- `group/auto-deepseek-flash`（DeepSeek V4.1 Flash 1214 路由组）成员：raccoon（400 积分不足）+ opencode-go/deepseek-v4.1-flash（可用）。
- `opencode-go/deepseek-v4.1-flash`、`krowork/krow-model-n`、`group/auto-deepseek-flash` 的 tokenizer 全部 `49/53/62/83`（与主群参考 4/4 一致），template-offset `+31`（主群参考 `+12`）。
- 推理链：三者 20/20 全对、rtok 中位 35–42.5、无口头禅，与主群 DeepSeek 一致，与 loomy 形态不同。

### 9.3 2026-12-19：raccoon 1017/1214 + marvis 三槽位

本轮只通过本机网关 `http://127.0.0.1:3425/v1` 测试，未直接打上游；Marvis 模型使用
`--lanes 1 --delay 4000/5000` 顺序节流，**全程未触发 4100404/risk_blocked**。
目标模型：`raccoon/sn-deepseek-v4-1-flash-1017`、`raccoon/sn-deepseek-v4-1-flash-1214`、
`marvis/deepseek-v4.1-flash-external`、`marvis/deepseek-v4.1-flash-official`、
`marvis/deepseek-v4-flash-volcengine`。

| 模型 | tok-en/zh/code/emoji | template-offset | err-maxtokens | finish-vocab | 推理链 |
|---|---|---|---|---|---|
| raccoon 1017 | 49/53/62/83 | +5 | router-validated | stop · length | 无 reasoning_content；答对 19/20（错 r-mix） |
| raccoon 1214 | 49/53/62/83 | +5 | router-validated | 429（限流，未取到） | 无 reasoning_content；答对 20/20 |
| marvis external | 49/53/62/83 | +31 | accepted 10^9（silently capped） | stop · length | 中文占比 0%，rtok 中位 38，20/20 |
| marvis official | 49/53/62/83 | +31 | router-validated | stop · length | 中文占比 41%，rtok 中位 45，20/20 |
| marvis volcengine | 49/53/62/83 | +84 | accepted 10^9（silently capped） | stop · stop | 中文占比 3%，rtok 中位 65.5，20/20，Wait 5% |
| opencode 1214（参照） | 49/53/62/83 | +31 | router-validated | stop · length | 中文占比 6%（12-15 参考 33%），rtok 中位 41.5，19/20（错 r-cn-count），无口头禅；net-headerdna `id:chatcmpl-cac` |

同时间同网关对照（验证 tokenizer 探针仍有区分度）：`raccoon/sn-glm-5-3-flash` = 47/56/unstable/90；
`marvis/hy4` = 48/49/63/82。五个目标模型四项 tokenizer 完全一致（均为 DeepSeek 分词器家族），
但**不能证明权重相同**。

判读（限本轮窗口、每模型仅 1 次 reasoning 采样）：

- raccoon 1017 与 1214：tokenizer、template-offset（+5）一致；两端均不返回 `reasoning_content`，
  推理链判据不适用；仅能从最终答案看 1017 错 1 题（r-mix）、1214 全对，无更强同源证据。
- marvis external：推理语言/长度（0% 中文、rtok 38）与 2026-12-15 主群 DeepSeek 参考（0%、36.5）
  一致，明显不同于 loomy 形态（56–59%、118–145）。
- marvis official：推理中文占比 41%、rtok 45，更接近 2026-12-15 的 1214 组参考（43%、42.5），
  与 external（0%、38）不同；单项采样，只能作为“可能不同检查点/路由”的线索，不能当作权重证明。
- marvis volcengine：template +84、finish `stop · stop`、rtok 65.5（更长、Wait 5%），
  与 external/official 的 template +31、`stop · length` 明显不同，提示不同上游/网关或检查点；
  槽位名为 `deepseek-v4-flash-*`，不应当作 V4.1 Flash 的同一权重。
- opencode 1214 参照（2026-12-19 采样）：tokenizer 与五个目标一致，template +31，err-maxtokens
  router-validated，finish `stop · length`，net-headerdna `id:chatcmpl-cac`；reasoning 中文占比 6%
  （12-15 参考 33%，单次波动），rtok 中位 41.5（与 12-15 的 41.5 一致），19/20（错 r-cn-count）。
  Marvis official 的 template +31、rtok 45、router-validated、finish `stop · length` 与它较接近，
  但中文占比 41% vs 6%、net-headerdna 前缀不同；external 是 rtok 38/中文 0% 且 err-maxtokens
  accepted 10^9。**单轮证据不足以确认 official=1214**，需要多次 reasoning 采样复核。
- 这些差异属于网关/路由/检查点线索；tokenizer 一致只能证明同分词器家族，推理链差异需要更多采样复核。

视觉直连实测（2026-12-19，绕开本地网关，经插件 `llmHeaders()` 直连 `BASE_V1`）：

- `deepseek-v4.1-flash-external`：HTTP 200，精确返回 `VISION-7F3A-92`，prompt_tokens=240（含图片），1.66s。
- `deepseek-v4.1-flash-official`：HTTP 200，精确返回 `VISION-7F3A-92`，prompt_tokens=240（含图片），5.8s。
- `deepseek-v4-flash-volcengine`：直连请求 300s 超时；经本地网关的对照请求里模型收到的是
  `<image_base64>` 截断文本占位，返回“无法识别”（reasoning_tokens=28910），判定不能直接识图；
  插件按纯文本槽位处理（不支持图片，不做视觉桥接）。
- 直连测试期间未出现 4100404/risk_blocked。

原始结果：`C:/code/pigman18/_modelprint_compare/run-20261219/`（含各模型 summary、reasoning.json、
reasoning-all 分析）；直连结果：`C:/code/pigman18/_modelprint_compare/direct-marvis-vision-20261219.jsonl` 等。

### 9.4 2026-12-20：marvis official 复测 + loomy 1214 / imodel 1017

环境与风控：
- 12-20 当天 marvis 已高强度使用：截至开测前 972 次 200、27 次 503 ECONNRESET、0 次 403/4100404；
  06:19 最后一批 ECONNRESET 后静置约 38 分钟才开测；`magpie-marvis-cooldown.json` 的 `devices` 为空。
- 全部经本机网关 `http://127.0.0.1:3425/v1`，`--lanes 1 --delay 5000`，14 项探针（默认不含 cap）。

**marvis/deepseek-v4.1-flash-official**（06:58–07:02）：
- 与 12-19 报告逐项一致：`49/53/62/83`、template `+31`、err-maxtokens `router-validated`、
  err-code-family `no upstream error`、finish `stop · length`、net-headerdna `id:chatcmpl-`。
- 本轮请求记录 26×200、2×503 ECONNRESET（长输出时上游断开，探针重试后成功）、1×400 invalid parameter；
  26 次 200 的 `served` 全是 `deepseek-v4.1-flash-official`；无 403/4100404，冷却文件仍为空。
- 因中途出现 2 次 ECONNRESET，本轮没有继续测 external / volcengine。

**loomy（magpie 的另一个供应商；marvis 槽位与客户端里没有 loomy）**（07:15–07:23）：
- `loomy/deepseek-v4.1-flash-1214` 与 `loomy/imodel/deepseek-v4.1-flash-1017` 的 14 项结果完全相同：
  tokenizer `56/52/73/102`、template `+21`、err-maxtokens `accepted 10^9 (silently capped)`、
  err-code-family `no upstream error`、finish `stop · length`、net-headerdna `id:chatcmpl-cht`。
- 与 12-11 记的 loomy 6 模型同一组 tokenizer/template 值一致（loomy 网关自算 usage 的伪影，不能用来判底层模型）；
  本轮两项都无法区分 1214 与 1017 的底层权重，只能说明该网关的包装指纹未变。
- 期间 1214：27×200 + 1×429；imodel/1017：27×200 + 6×429（Loomy 上游 `模型服务当前繁忙` rate_limit_error）；
  未触发 Marvis 冷却/4100404。因已出现多次 429，没有继续测其余 loomy 文本模型。

**loomy 推理链**（07:27–07:41，`modelprint-reasoning.mjs`，20 题 ×1 次，`--lanes 1 --delay 3000`）：

| 模型 | 中文占比 | rtok中位 | 等一下 | 对吧 | 不对 | Wait | 答对 | 错题 |
|---|---|---|---|---|---|---|---|---|
| loomy/deepseek-v4.1-flash-1214 | 57% | 128 | 15% | 30% | 20% | 0% | 18/20 | r-age, r-cn-count |
| loomy/imodel/deepseek-v4.1-flash-1017 | 58% | 145 | 20% | 30% | 15% | 0% | 19/20 | r-cn-count |

- 两者推理 trigram 相似度 3%，与 12-14 loomy 内部基线（2–3%）一致；形态仍在 12-14 loomy 群
  （中文 56–59%、rtok 118–145、口头禅 13–35%）范围内，明显不同于 opencode 1214（中文 6%、rtok 41.5、
  无口头禅）与 marvis official（中文 41%、rtok 45）。
- 采集期间两模型各有 20×200，1214 另 2×429、imodel/1017 另 1×429 + 1×502 + 2×499（重试后完成）；
  未触发 Marvis 冷却/4100404。
- 结论：loomy 的 1214 名称并未表现出主群 1214 的推理形态；仍只能确认它和 loomy 1017 在同一网关风格群，
  不能证明底层权重相同。

结果文件：`C:/code/pigman18/_modelprint_compare/run-20261220/`（`marvis-official`、`loomy-1214`、
`loomy-imodel-1017`、`loomy-reasoning-1214`、`loomy-reasoning-imodel-1017`、`loomy-reasoning-all` 及对应 `.log`）。

### 9.5 2026-12-25：客户端升级到 1.60.3800.108 后的 marvis official 复测

环境变化（本机自动升级，2026-12-25 19:06–19:14）：
- `Application` 主程序/win32-native 组件：`1.60.3800.92` / `1.60.3800.795` → **`1.60.3800.108` / `1.60.3800.813`**；旧版本目录已删除。
- `agent-bridge`：`0.2.209.1774ffaa` → `0.4.2.7d7f3cec`；`OfflinePack` 更新到 `20261221121119`。
- `MarvisAgent.exe`（1.60.3800.870）、`MarvisHost.exe`（1.60.3800.89）、`MarvisKnowledgebase.exe`（1.60.3800.53）未变。

模型列表：
- magpie 网关 `GET /v1/models` 的 marvis 模型仍是原来的 8 个槽位（官方/外部 DeepSeek V4.1 Flash、auto、volcengine、hy4、hy4-flash、HY-Vision-2.0-instruct、qwen3-vision），
  没有新增槽位；模型注册表来源的 `MarvisAgent` 配置未随本次客户端更新变化。

**marvis/deepseek-v4.1-flash-official**（14 项默认探针，`--lanes 1 --delay 5000`，176 秒，无 4100404）：
- tokenizer 仍是 `49/53/62/83`，template `+31 (delta 7)`，err-temperature `accepts 2.0 (ceiling >= 2)`，
  err-code-family `no upstream error (accepts 2.0)`，finish `stop · length`，lp-geometry `logprobs-unsupported`，
  net-region/genrecord/pathsplit 与之前相同。
- **变化：`err-maxtokens` 从 `router-validated (no upstream signal)` 变为 `accepted 10^9 (silently capped)`**
  （上游不再拒绝超大 `max_tokens`，改为接受并静默截断）；`net-headerdna` 为 `id:chatcmpl-`（与 12-20 相同，
  12-22 的 `id:chatcmpl-b` 只是响应 id 后缀随机字符）。
- 与 12-22 报告逐项对比 12/14 一致；与 12-20 对比 13/14 一致。
- 与公开指纹库（10 项可比较）最高匹配 `deepseek/deepseek-v4-flash @ SiliconFlow` 从 6/10 降为 **5/10**
  （tokenizer 四项仍相同，`err-maxtokens` 不再一致，模板偏移仍 +31 vs +5）。

结果文件：`C:/code/pigman18/_modelprint_compare/run-20261225/marvis-official/marvis-deepseek-v4.1-flash-official.json`。

### 9.6 2026-12-27：官方 main-auto → router → external

- 本次通过官方客户端抓包（51 条 `/v1/chat/completions`）：
  - 主对话请求 `model=main-auto`，响应头 `Marvis-Actual-Model=deepseek-v4.1-flash-router`，
    SSE body 的 `model=deepseek-v4.1-flash-external`。
  - 记忆/辅助请求出现 `deepseek-v4-pro-external`、`memory-episode-content`、
    `memory-episode-filing`、`conversation_title_model`；子 Agent 出现
    `app-auto` / `file-auto` / `browser-auto` / `computer-auto` / `hy3-preview-agent-real`。
  - 官方 `/v3/marvis_get_config` 的公开 `model_show_desc` 仅写
    “Hy4.1 flash、Deepseek V4.1 flash”；`model_config` 的 `model.action.list`
    当前返回 `models: []`，不暴露这些内部 ID。
- 与历史指纹的关系：
  - 12-19/12-20 的 `marvis/deepseek-v4.1-flash-official` 为 `err-maxtokens=router-validated`，
    推理中文占比约 41%、rtok 中位 45，曾作为“可能接近 1214”的线索。
  - 12-25 同一槽位变为 `err-maxtokens=accepted 10^9 (silently capped)`；这与历史
    `deepseek-v4.1-flash-external` 的指纹特征一致，说明 official 的行为已经向 external 靠拢。
- **当前判断（待复核）**：`deepseek-v4.1-flash-router` 更像上游路由层，不是独立权重；
  官方主对话已由 `main-auto → router → external` 承接，旧 `official` 直接槽位可能被并入
  router/external 池。`1017` / `1214` 是检查点/路由标签，不是 router 本身的模型 ID；
  直接测 official 得到 1017 而不是 1214，与“落点变为 external 池”一致。
- **未验证/混淆项**：12-25 测 official 时插件仍发送旧的 `clientVersion=1.60.3800.108`、
  `osVersion=Windows-10-10.0.26200` 和 504 字符 local uskey；12-27 已修
  `clientVersion` / `osVersion`，但尚未在冷却结束后对 `official` / `external` / `main-auto`
  各做一次对照。因此“router 替代 official”目前是高概率判断，不是已证明的权重结论。
- 下一步（需避开 4100404 冷却）：同一账号、同一时间窗口分别请求 `deepseek-v4.1-flash-official`、
  `deepseek-v4.1-flash-external`、`main-auto` / `deepseek-v4.1-flash-router`，比较
  `Marvis-Actual-Model`、`Marvis-Routed-Model` 和 14 项 modelprint 指纹。

### 9.7 2026-12-27：纯 JS 524 后的模型 ID 探测

环境：magpie 插件已切到 `MARVIS_USKEY_MODE=offline`；直接探测使用官方客户端抓包中的
`main-auto` / `Marvis-Scene=agent_chat` / 524 uskey 那一组请求头（2026-12-27 17:14:48）
作为账号来源（openid / accessToken / guid / qimei36），由插件 `llmHeaders()` 为每个候选模型
重新生成 busInfo + 纯 JS 524 uskey。串行请求、间隔 5 秒，未出现 `4100404`。

| 请求 model | HTTP | Marvis-Actual-Model | 响应体 model | 结论 |
|---|---:|---|---|---|
| `deepseek-v4-pro-external` | 200 | `deepseek-v4.1-flash-router` | `deepseek-v4.1-flash-h20` | 客户端真实槽位；路由到 h20 |
| `deepseek-v4.1-flash-h20` | 200 | `deepseek-v4.1-flash-h20` | `deepseek-v4.1-flash-h20` | **新的可显式请求模型** |
| `hy3-preview-agent-real` | 200 | `hy4-flash` | `hy4-flash` | Agent 槽位，落点 hy4-flash |
| `venus-vision-llm` | 200 | `server:279790` | `server:279790` | 已知视觉槽位 |
| `qwen-finetune-Dpo-router-1112` | 200 | `server:290773` | `default` | **新的可显式请求路由模型** |
| `server:290773` | 400 | — | — | 不能作为请求 slot 直接请求（4130001） |
| `deepseek-v4-pro-202606` | 400 | — | — | 已下线 / 不可用（4130001） |
| `deepseek-v4-flash-ga-260731` | 400 | — | — | 已下线 / 不可用（4130001） |
| `app-auto` | 0 | — | — | `fetch failed`，本次未验证 |

本地 magpie 网关（插件账号 + offline 524）请求 `marvis/auto`：HTTP 200，插件日志
`[marvis-served] actual=server:290773 routedModel=qwen-finetune-Dpo-router-1112 routed=true level=2`
（2026-12-27 20:03:34）。即本地 `auto` 本次落在 `server:290773`，routed model 为
`qwen-finetune-Dpo-router-1112`。

结论：
- 新增确认可显式请求：`deepseek-v4.1-flash-h20`、`qwen-finetune-Dpo-router-1112`；
  `deepseek-v4-pro-external` 是客户端真实槽位，落点可为 router / h20 / hy4-flash / volcengine。
- `server:290773` 是内部实际模型，不能直接作为请求 slot；`qwen-finetune-Dpo-router-1112`
  可以请求并落到它。
- 以上只是“可请求”与本次落点；2026-12-27 已把 `deepseek-v4-pro-external` 与
  `deepseek-v4.1-flash-h20` 加入插件模型表（11 条），并补充实测两者都支持图片与工具调用。

### 9.8 2026-12-27：槽位模型 14 项指纹（客户端头 + offline 524）

条件：magpie 保持 `MARVIS_USKEY_MODE=offline`；直连 `BASE_V1`，账号字段来自官方客户端抓包
（`main-auto` / `agent_chat` / 524 请求头），每个探针由插件 `llmHeaders()` 重新生成
busInfo + 纯 JS 524 uskey。1 lane、每个上游请求前 5 秒，单模型跑 14 项（跳过 cap）；
全程未出现 `4100404`。原始结果：
`C:/code/pigman18/_modelprint_compare/run-20261227/`（`summary.md` + 每模型 JSON）。

| 模型 | tok en/zh/code/emoji | template | err-maxtokens | lp-geometry |
|---|---|---|---|---|
| `deepseek-v4.1-flash-official` | 49/53/62/83 | +31 | accepted 10^9 | δ=0.14 span=0.25 |
| `deepseek-v4.1-flash-external` | 49/53/62/83 | +31 | accepted 10^9 | δ=0.30 span=0.23 |
| `deepseek-v4.1-flash-router` | 49/53/62/83 | +31 | accepted 10^9 | δ=0.40 span=0.19 |
| `main-auto` | 49/31/62/72 | +31 | router-validated | logprobs-unsupported |
| `deepseek-v4-flash-volcengine` | 49/53/62/83 | +84 | accepted 10^9 | δ=0.26 span=0.37 |
| `hy4` | 48/49/63/82 | +22 | accepted 10^9 | logprobs-unsupported |
| `hy4-flash` | 48/49/63/82 | +22 | accepted 10^9 | logprobs-unsupported |
| `hunyuan-turbos-vision` | 47/50/62/90 | +5 | accepted 10^9 | logprobs-unsupported |
| `venus-vision-llm` | 47/51/63/92 | +13 | router-validated | δ=0.68 span=0.86 |
| `deepseek-v4.1-flash-h20` | 49/53/62/83 | **+5** | **router-validated** | δ=0.47 span=0.21 |
| `deepseek-v4-pro-external` | 49/53/62/83 | **+5** | **router-validated** | δ=0.60 span=0.24 |
| `qwen-finetune-Dpo-router-1112` | 47/51/63/92 | +11 | router-validated | logprobs-unsupported |
| `hy3-preview-agent-real` | 48/49/63/82 | +25 | accepted 10^9 | logprobs-unsupported |

判读（单轮、每探针 1 次采样，只能作线索）：

- **DeepSeek 家族分成两组**：`official` / `external` / `router` 都是 template `+31` +
  `accepted 10^9`；`h20` / `pro-external` 都是 template `+5` + `router-validated`。
  同一组内（official/external/router 或 h20/pro）只差 lp-geometry 的 δ 与响应头，
  单次采样不足以区分权重；组间差异才是稳定的。
  后者的 tokenizer 四项与本地 raccoon 1017/1214 记录相同、template 也同为 `+5`，但
  err-code-family / logprobs 与那些记录不一致，**不能据此认定同权重**；只能确认它们与当前
  official/external 池不同。注意：公开 `DeepSeek-V4.1-Flash-1017` 与 `-1214` 的
  tokenizer/config 文件指纹本身是相同的（见 9.9），不能拿这些服务端探针值去反推公开权重。
- `official` 本轮与 12-19 的 `external` 行为一致（`+31` / `accepted 10^9`），而 12-19 的
  `official` 曾是 `+31` / `router-validated`；与 9.6 “official 向 external 池靠拢”一致。
  本轮三个 DeepSeek 槽位的 logprobs 都变成可返回（δ 0.14/0.30/0.40），此前多为 unsupported，
  这是端点/包装能力变化，不等于权重变化。
- `main-auto` 单轮内 tokenizer 出现 `49/31/62/72` 混合值，直接证明它按请求动态路由到不同模型；
  **不能把 main-auto 的 14 项当成单一模型指纹**。
- Hunyuan 家族：`hy4` / `hy4-flash` 均为 `48/49/63/82` + `+22`；`hy3-preview-agent-real`
  tokenizer 相同但 template `+25`；`hunyuan-turbos-vision` 是另一组 `47/50/62/90` + `+5`。
- Qwen/视觉：`venus-vision-llm` 与 `qwen-finetune-Dpo-router-1112` 的 tokenizer 都是
  `47/51/63/92`，但 template 分别是 `+13` / `+11`，且 venus 的 logprobs 可返回、qwen-finetune
  为 unsupported；两者是同一分词器家族下的不同部署。
- `deepseek-v4-flash-volcengine` 本轮 13/14 可用（缺 net-pathsplit），template `+84`、
  finish `stop`，与 12-19 的 `+84` / `stop · stop` 一致，和 V4.1 Flash 的 `+31` / `+5` 明显不同。
- 缺失项（network error / 500 / logprobs 0）均是本次端点行为，不是“模型不存在”；
  `hy4-flash`、`main-auto`、`router` 等有 1–3 项缺失，判读时按“未测到”处理。

### 9.9 2026-12-27 全网核对：公开 1017/1214 的文件指纹

起因：9.3/9.4 记录了 raccoon / opencode / loomy 的 `1214` / `1017` 服务端探针值，容易被误读成
“公开 DeepSeek-V4.1-Flash 1017/1214 的指纹”。核对后需要把两者分开：

- Hugging Face 上 `deepseek-ai/DeepSeek-V4.1-Flash-1017` 与
  `deepseek-ai/DeepSeek-V4.1-Flash-1214` 两个仓库都存在；本次直接下载两个仓库的
  `tokenizer.json` 和 `config.json` 计算 MD5，结果**两版完全相同**：
  - `tokenizer.json`：`8a8245dc7f6c6bfcb0684a4be4e17217`（6,367,257 字节，BPE，1,283 个 added tokens）
  - `config.json`：`e1e4964ca281289b9bc74de57a7ebcf5`（3,311 字节）
  - 两份 config 的 `architectures=DeepseekV41ForCausalLM`、`model_type=deepseek_v41`，
    `text_config`：vocab 129,280 / 40 层 / hidden 5,120 / 64 heads；`vision_config` 32 层 / 1,024。
- 进一步用 Hugging Face 的 tree API 比较文件哈希（未下载 510 GB 权重）：
  - `tokenizer.json` / `config.json` / `tokenizer_config.json` 的 git blob OID 两版相同；
  - `chat_template.jinja` **不同**（1017 `35b5c611…`，1214 `5498381d…`）；
  - 48 个 `*.safetensors` **全部 48 个哈希都不同**（0/48 相同）。
  即 tokenizer/config 相同，权重和 chat template 不同。
- DeepSeek 官方更新页确认：`DeepSeek-V4.1-Flash-1214` 是 1017 的迭代版，官方网页/APP/API 的
  `deepseek-flash` 已切到 1214，并列出 Terminal Bench、SWE-sweep、OSWorld 等提升；未提 tokenizer 变化。
- `KaranocaVe/magpie-fingerprint` 是 Magpie 内的 UI 包装；实际指纹数据来自
  `Ikaleio/lm-detector`（现重定向到 `Ikaleio/dubias`）的 `lmfpd` 参考库。后者是**数字指纹**：
  36 条固定挑战、每条让模型写约 300 个 1–355 的整数，抽出 429 维特征，参考库 90 个模型。
  `data/unified_reference.jsonl` 里确有 `deepseek-v4.1-flash-1017` 与 `-1214` 两个批次，但：
  - 1017 批次（2026-10-17）请求的 model 是 `deepseek/deepseek-v4.1-flash`，
    36/36 条 `response_model` 也是 `deepseek/deepseek-v4.1-flash`；
  - 1214 批次（2026-12-14）请求的 model 是 `deepseek/deepseek-v4.1-flash-1017`，
    36/36 条 `response_model` 也是 `deepseek/deepseek-v4.1-flash-1017`。
  即参考库里的“1214”批次**没有被 provider 确认为 1214**，实际样本报告的是 1017；
  用该库自评会得到 1214 概率≈1，但这是“用同一批样本训练再自评”的循环，不是独立证据。
- `unclecode/modelprint` 仓库的 `fingerprints/index.json` 目前不包含 1017/1214；
  其 `deepseek/deepseek-v4-flash`（SiliconFlow pinned）记录才是 `49/53/62/83`、template `+5`/`+84`
  等服务端值（受 provider 模板影响）。
- 结论：
  - **公开 1017/1214 的 tokenizer/config 文件指纹相同**；差异在权重（48/48 safetensors 哈希不同）
    与 `chat_template.jinja`，以及官方 1214 更新说明中的能力/训练变化。
  - 9.3/9.4 的 raccoon/opencode/loomy 1214/1017 数值是**对应网关的服务端探针指纹**，不是
    “公开权重指纹”；其中 loomy 的 `56/52/73/102` 已明确是网关自算 usage 的伪影。
  - `lm-detector` 的数字指纹批次虽然把 1017/1214 分成两类，但 1214 批次实际请求/回报的都是 1017，
    不能当作可信的 1214 指纹。
  - 不能用 `49/53/62/83`、`+5`、`56/52/73/102` 或 lm-detector 的 1214 类把某个端点认定为
    公开 1017 或 1214；判定权重版本只能靠权重文件哈希或受控的行为评测。

来源：Hugging Face 两个模型仓库（API/raw 文件与 tree 哈希）、DeepSeek 官方更新页、
`unclecode/modelprint` 仓库 README 与 `fingerprints/`、`KaranocaVe/magpie-fingerprint`、
`Ikaleio/dubias`（原 `lm-detector`）的 `data/unified_reference.jsonl` 与 `data/unified_bank.json`。

### 9.10 2026-12-27：网关上 volcengine / loomy 的 1214 模型指纹

经本机 magpie 网关 `http://127.0.0.1:3425/v1` 串行跑 14 项（`--lanes 1 --delay 5000`），
两个模型均 14/14 有值：

| probe | volcengine/deepseek-v4.1-flash-1214 | loomy/deepseek-v4.1-flash-1214 |
|---|---|---|
| tok en/zh/code/emoji | 49/53/62/83 | 49/53/62/83 |
| template-offset | +31 (delta 7) | +31 (delta 7) |
| err-temperature | accepts 2.0 | accepts 2.0 |
| err-maxtokens | accepted 10^9 | accepted 10^9 |
| err-code-family | no upstream error | no upstream error |
| finish-vocab | stop · length | stop · length |
| net-region | no-router-metadata | no-router-metadata |
| net-genrecord | no-generation-ledger | no-generation-ledger |
| net-headerdna | xreq:… | id:chatcmpl-as-tc |
| net-pathsplit | no-upstream-reject-path | no-upstream-reject-path |
| lp-geometry | δ=0.46 · span=0.31 · k=10 | logprobs-unsupported |

判读：

- 两者都是 `49/53/62/83` + template `+31` + `accepted 10^9`，与 marvis 当前
  `official` / `external` / `router` 的 serving 指纹组一致，不是 h20 / pro-external 的
  `+5` / `router-validated` 组。
- loomy 本次数值（`49/53/62/83`、`+31`、`accepted 10^9`）与 2026-12-20 记录的 loomy 1214
  （`56/52/73/102`、`+21`）明显不同：loomy 的渠道/包装在这段时间发生了变化，旧记录不能当当前指纹。
- 这些仍是**服务端探针值**，只能说明“DeepSeek V4.1 Flash 家族 + 哪类 serving 包装”，
  不能证明权重就是公开 1017 或 1214。
- 结果目录：`C:/code/pigman18/_modelprint_compare/run-20261227-gateway/`（`summary.md` 与两模型 JSON）。

### 9.11 2026-12-27：网关复测 marvis official / external / router

经本机 magpie 网关（offline 524 + 插件账号）串行 14 项，`--lanes 1 --delay 5000`：

| probe | marvis/official | marvis/external | marvis/router |
|---|---|---|---|
| tok en/zh/code/emoji | 49/53/62/83 | 49/53/62/83 | 49/53/62/83 |
| template-offset | +31 | +31 | **+5** |
| err-temperature | accepts 2.0 | accepts 2.0 | accepts 2.0 |
| err-maxtokens | accepted 10^9 | accepted 10^9 | **router-validated** |
| err-code-family | no upstream error | no upstream error | no upstream error |
| finish-vocab | stop · length | stop · length | stop · length |
| net-region / genrecord / headerdna | 无 / 无 / `id:chatcmpl-` | 同左 | 同左 |
| net-pathsplit | no-upstream-reject-path | same | same |
| lp-geometry | logprobs-unsupported | logprobs-unsupported | logprobs-unsupported |

对比 9.8 的直连结果（客户端账号头 + offline 524）：

- 网关 `official` / `external` 的 14 项**完全相同**（`+31` / `accepted 10^9` / lp unsupported）；
  9.8 直连时两者是 `+31` / `accepted 10^9` 但 lp 可返回（δ=0.14 / 0.30）。
- 网关 `router` 变成 `+5` / `router-validated` / lp unsupported；9.8 直连时是
  `+31` / `accepted 10^9` / lp 可返回（δ=0.40）。
- 结论：同一 slot 在“网关插件账号”和“客户端账号直连”下拿到的 serving 指纹不同；
  本轮网关日志可见 actual 落点为 `deepseek-v4.1-flash-external` / `deepseek-v4.1-flash-router`
  （日志没有 slot 字段，不能逐条归属）。
  不能把任意一组的 14 项当成该模型权重的固定指纹；记录必须带账号/路径/日期。
- 结果目录：`C:/code/pigman18/_modelprint_compare/run-20261227-gateway-marvis/summary.md`。

### 9.12 2026-12-27：直连客户端账号复测 official / external / router

条件：不经过 magpie 网关，使用官方客户端抓包的账号头（openid / accessToken / guid / qimei36）
+ 插件 `llmHeaders()` 每个探针重新生成 busInfo + offline 524；`--lanes 1 --delay 5000`。

| probe | official | external | router |
|---|---|---|---|
| tok en/zh/code/emoji | 49/53/62/83 | 49/53/62/83 | 49/53/62/83 |
| template-offset | +31 | +31 | **+5** |
| err-maxtokens | accepted 10^9 | accepted 10^9 | **router-validated** |
| err-code-family | no upstream error | no upstream error | no upstream error |
| finish-vocab | stop · length | stop · length | stop · length |
| net-headerdna | none-visible | none-visible | id:chatcmpl- |
| net-pathsplit | 500 | 500 | no-upstream-reject-path |
| lp-geometry | δ=0.10 span=0.09 | δ=0.23 span=0.32 | δ=0.56 span=0.39 |

与 9.8 的上一次直连（同一账号头/路径）对比：

- official：仍是 `+31` / `accepted 10^9`，lp δ 从 0.14 变 0.10（单次采样波动）。
- external：仍是 `+31` / `accepted 10^9`，lp δ 从 0.30 变 0.23。
- **router：从 `+31` / `accepted 10^9`（δ=0.40）变成 `+5` / `router-validated`（δ=0.56）**，
  与 9.11 网关结果一致。

结论：

- `official` / `external` 稳定落在 `+31` / `accepted 10^9` 服务组；lp 是否可返回取决于路径/账号
  （直连可返回，网关 unsupported）。
- `router` **不是稳定的单一后端**：两次直连一次是 `+31` / `accepted 10^9`，一次是
  `+5` / `router-validated`，会落到不同服务组；这解释了网关和直连“对不上”的一部分现象。
- 仍不能把这些 serving 指纹当作公开 1017/1214 的权重指纹；只能说明路由/包装落点。
- 结果目录：`C:/code/pigman18/_modelprint_compare/run-20261227-direct-marvis/summary.md`。

---

## 10. 局限与未验证

- `cap-contextceiling`（上下文上限）**一直未跑**（成本高/耗时长）。
- 本端点 `temperature=0` 不确定、`max_tokens` 不严格遵守、`logprobs` 不支持、未提供 `/generation` 账本——这些都限制了可用判据。
- tokenizer 一致只说明同一分词器家族，**不能证明权重相同**；tokenizer 不同是强证据但非权重证明。
- 推理链同质/错误模式重合是强证据，但同样不是数学意义上的权重证明。
- 2026-12-14 的"loomy 全部中文推理"结论只覆盖当时窗口和当时模型列表；后续路由可能变化，结论应带日期。
- 网关/路由信息来自本机 magpie 配置与日志，换机器/换版本可能不同。

---

## 11. 脚本清单

| 脚本 | 用途 |
|---|---|
| `scripts/modelprint-local.mjs` | 通用 OpenAI-compatible 跑 modelprint 14 探针（默认跳过 cap） |
| `scripts/modelprint-stats.mjs` | 可用性 + tokenizer 组 + 非流式 TK/S |
| `scripts/modelprint-tps-stream.mjs` | 流式 TK/S 复测 + 重生成 summary.md/csv |
| `scripts/modelprint-watch.mjs` | 单模型多轮 tokenizer 指纹监控 |
| `scripts/modelprint-reasoning.mjs` | 20 道难题采集推理链 + 答案 |
| `scripts/modelprint-reasoning-analyze.mjs` | 推理链语言/长度/口头禅/错题/相似度汇总 |
| `scripts/modelprint-similarity.mjs` | 25 道短答题一致率矩阵 |
| `scripts/modelprint-routecheck.mjs` | 多模型同题输出对比 |
| `scripts/modelprint-outputdiff.mjs` | 两模型 temperature=0 输出逐条对比 |
| `scripts/modelprint-style.mjs` | 开放式 prompt 多次采样 |
| `scripts/modelprint-style-analyze.mjs` | bigram 风格分析 |
| `scripts/modelprint-trigram.mjs` | 三元组风格分析 |
| `scripts/modelprint-pairphrases.mjs` | 逐对专属短语共享 |
| `scripts/modelprint-selfbaseline.mjs` | 同模型自身基线 |
| `scripts/modelprint-poolcompare.mjs` | 池对齐 trigram 对比 |
| `scripts/modelprint-pooldetect.mjs` | 单模型多采样 + 参考匹配（池检测） |
| `scripts/modelprint-stylometry.mjs` | 聚合文风特征最近邻 |
| `scripts/modelprint-repeat.mjs` | 同题重复采样一致性 |
| `scripts/modelprint-compare.mjs` | 与 modelprint 仓库参考指纹匹配（辅助脚本；本会话的参考比对实际用内联 Python 完成） |

> 所有脚本接收 `--key` 或环境变量 `MODELPRINT_KEY` / `OPENAI_API_KEY`；基础地址默认 `http://127.0.0.1:3425/v1`。
> 运行过程中用到的原始数据与报告在 `C:\code\pigman18\_modelprint_stats\`、`_modelprint_watch\`、`_modelprint_compare\`。
