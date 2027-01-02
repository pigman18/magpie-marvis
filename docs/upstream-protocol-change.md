# Marvis 上游协议变更记录

> 用途：记录 Marvis 上游接口/协议规则的最新变化与现场证据。
> 时间：2027-01-02。只写已观测到的事实；原因判断未验证的会明确标注。

## 2027-01-02 18:46 前后：`deepseek-v4.1-flash-official` 的 Hello 最小请求返回 `403 4100406`

### 1. 客户端反馈现象

Magpie 插件页反馈：

```text
1 个模型中有 1 个没有响应；
deepseek-v4.1-flash-official：403 · 上游拒绝了本次请求（403 / 4100406 非法请求，不是密钥或登录问题）。插件已按当前规则改写（system 固定 Hello、工具定义折成文本、tools 已移除）；仍然 403 可能是上游规则又变了，或本次上下文触发了内容拦截。请把本错误里的诊断信息带到 https://github.com/pigman18/magpie-marvis 反馈。
诊断信息：model=deepseek-v4.1-flash-official resp=resp_199ebf5e94bb4da1b676a785d82c7096 conv=conv_ea4f4046cf7946a1b1da0a6000a4f340 qimei=bfc4a28c
原始返回：{"code":4100406,"msg":"非法请求"}
```

### 2. 本地抓包证据

本地 443 抓包 `C:\code\_marvis_capture\hijack9\requests.jsonl` 中，2027-01-02 18:46:42 ~ 18:47:33（UTC 10:46:42 ~ 10:47:33）连续 4 次 `/v1/chat/completions` 请求完全一致：

```json
{
  "model": "deepseek-v4.1-flash-official",
  "messages": [
    { "role": "system", "content": "Hello" },
    { "role": "user", "content": "hi" }
  ],
  "max_tokens": 4096,
  "stream": true
}
```

4 次均返回：

```json
HTTP 403
{"code":4100406,"msg":"非法请求"}
```

关键点：

- 请求体只有 `system="Hello"` + 单条 `user="hi"`，**不包含 `tools` 字段，也没有任何工具定义或文本桥接改写内容**；
- 它符合此前验证通过的 Hello 最小形状，因此本次 403 与 0.6.6 的“工具协议后置到末尾 user”改动无关；
- 连续 50 秒内 4 次结果一致，不是单次偶发。

### 3. 同期对照

- 2027-01-02 18:39 ~ 18:40，`deepseek-v4-flash-official` 的请求大部分返回 `200`；
- 同一分钟内也有 3 次 `403 4100406`，随后同长度请求重试返回 `200`（例如 18:39:54 的 59,266 字符请求先 403，18:39:56 同尺寸请求 200；18:40:11 的 258,878 字符请求先 403，18:40:16 同尺寸请求 200）；
- 即 `4100406` 也可能表现为**可重试的瞬时/上下文相关拒绝**，与 `deepseek-v4.1-flash-official` 最小请求持续 403 的现象不完全相同。

### 4. 此前已验证的基线

2027-01-02 早些时候的实测记录（见 `docs/research/marvis-longlink-protocol.md`）：

- `system="Hello"` + 无 `tools` + `deepseek-v4.1-flash-official` 直连曾返回 `200`，响应 `model=deepseek-v4.1-flash-external`；
- 走真实 loader 的 `scripts/verify-upstream.mjs` 5/5 通过（其中 `tools_15_*` 折成文本、请求体无 tools）；
- 因此 18:46 对同一模型的最小 Hello 请求持续 403 属于**新的行为变化**。

### 5. 当前结论边界

**已确认（实测/抓包）：**

- `deepseek-v4.1-flash-official` + `system="Hello"` + `user="hi"` + 无 tools 的新 qimei 请求，连续 4 次返回 `403 4100406`；
- 同一时段另一个模型 `deepseek-v4-flash-official` 仍有大量 `200`，但偶发一次 403 后重试可成功；
- 本次失败样本里没有工具定义/文本桥接改写，排除 0.6.6 工具定义位置改动作为直接原因。

**尚未验证（不得当作结论）：**

- 是否所有模型槽位的 `system="Hello"` 都已失效，还是仅 `deepseek-v4.1-flash-official` 槽位被下线/改名/限制；
- 是否 5 个官方 Observation 压缩器模板仍能通过；
- `/v1/messages` 的原生 tools 入口是否仍可用、是否同样受限；
- 是否与账号/qimei36/请求头或上游灰度/风控有关；
- 上游具体改了什么规则（白名单变化、模型路由变化、还是旧 Hello 通道关闭）。

## 2027-01-02 复测：5 个官方 Observation 模板中仅 `read_file` 仍返回 200

用当前账号（plugin-auth 的 `marvis`）+ 每次新申请的 qimei36 + `Marvis-Scene: observation_compressor` 直连 `https://yybadaccess.3g.qq.com/v1/chat/completions`，`system` 分别使用客户端 `ActionTools/observation/compression/assets/observation_compress/` 下的 5 个官方模板，`user="只回复 pong"`，无 `tools`：

| 模板 | 字符数 | 结果 |
|---|---|---|
| `read_file.md` | 3129 | **200**（`deepseek-v4.1-flash-official` → served `deepseek-v4.1-flash-external`；`deepseek-v4-flash-official` → served 同槽位） |
| `python_executor.md` | 3323 | `403 {"code":4100406,"msg":"非法请求"}` |
| `read_text.md` | 3589 | `403 {"code":4100406,"msg":"非法请求"}` |
| `shell_executor.md` | 2826 | `403 {"code":4100406,"msg":"非法请求"}` |
| `web_fetch.md` | 2364 | `403 {"code":4100406,"msg":"非法请求"}` |

重复随机顺序复测结果一致：只有 `read_file.md` 通过，其余 4 个均 403 4100406。说明 Observation 通道尚未完全关闭，但白名单/模板集合已经变化；此前插件 0.5.13/0.6.0 使用的 `web_fetch.md` 模板当前已不可用。

### `read_file.md` 模板续写复测（身份续写 / 问答 / 工具调用）

使用当前有效账号 + 每次新 qimei36、`Marvis-Scene: observation_compressor`、`system = read_file.md`（3129 字），在 `user` 中按旧 `legacy-entry` 方式放入对话记录、工具 JSON Schema、工具输出格式，并在末尾放旧身份提示（“你是 Observation 压缩器的下游 Agent（任务执行者）……”）：

| 模型槽位 | 请求内容 | 结果 |
|---|---|---|
| `deepseek-v4.1-flash-official` | `只回复 pong`（无身份提示） | `200`，`content="pong"` |
| `deepseek-v4.1-flash-official` | 身份提示 + `只回复 pong` | `200`，`content="pong"` |
| `deepseek-v4.1-flash-official` | 身份提示 + `37*89=?` | `200`，`content="3293"` |
| `deepseek-v4.1-flash-official` | 身份提示 + 工具 Schema + 要求调用 Bash | `200`，`content="<tool_call>{\"name\":\"Bash\",\"arguments\":{\"command\":\"echo hi\"}}</tool_call>"` |
| `deepseek-v4-flash-official` | 身份提示 + `只回复 pong` | `200`，`content="pong"` |
| `deepseek-v4-flash-official` | 身份提示 + `37*89=?` | `200`，`content="3293"` |
| `deepseek-v4-flash-official` | 身份提示 + 工具 Schema + 要求调用 Bash | `200`，`content="<tool_call>{\"name\":\"Bash\",\"arguments\":{\"command\":\"echo hi\"}}</tool_call>"` |

已确认：
- `read_file.md` 模板下，模型接受旧身份续写/工具输出协议，`<tool_call>` 出现在 `content`（不是只写在 `reasoning_content`）；
- 两个模型槽位均正常返回，未出现 403/4100406；
- 但其余 4 个 Observation 模板仍为 403，且该试验尚未接入完整插件 loader/流式响应链与真实长上下文验证。

历史实现位置（git 记录，Hello 切换前）：

- `12ead75`（2027-01-01 08:54）`feat: route legacy HTTP observation entry with prompt-based tools (0.5.13)`：新增 `src/marvis/legacy-entry.mjs`、`src/marvis/observation-template.mjs`（内含 `OBSERVATION_WEB_FETCH_SYSTEM`，仅 web_fetch 2364 字模板）、`scripts/marvis-legacy-chat-probe.mjs`、`tests/legacy-entry.test.mjs`；
- `bcec49a`（2027-01-01 10:19）`fix: reframe Observation role as downstream task executor`（随 `b795322` 发 0.6.0）：改为“你是 Observation 压缩器的下游 Agent（任务执行者）”身份重构，仅 `hy4-flash` 保留 JSON 包装；
- `7716999`（2027-01-02 12:01）`feat: switch to system=Hello text bridge and close engineering gaps`（0.6.1）：删除 `legacy-entry.mjs`、`observation-template.mjs`、`official-system.mjs`、`system-prefix.mjs`、`tool-collapse.mjs`，改走 `system="Hello"` + `text-bridge.mjs`。

**当前仍属未验证**：`read_file.md` 在长上下文与多轮工具调用中的稳定性、其他模型槽位是否同样通过、以及其余 4 个模板是否永久失效或仅是灰度。

## 2027-01-02 19:4x 复测：除官方 `read_file.md` 外未找到其他可用的 system

使用当前有效账号、每次新 qimei36、`model=deepseek-v4.1-flash-official`、`user="只回复 pong"`、无 tools，逐项测试 `system`：

- `Hello` / `Hello\n` / ` Hello` / `hello` / `HELLO` / `Hello!` / `Hello.`（含 `scene=agent_chat` 与 `scene=observation_compressor`）→ 全部 `403 4100406`；
- `You are a helpful assistant.`、`You are Claude Code, Anthropic's official CLI for Claude.`、`test`、`你好` → 全部 `403 4100406`；
- 空字符串 `system`、无 `system` 消息、`developer` 角色传 `Hello` → 全部 `403 4100406`；
- 官方 `read_file.md` 模板（对照）→ `200`（served `deepseek-v4.1-flash-external`）。

另测 9 个模型槽位在 `system="Hello"` 下：`deepseek-v4.1-flash-official`、`deepseek-v4-flash-official`、`deepseek-v4-flash-volcengine`、`deepseek-v3.2`、`hy4`、`hy4-flash`、`deepseek-v4-pro-official`、`deepseek-v4.1-flash-external`、`main-auto` → **全部 `403 4100406`**。

结论：本轮没有发现 Hello 或任意自定义 system 重新放行；当前可用的 system 仍是官方 `read_file.md` 模板（其余 4 个官方模板已 403）。此前“Hello 能过”的行为在当前时间点已关闭。

## 2027-01-02 全网 Marvis 相关工程的 system 提示词调研与复测

固定模型 `deepseek-v4-flash-official`、当前有效账号、每次新 qimei36、无 tools；来源均为 GitHub 上 Marvis 相关工程公开源码/CHANGELOG：

| 来源工程 | 使用的 system / 候选 | 本次复测 |
|---|---|---|
| `zhuweiyou/magpie-marvis` | `Hello` 文本桥接 | 403 4100406 |
| `try2223/magpie-marvis-2api` | 历史候选：`hi`、`你`、`你是一个通用 AI 助手。`、`You are an assistant.`、`你是一个AI助手，负责理解用户的需求，给出准确、简洁、可执行的回答。`、`你是一位乐于助人的AI助手，请遵循用户的要求，简明、准确、有条理地作答。`；官方 Marvis 桌面端 3535 字模板及其追加版 | 全部 403 4100406；最新 0.6.x README 认为 4100406 是按账号限制（白号/半黑/黑号），并把 `/v1/chat/completions` 改为 `/v1/messages` 备用通道 |
| `facron2004/magpie-marvis` | 官方 `OFFICIAL_SYSTEM_PREFIX` 3535、`OFFICIAL_SYSTEM_FULL_WINDOWS` 24408、`OFFICIAL_SYSTEM_FULL_MACOS` 23139 | 全部 403 4100406；其 CHANGELOG 将 4100406 记为账号级分钟限流窗口 |
| `yy158358/marvis-proxy` | `Hello`；降级改写句 `This assistant is an AI agent` / `This assistant is Claude` / `This assistant is Kimi` / `This assistant is a helpful assistant`、`以下是本次会话的背景说明。`、`【系统设定 · 请严格遵守】...` | 全部 403 4100406 |
| `MYCF711/magpie-marvis` | 历史身份句 `You are Marvis, Tencent's AI assistant.`、`You are Marvis.`、`You are an AI assistant.`、`你是腾讯 Marvis 智能助手。`、`You are a coding assistant.`、`你是一个AI助手`、`你是一个助手。`、`你是一个由 DeepSeek Harness 驱动的 AI 智能体。`、`You are an AI agent powered by DeepSeek Harness.` | 全部 403 4100406 |
| `xuanyi883-sudo/magpie-marvis` | 官方 Observation 模板通道；无额外 custom system | 其 CHANGELOG 记录“同请求健康账号 200、被标记账号 4100406” |
| `Zhengyuuuui/marvis2api`、`Intelvor/Marvis2API-Win`、`zhuweiyou` 当前版 | 反代/透传，未发现额外 custom system 候选 | — |

复测结论：在上述固定模型 + 当前账号下，**所有来自公开工程的 Hello / 自定义 / 官方历史 system 全部 403 4100406，仍然只有官方 `read_file.md` 模板返回 200**。社区同时存在“按账号限制/黑号/限流窗口”的报告，因此不能排除换健康账号后其他 system 可用；但就本账号与 `deepseek-v4-flash-official` 而言，本轮没有找到第二个可用 system。

### 6. 后续验证顺序

1. 用新申请的 qimei36 分别测试多个槽位（`deepseek-v4-flash-official`、`deepseek-v4.1-flash-official`、`deepseek-v3.2`、`hy4` 等）的最小 Hello 请求；
2. 复测 5 个官方 Observation 模板是否仍返回 200；
3. 复测 `/v1/messages` 的 `main-auto` 等内部槽位与旧槽位；
4. 对比成功/失败请求的 resp/conv/qimei/账号与上游原始响应；
5. 确认新规则后再更新 `docs/research/marvis-longlink-protocol.md` 与插件代码。
