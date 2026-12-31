# Marvis 对话槽位指纹全采集（31 个对话槽位）

- 来源：`C:\code\pigman18\_modelprint_compare\marvis-all-20261231\actual-model-compare.md` 与 `fingerprint.json`
- 采集：2026-12-31，WSL2 magpie 网关 `http://127.0.0.1:3426/v1`；31 个对话槽位；modelprint 0.8.0 默认 14 项探针（不含 `cap-contextceiling`）；每个模型首轮采集失败后重试一次；实际模型取 WSL2 `usage.jsonl` 的 `served` 字段（同时间窗口、同 `req`）
- `marvis-image` 是文生图模型（当前模型表已启用，走 `/v1/images/generations`），不在对话探针表，也不参与对话探针。
- `kimi-k2.5` 已解除本地拦截（denylist 当前为空），但未纳入模型表、未做指纹采集；放开后单独实测上游仍返回 500 / 5104002。
- `已启用` 列对应 0.5.9 模型表的 14 个对话槽位（表中共 15 条 = 14 对话 + `marvis-image`）：`✅ 是` = 已写入当前模型表，`— 否` = 未写入当前模型表。
- 显示名槽位对应关系：`auto` = 槽位 `main-auto`，`HY-Vision-2.0-instruct` = 槽位 `hunyuan-turbos-vision`，`qwen3-vision` = 槽位 `venus-vision-llm`。
- 本表只记录实测结果，不代表对未测能力的声明。

## 1. 每槽位指纹与实际模型

| # | 槽位（请求 model） | 采集状态 | tok en/zh/code/emoji | template-offset | err-maxtokens | finish-vocab | net-headerdna | 实际模型（usage served） | 已启用 |
|---|---|---|---|---|---|---|---|---|---|
| 1 | `marvis/deepseek-v4.1-flash-official` | 成功 | 49/53/62/83 | +31 (delta 7) | accepted 10^9 (silently capped) | stop · length | id:chatcmpl- | deepseek-v4.1-flash-external ×27 | ✅ 是 |
| 2 | `marvis/deepseek-v4.1-flash-external` | 成功 | 49/53/62/83 | +31 (delta 7) | accepted 10^9 (silently capped) | stop · length | id:chatcmpl- | deepseek-v4.1-flash-external ×27 | ✅ 是 |
| 3 | `marvis/deepseek-v4.1-flash-router` | 成功 | 49/53/62/83 | +31 (delta 7) | accepted 10^9 (silently capped) | stop · length | id:chatcmpl- | deepseek-v4.1-flash-external ×27 | ✅ 是 |
| 4 | `marvis/deepseek-v4-flash-official` | 成功 | 49/53/62/83 | +31 (delta 7) | router-validated (no upstream signal) | stop · length | id:chatcmpl- | deepseek-v4-flash-official ×26 | ✅ 是 |
| 5 | `marvis/auto` | 成功 | 49/31/62/72 | +31 (delta 7) | router-validated (no upstream signal) | stop · length | id:chatcmpl- | deepseek-v4.1-flash-external ×14；default ×12 | ✅ 是 |
| 6 | `marvis/deepseek-v4-flash-volcengine` | 成功 | 49/53/62/83 | +84 (delta 7) | accepted 10^9 (silently capped) | stop · stop | id:chatcmpl- | deepseek-v4-flash-volcengine ×27 | ✅ 是 |
| 7 | `marvis/hy4` | 成功 | 48/49/63/82 | +22 (delta 7) | accepted 10^9 (silently capped) | stop · length | id:chatcmpl- | hy4 ×27 | ✅ 是 |
| 8 | `marvis/hy4-flash` | 成功 | 48/49/63/82 | +22 (delta 7) | accepted 10^9 (silently capped) | stop · length | id:chatcmpl- | hy4-flash ×27 | ✅ 是 |
| 9 | `marvis/deepseek-v4-pro-official` | 成功 | 49/53/62/83 | +31 (delta 7) | accepted 10^9 (silently capped) | stop · length | id:chatcmpl- | deepseek-v4.1-flash-external ×27 | ✅ 是 |
| 10 | `marvis/deepseek-v4-pro-external` | 成功 | 49/53/62/83 | +31 (delta 7) | accepted 10^9 (silently capped) | stop · length | id:chatcmpl- | deepseek-v4.1-flash-external ×27 | ✅ 是 |
| 11 | `marvis/hy3-preview-agent-real` | 成功 | 48/49/63/82 | +25 (delta 7) | accepted 10^9 (silently capped) | stop · length | id:chatcmpl- | hy4-flash ×27 | — 否 |
| 12 | `marvis/hy3-preview-agent` | ❌ 失败（重试后仍失败：tok-emoji） | 49/53/62/— | +84 (delta 7) | accepted 10^9 (silently capped) | stop · stop | id:chatcmpl- | deepseek-v4-flash-volcengine ×51 | — 否 |
| 13 | `marvis/hy3` | 成功 | 48/49/63/82 | +25 (delta 7) | accepted 10^9 (silently capped) | stop · length | id:chatcmpl- | hy4-flash ×27 | — 否 |
| 14 | `marvis/hunyuan-2.0-instruct-20251111` | 成功 | 0/0/0/0 | +0 (delta 0) | accepted 10^9 (silently capped) | stop · stop | id:chatcmpl-resp_ | hunyuan-2.0-instruct-20251111 ×27 | — 否 |
| 15 | `marvis/qwen-finetune-Dpo-1020` | 成功 | 47/51/63/92 | +11 (delta 7) | router-validated (no upstream signal) | stop · length | id:chatcmpl-d | default ×26 | — 否 |
| 16 | `marvis/file-auto` | 成功 | 49/53/62/83 | +31 (delta 7) | accepted 10^9 (silently capped) | stop · length | id:chatcmpl- | deepseek-v4.1-flash-external ×27 | — 否 |
| 17 | `marvis/computer-auto` | 成功 | 49/53/62/83 | +31 (delta 7) | accepted 10^9 (silently capped) | stop · length | id:chatcmpl- | deepseek-v4.1-flash-external ×27 | — 否 |
| 18 | `marvis/browser-auto` | 成功 | 49/53/62/83 | +31 (delta 7) | accepted 10^9 (silently capped) | stop · length | id:chatcmpl- | deepseek-v4.1-flash-external ×27 | — 否 |
| 19 | `marvis/app-auto` | 成功 | 49/53/62/83 | +31 (delta 7) | accepted 10^9 (silently capped) | stop · length | id:chatcmpl- | deepseek-v4.1-flash-external ×27 | — 否 |
| 20 | `marvis/deepseek-v4.1-flash-h20` | 成功 | 49/53/62/83 | +5 (delta 7) | router-validated (no upstream signal) | stop · length | id:chatcmpl- | deepseek-v4.1-flash-h20 ×26 | — 否 |
| 21 | `marvis/deepseek-v3.2` | 成功 | 49/53/62/83 | +5 (delta 7) | router-validated (no upstream signal) | stop · length | id:chatcmpl-ef | deepseek-v3.2 ×26 | ✅ 是 |
| 22 | `marvis/hy4-preview` | 成功 | 48/49/63/82 | +22 (delta 7) | accepted 10^9 (silently capped) | stop · length | id:chatcmpl- | hy4 ×27 | — 否 |
| 23 | `marvis/ark_deepseek-v4-flash-ga-260731` | ❌ 失败（重试后仍失败：tok-emoji） | 49/53/62/— | +84 (delta 7) | accepted 10^9 (silently capped) | stop · stop | id:chatcmpl- | deepseek-v4-flash-volcengine ×51 | — 否 |
| 24 | `marvis/qwen-finetune-Dpo-router-1112` | 成功 | 47/51/63/92 | +11 (delta 7) | router-validated (no upstream signal) | stop · length | id:chatcmpl- | default ×26 | — 否 |
| 25 | `marvis/memory-episode-rewrite` | 成功 | 49/53/62/83 | +31 (delta 7) | accepted 10^9 (silently capped) | stop · length | id:chatcmpl- | deepseek-v4.1-flash-external ×27 | — 否 |
| 26 | `marvis/qwen-memory-compression-int8` | 成功 | 47/51/63/92 | +13 (delta 7) | router-validated (no upstream signal) | stop · length | id:chatcmpl-d | default ×26 | — 否 |
| 27 | `marvis/grounder-model` | 成功 | 47/58/60/57 | +9 (delta 7) | router-validated (no upstream signal) | stop · length | id:chatcmpl- | server:275432 ×26 | ✅ 是 |
| 28 | `marvis/observation-compress-model` | 成功 | 47/51/63/92 | +11 (delta 7) | router-validated (no upstream signal) | stop · length | id:chatcmpl-cfe | default ×26 | — 否 |
| 29 | `marvis/record-model` | 成功 | 47/51/63/92 | +11 (delta 7) | router-validated (no upstream signal) | stop · length | id:chatcmpl-b | server:288528 ×26 | — 否 |
| 30 | `marvis/HY-Vision-2.0-instruct` | ❌ 失败（重试后仍失败：tok-english, tok-chinese, tok-code, tok-emoji, template-offset, err-temperature, err-maxtokens, err-code-family, finish-vocab, net-region, net-genrecord, net-headerdna, net-pathsplit, lp-geometry） | —/—/—/— | — | — | — | — | — | ✅ 是 |
| 31 | `marvis/qwen3-vision` | 成功 | 47/51/63/92 | +13 (delta 7) | router-validated (no upstream signal) | stop · length | id:chatcmpl- | server:279790 ×26 | ✅ 是 |

## 2. 指纹分组（按 tok en/zh/code/emoji 前 4 位归类）

> 归类只取前 4 位 tokenizer 指纹 `tok en/zh/code/emoji`；`template-offset`、`err-maxtokens`、`finish-vocab`、`net-headerdna`、`usage served` 见上表，不作为分组依据。失败的探针用 `—`，缺失前 4 位的一律放在最后的“不完整”组。

### 指纹 49/53/62/83 — 14 个槽位

- 已启用：`marvis/deepseek-v4.1-flash-official`、`marvis/deepseek-v4.1-flash-external`、`marvis/deepseek-v4.1-flash-router`、`marvis/deepseek-v4-flash-official`、`marvis/deepseek-v4-flash-volcengine`、`marvis/deepseek-v4-pro-official`、`marvis/deepseek-v4-pro-external`、`marvis/deepseek-v3.2`
- 未启用：`marvis/file-auto`、`marvis/computer-auto`、`marvis/browser-auto`、`marvis/app-auto`、`marvis/deepseek-v4.1-flash-h20`、`marvis/memory-episode-rewrite`
- 说明：同属 DeepSeek 分词器家族；template-offset 有 +31 / +84 / +5 三种，实际 served 包括 `deepseek-v4.1-flash-external`、`deepseek-v4-flash-official`、`deepseek-v4-flash-volcengine`、`deepseek-v4.1-flash-h20`、`deepseek-v3.2`。

### 指纹 47/51/63/92 — 6 个槽位

- 已启用：`marvis/qwen3-vision`
- 未启用：`marvis/qwen-finetune-Dpo-1020`、`marvis/qwen-finetune-Dpo-router-1112`、`marvis/qwen-memory-compression-int8`、`marvis/observation-compress-model`、`marvis/record-model`
- 说明：Qwen 分词器家族；template-offset 有 +11 / +13 两种，实际 served 为 `default`、`server:279790`、`server:288528`。

### 指纹 48/49/63/82 — 5 个槽位

- 已启用：`marvis/hy4`、`marvis/hy4-flash`
- 未启用：`marvis/hy3-preview-agent-real`、`marvis/hy3`、`marvis/hy4-preview`
- 说明：混元分词器家族；template-offset 有 +22 / +25 两种，实际 served 为 `hy4`、`hy4-flash`。

### 不完整（前 4 位缺失）— 3 个槽位

- `marvis/hy3-preview-agent`：49/53/62/—（缺 `tok-emoji`，重试后仍超时）；未启用
- `marvis/ark_deepseek-v4-flash-ga-260731`：49/53/62/—（缺 `tok-emoji`，重试后仍超时）；未启用
- `marvis/HY-Vision-2.0-instruct`：—/—/—/—（14 项全部失败，502 空回复/预算耗尽）；已启用

### 指纹 47/58/60/57 — 1 个槽位

- 已启用：`marvis/grounder-model`
- 说明：实际 served 为 `server:275432`。

### 指纹 49/31/62/72 — 1 个槽位

- 已启用：`marvis/auto`
- 说明：动态路由，实际 served 为 `deepseek-v4.1-flash-external`（14 次）和 `default`（12 次）。

### 指纹 0/0/0/0 — 1 个槽位

- 未启用：`marvis/hunyuan-2.0-instruct-20251111`
- 说明：tokenizer 探针返回全 0（异常/旧模型），实际 served 为自身。
