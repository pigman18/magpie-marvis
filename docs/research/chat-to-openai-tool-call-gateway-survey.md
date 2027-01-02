# chat / 文本 → OpenAI 协议 开源项目调研（工具调用桥接层）

> 调研日期：2027-01-02。star、下载量为当日快照（GitHub REST API / npm registry）。
> 目的：为 `magpie-marvis` 文本桥接层（`src/marvis/text-bridge.mjs` + `src/marvis/text-call-parser.mjs`）寻找可复用或可对标的开源实现。

---

## 0. 结论摘要

「chat 转 OpenAI 协议」在 GitHub 上很常见，但按场景分三类，只有 C 类对应本项目问题。C 类里确实有成熟开源项目，但**没有一个按 Marvis 的约束（`system="Hello"`、上游拒绝 `tools` 字段）写的**，因此不能直接替换，只适合借鉴与对标。

| 类别 | 解决什么 | 代表项目 | 能否用于本项目 |
|---|---|---|---|
| A. 2api / chat2api | 把某个网页聊天后端（cookie/指纹/风控签名）逆向成 OpenAI HTTP 接口 | lanqian528/chat2api、basketikun/chatgpt2api | 不能。Marvis 上游本身是 OpenAI 形态，不需要逆向网页 |
| B. 协议翻译网关 | 结构化 API 互转（OpenAI ↔ Anthropic ↔ Gemini ↔ Ollama） | QuantumNous/new-api、songquanpeng/one-api | 不能。假设上游已有原生 `tools` / `tool_calls` |
| C. prompt 版工具调用 ↔ OpenAI tools | 模型不支持原生 tools 时，把 tools 折进 prompt、再把文本还原为 `tool_calls` | minpeter/ai-sdk-tool-call-middleware、Oct4Pie/toolbridge | **最贴合，作为参照/语料来源** |

本项目现状：`text-bridge` 已自研实现 C 类（请求侧折叠 + 响应侧 `text-call-parser` 解析），运行时依赖为 `jsonrepair@3.15.0` 与 `@inhuman.tools/tool-call-normalize@0.5.3`。结论是**不换栈**，用开源项目补方言与测试用例。

---

## 1. 对照基准：本项目当前如何做

Marvis 上游 `POST /v1/chat/completions` 自 2027-01-02 起：

- 拒绝任何非空 `tools` 字段（`4100406`）；
- `system` 只放行字面量 `"Hello"` 或完整官方模板。

因此插件必须做两件事（见 `src/marvis/text-bridge.mjs`）：

1. **请求侧折叠**：删除 `tools` / `tool_choice`，`system` 固定为 `Hello`；原 system、工具目录与调用协议折进首条 user；历史 assistant `tool_calls` 转成文本块，`tool` 结果转成 `<tool_result>` 文本。
2. **响应侧解析**：从模型文本抽取工具调用并还原为标准 `tool_calls`，含流式扣留、白名单护栏、畸形 JSON 修复，以及 Hermes、DSML、GLM、Mistral、Llama、Python 调用、ReAct 等方言。

`text-call-parser.mjs` 文件头已声明设计参考 [inboost-dev/agent-tool-parser](https://github.com/inboost-dev/agent-tool-parser) 与 [yetone/magpie](https://github.com/yetone/magpie) 的 `textcalls.go`。

---

## 2. 类别 A：2api / chat2api（网页聊天 → OpenAI）

数量最多、star 最高，但都绑定具体网页后端，换后端不可用。GitHub 仓库名含 `2api` 的共 652 个，含 `chat2api` 的共 101 个。

| 仓库 | 语言 | ★ | License | 最近推送 | 说明 |
|---|---|---|---|---|---|
| [lanqian528/chat2api](https://github.com/lanqian528/chat2api) | Python | 3836 | MIT | 2025-05-17 | 把 ChatGPT 网页转 OpenAI API，鼻祖，已停更 |
| [basketikun/chatgpt2api](https://github.com/basketikun/chatgpt2api) | Go | 7259 | MIT | 2026-12-20 | 官网协议逆向，号池、高并发 |
| [xiaoY233/Chat2API](https://github.com/xiaoY233/Chat2API) | TypeScript | 1778 | NOASSERTION | 2026-05-28 | 网页 UI 转 API |
| [aurorax-neo/chat2api](https://github.com/aurorax-neo/chat2api) | Go | 722 | MIT | 2026-12-31 | 同上 |
| [juzeon/yuanbao-chat2api](https://github.com/juzeon/yuanbao-chat2api) | Rust | 101 | MIT | 2025-05-04 | 腾讯元宝逆向 |

**结论**：与 Marvis 场景无关，不采用。

---

## 3. 类别 B：协议翻译网关

| 仓库 | 语言 | ★ | License | 最近推送 | 说明 |
|---|---|---|---|---|---|
| [QuantumNous/new-api](https://github.com/QuantumNous/new-api) | Go | 54538 | AGPL-3.0 | 2027-01-01 | OpenAI/Claude/Gemini 协议互转、路由、计费 |
| [songquanpeng/one-api](https://github.com/songquanpeng/one-api) | JavaScript | 37647 | MIT | 2026-01-09 | LLM API 管理与分发 |
| [zhu327/gemini-openai-proxy](https://github.com/zhu327/gemini-openai-proxy) | Go | 720 | MIT | 2025-10-07 | OpenAI ↔ Gemini |
| [jtsang4/claude-to-chatgpt](https://github.com/jtsang4/claude-to-chatgpt) | Python | 1298 | MIT | 2024-08-18 | Claude → OpenAI Chat 格式 |

**结论**：这些项目假设上游已是结构化 API，不解决「上游只收文本」的问题。`yetone/magpie` ★54287（Go，MIT，2027-01-02 仍更新）是聚合网关，但其 `internal/gateway/textcalls.go` 的文本调用解析思路已被本项目参考。

---

## 4. 类别 C：prompt 版工具调用 ↔ OpenAI tools（重点）

### 4.1 对比表

| 项目 | 语言 / 形态 | 协议 | 能力 | ★ | 活跃度 | 与 Node 适配 |
|---|---|---|---|---|---|---|
| [minpeter/ai-sdk-tool-call-middleware](https://github.com/minpeter/ai-sdk-tool-call-middleware)（npm `@ai-sdk-tool/parser`） | TypeScript，AI SDK middleware，Apache-2.0 | Hermes、Morph XML、Qwen3-Coder、GLM-5、YAML-XML、K-EXAONE | 请求侧注入工具提示、历史折叠（converted-text）、流式解析、协议格式化、强制 `tool_choice` | 94 | 2026-12-29 仍更新；npm 月下载 79,126 | 需 `ai@^7` 中间件契约；协议对象可对照移植 |
| [Oct4Pie/toolbridge](https://github.com/Oct4Pie/toolbridge)（npm `@oct4p1e/toolbridge`） | TypeScript，Node 20+ 代理，MIT | 自带 `<toolbridge_calls>` XML + JSON 兼容解析 | 独立 proxy：`/v1/chat/completions`、`/v1/responses`、`/v1/messages`、Ollama；SSE 流式；网关限流 | 82 | 2026-12-28 更新；npm 月下载 586 | 可 `npm i -g` 直接跑；解析/翻译核心为独立模块，可 vendor |
| [inboost-dev/agent-tool-parser](https://github.com/inboost-dev/agent-tool-parser) | Python + Rust 核心 + WASM/Go/C crate，MIT | DeepSeek、Claude、Qwen、Llama、OpenAI、ReAct | 只做文本 → tool_calls 解析，方言覆盖最全，含 JSON 修复、流式、白名单、协议 IR | 1 | v0.2.1（2026-12） | Python 主实现；无现成 npm 包，WASM 需自行编译 |
| [caiwuu/toolcall-gateway](https://github.com/caiwuu/toolcall-gateway) | Python 3.12+ | 自带 `<tool_calls>` JSON 数组 / `<tool_call>` 单对象标签协议 | 唯一真正的**库级双向**实现：`build_prompt`、`parse_to_openai_assistant_turn`、`TaggedStreamParser`、`tool_choice` 校验 | 10 | 2026-04 后基本停更 | Python 库，不适合直接接入 |
| [Saber2pr/llm-tool-parser](https://github.com/Saber2pr/llm-tool-parser) | TypeScript，零依赖 | JSON、`[tool_calls]`、Action 文本、XML 标签、CLI 日志、Claude `tool_use` 等 | 抽取归一为统一 ToolCall 结构 | 1 | 0.0.4，2026-06 停更 | npm 可直接安装，覆盖面窄 |
| [NHTanvir/tool-call-parser](https://github.com/NHTanvir/tool-call-parser) | Python，零依赖，MIT | Hermes、Qwen3-Coder、Llama、Mistral、Gemma、gpt-oss | 解析整段文本为 OpenAI `tool_calls`，支持传 `tools` 做白名单与类型纠正；不支持流式 | 0 | 2026-12 新建 | Python |
| [stef41/llm-stream-parse](https://github.com/stef41/llm-stream-parse) | JavaScript，零依赖 | — | 实为累加 OpenAI 原生 SSE 分片并拼装 tool_calls，不是文本方言解析 | 1 | 2026-04 | 定位不符 |

### 4.2 代表性项目细节

#### minpeter/ai-sdk-tool-call-middleware

- 定位：给不支持原生 function calling 的模型做 AI SDK 中间件（Part of Project Wrench）。
- 协议目录（`src/core/protocols/`）：`glm5`、`hermes`、`k-exaone`、`morph-xml`、`qwen3coder`、`yaml-xml`。
- `TCMProtocol` 接口含 `formatTools`、`formatToolCall`、`parseGeneratedText`、`createStreamParser`，与当前 `text-bridge` 的职责一一对应。
- 版本线：v5.x 适配 AI SDK v7，v4.x 适配 v6；ESM only，Node ≥22。
- README 明确：这是 prompt-only middleware，请求里始终 `tools: []` 且不带 `toolChoice`。
- 局限：绑定 AI SDK，不能直接用于本项目；协议也不是 Marvis 的 `system="Hello"` 约定。

#### Oct4Pie/toolbridge

- 定位与当前项目几乎相同：坐在客户端和模型之间，把客户端 tools 写进 prompt，读回模型写的 XML，还原成标准结构化 `tool_calls`。
- 自带协议：`<toolbridge_calls><get_weather><city>Paris</city></get_weather></toolbridge_calls>` → `tool_calls` JSON。
- 源码结构：`src/parsers/formats/`（`callFormats.ts`、`knownCalls.ts`、`callDetector.ts`、`callScanner.ts`）、`src/parsers/xml/core/`（`CallLocator`、`CallReader`、`ParameterExtractor`、`XmlBalancer`、`thinking`）、`src/translation/`、`src/handlers/stream/`（`formatConvertingStreamProcessor.ts`）。
- 依赖较重：Express + AWS SDK + Redis + Postgres + OpenTelemetry，完整进程不适合嵌入插件；解析/翻译模块较独立，MIT 许可下可抽取。
- 局限：流式解析与护栏粒度不如当前自研 parser。

#### llm-tool-capability（通用 OpenAI 兼容工具调用封装）

- 仓库/包：`ll1r1k-1337/llm-tool-capability`，npm `llm-tool-capability@0.5.0`，MIT；运行时依赖 `ajv@^8.17.1`，`openai` 为可选 peer；Node/TypeScript ESM。
- **架构：同一套核心分三种接入形态**
  1. **Proxy**：`llm-tool-proxy` 或 `createProxyServer({ upstreamBaseURL, apiKey })`，只处理 `/v1/chat/completions`（注入工具契约、解析工具调用、SSE 流式）和 `/health`，其他 `/v1/*` 路由透明转发；客户端只改 `baseURL`。CLI 支持 `--tag`、`--system-injection merge|prepend`、`--xml-tool-calls`、`--no-reasoning` / `--reasoning-tag` 等。
  2. **Layer A 客户端封装**：`wrapToolSupport(openaiClient, options)` 包装任意 OpenAI 兼容 client；传入 `tools` 时在内部折叠、恢复 `message.tool_calls`，不传 `tools` 时完全透传；原生 `assistant.tool_calls` 与 `role: "tool"` 历史会自动改写成文本契约。
  3. **Layer B Agent runner**：`createToolRunner(client, options)` + `defineTool` 负责“请求→解析→执行 handler→回填工具结果→继续”的循环，带 `maxIterations`，参数校验失败/工具异常会作为工具结果反馈给模型。
- **请求/响应流水线**
  - `buildToolPrompt`：把工具 JSON Schema 与调用约定渲染进 **system message**（默认 `merge`，可 `prepend`；`includeExamples`、`template` 可配置；工具名/描述会做清理）。
  - 默认协议：模型输出围栏块 ` ```tool_call `，内容是 `{"name": "...", "arguments": {...}}`；底层 JSON 只做轻量修复（尾逗号/注释）并带 `lenientFences`（默认接受 ` ```json ` / 无语言标记的围栏作为兜底）。
  - 解析核心导出 `buildToolPrompt`、`parseToolCalls`、`ToolCallStreamParser`、`ToolValidator`、`flattenMessages`、`extractFencedBlocks`、`tryParseJson`、`extractReasoning`、`mapXmlToolCall`、`ReasoningStreamParser`。
  - `parseToolCalls` 只识别上述围栏协议；可选 `xmlToolCalls` 才解析独占一行的 `<toolName>…</toolName>`（且需匹配声明的工具名）。**不解析 Hermes `<tool_call>{...}</tool_call>`、DeepSeek DSML、GLM `<arg_key>` 或 XML invoke+parameter 等多方言**。
  - `ToolValidator` 用 Ajv 按工具 Schema 校验参数；`ReasoningStreamParser` 默认把 `<think>…</think>` 抽到 `reasoning_content`，并透传上游已有的 `reasoning_content`。
  - 流式：正文逐 token 透出；每个工具调用在围栏块闭合时一次性发出完整 `arguments`（避免半截 JSON），只处理第一个 choice。
- **对本项目的参考价值**：分层（Proxy / client wrapper / agent runner）与“工具调用原子发射、Ajv 校验、reasoning 抽离、历史折叠”的设计值得借鉴；但其协议是自有 fenced 协议，且默认注入 system message，不能直接替换当前需要 Hermes/DSML 多方言、且 system 受限的桥接层。

#### toolcall-rescue（多方言后处理抢救器）

- 仓库：`insomniac-asif/toolcall-rescue`（Python 3.8+，MIT，零运行时依赖，早期 v0.1.0；README 标称 32 个离线测试用例）。定位是**模型把工具调用漏进 `message.content` 后的 fallback**：`calls = message.tool_calls or rescue(message.content)`；不是请求侧协议注入器。
- 公共 API：`rescue(content)`（返回 `{name, arguments}` 列表）、`rescue_first(content)`、`strip(content)`（同时移除识别到的调用标记，保留正文）、`normalize_fullwidth(text)`；另带 `toolcall-rescue` CLI（`--strip`、`--indent`）。
- **方言支持（按源码 `toolcall_rescue/core.py` 核对）**
  1. **围栏代码块**：` ```...``` ` 内包裹的 JSON 调用（fenced parser 会对块体再跑 invoke / Hermes / JSON 解析器）。
  2. **裸 JSON / 脏 JSON**：单引号、尾逗号、`//` 与 `/* */` 注释、未加引号的 key、Python `True/False/None`；只接受调用形状（`name` + arguments/args/input/parameters，或 `function` / `tool_calls` 包装），普通数据 JSON 不误判；OpenAI 风格的字符串化 `arguments` 会二次解码；`{tool_calls:[...]}` 也支持。
  3. **XML / DSML invoke**：`<invoke name="X"><parameter name="p">v</parameter></invoke>`，含全角竖线/尖括号的 DeepSeek DSML（`＜｜DSML｜invoke ...`、`＜|DSML|parameter ...`）；先将 `｜＜＞` 1:1 归一为 ASCII 以保持位置索引。
  4. **Hermes 标签**：`<tool_call>{...}</tool_call>` 内的 JSON（含脏 JSON）。
  5. **混合方言**：源码 `_detect()` 收集 fenced / invoke / Hermes / bare JSON 各解析器的**非重叠 span**，按文本位置排序合并（同一位置外层包装优先，解析器顺序打破平局）；`tests/test_mixed_dialects.py` 覆盖 Hermes + 裸 JSON、注释中的假标签、四种方言按文本顺序混合、同一围栏内混合等场景。README 的“first dialect wins”说明与当前源码/测试不一致，以源码为准。
- **规范化与边界**：统一输出 `{name: string, arguments: dict}`；`parameters`/`args`/`input` 等别名归一到 arguments；XML/DSML 中 `<parameter name="n">3</parameter>` 返回字符串 `"3"`（仅当值本身是 JSON object/array 才解析），不做类型猜测。
- **已知限制**：仅非流式整串解析；启发式而非正式语法；截断/深层嵌套/跨非相邻片段可能救不回；没有请求侧 prompt 注入、没有工具白名单/Schema 校验、没有流式扣留；适合作为 JS 端解析器的方言清单与测试语料参考，不能直接作为 Node 运行时库使用。

### 4.3 当前依赖在 npm 生态的位置

| 包 | 版本 | 月下载 | 作用 |
|---|---|---|---|
| `@inhuman.tools/tool-call-normalize` | 0.5.3 | 1,313 | 方言 → OpenAI `tool_calls` 归一化（已在用） |
| `jsonrepair` | 3.15.0 | 未统计 | LLM 畸形 JSON 修复（已在用） |
| `@ai-sdk-tool/parser` | 5.2.0 | 79,126 | AI SDK 中间件，最活跃的同层参考实现 |
| `@oct4p1e/toolbridge` | 2.1.1（仓库 main 已 2.2.0） | 586 | 独立代理，架构对标 |
| `llm-tool-parser` | 0.0.4 | 248 | TS 零依赖解析器，可作后备 |
| `llm-tool-capability` | 0.5.0 | 未统计 | 通用自有协议客户端封装/代理/agent runner（MIT） |
| `toolcall-rescue` | 0.1.0（GitHub） | — | Python 多方言后处理抢救器，非流式（MIT） |
| `tooluser` | 0.2.4（PyPI） | — | Python OpenAI 封装，默认 Hermes 模板，Apache-2.0 |
| `agent-tool-parser` | 0.2.1（PyPI） | — | Python/Rust 多方言解析器，含 C-ABI/Go/WASM 绑定（MIT） |

---

## 5. 贴合度分析：为什么不能直接换

1. **协议不同**：两家开源项目都有自带标签协议，而当前用 Hermes 的 `<tool_call>` 约定 + `system="Hello"` 桥接；换协议要同步改请求侧提示词、历史折叠和解析三处。
2. **形态不同**：`@ai-sdk-tool/parser` 是 AI SDK middleware，`toolbridge` 是独立 Express 代理；当前项目是 magpie provider 插件。
3. **约束不同**：没有一个项目是按「上游拒绝 `tools` 字段、`system` 仅放行 `Hello`」写的；`text-bridge` 已为此做专门改写（删除 `tools`/`tool_choice`、`max_tokens` 保底等）。
4. **护栏更弱**：当前 `text-call-parser.mjs` 已针对 issue #16/#41 处理畸形块保留正文、孤立闭合标签、字符串内的标记不误判、白名单外工具不还原等，这类细节是开源解析库普遍最薄的地方。

---

## 6. 建议

1. **保持自研主路线**：`text-bridge` + `text-call-parser` 已是 Node 生态里最贴合的组合（两个运行时依赖都选对了）。
2. **以 Oct4Pie/toolbridge 为架构参照**：对照它的 XML 平衡、`CallDetector` / `CallScanner` 流式扣留与 thinking 处理，查漏补缺。
3. **以 @ai-sdk-tool/parser 的协议用例为测试语料**：它是这一层最活跃、覆盖面最广的公开实现。
4. **可移植的增量能力**：参考 `toolcall-gateway` 的 `tool_choice` 约束校验语义（`ToolChoiceError`）；参考 `toolbridge` 的可插拔协议注册；如需补方言，按 [inboost-dev/agent-tool-parser 文档](https://inboost-dev.github.io/agent-tool-parser/) 逐项对照。
5. **暂不引入新的运行时依赖**；若想快速试用，`llm-tool-parser` 仅 0.0.4（解析归一也不完整），只建议作后备。
6. **可借鉴的通用架构**：参考 `llm-tool-capability` 把桥接拆成 Proxy / client wrapper / agent runner 三层、工具调用原子发射、Ajv 参数校验、`reasoning_content` 抽离与历史折叠；但其协议是自有 fenced 协议，不解析 Hermes/DSML，且默认写 system message，不能直接替换当前多方言桥接。
7. **方言与测试语料**：参考 `toolcall-rescue` 的方言清单（fenced JSON、脏 JSON/裸 JSON、XML/DSML invoke、Hermes、全角归一与混合方言 span 合并）补齐我们解析器的边界用例；它是 Python 且仅非流式，不能直接作为 Node 运行时库。
8. **多方言解析参考栈**：`agent-tool-parser`（Python/Rust + C-ABI/Go/WASM）覆盖最全；若未来抽独立包，可优先按它的方言列表对齐测试集。

---

## 7. 检索方法（可复现）

- 仓库元数据：`GET https://api.github.com/repos/<owner>/<repo>`（star、license、pushed_at）。
- 仓库检索：`GET https://api.github.com/search/repositories?q=<关键词>&sort=stars&per_page=6`，关键词含 `2api in:name`、`chat2api in:name`、`one-api in:name`、`openai compatible proxy in:description`、`convert chat to openai api`、`tool call parser in:name`、`prompt tools middleware function calling`、`tool calling for models without function calling`。
- 源码读取：`GET https://api.github.com/repos/<owner>/<repo>/git/trees/<branch>?recursive=1`、`GET https://raw.githubusercontent.com/<owner>/<repo>/<branch>/<path>`。
- npm 元数据与月下载：`GET https://registry.npmjs.org/<pkg>/latest`、`GET https://api.npmjs.org/downloads/point/last-month/<pkg>`。
- 注意：GitHub 网页直连会超时，统一走 GitHub REST API 与 raw 域；`git/trees` 响应过大时会被截断，改用 `contents` 目录接口逐层读取。

---

## 8. 参考链接

- [minpeter/ai-sdk-tool-call-middleware](https://github.com/minpeter/ai-sdk-tool-call-middleware) · [npm @ai-sdk-tool/parser](https://www.npmjs.com/package/@ai-sdk-tool/parser)
- [Oct4Pie/toolbridge](https://github.com/Oct4Pie/toolbridge)
- [inboost-dev/agent-tool-parser](https://github.com/inboost-dev/agent-tool-parser) · [文档站](https://inboost-dev.github.io/agent-tool-parser/)
- [caiwuu/toolcall-gateway](https://github.com/caiwuu/toolcall-gateway)
- [Saber2pr/llm-tool-parser](https://github.com/Saber2pr/llm-tool-parser)
- [NHTanvir/tool-call-parser](https://github.com/NHTanvir/tool-call-parser)
- [stef41/llm-stream-parse](https://github.com/stef41/llm-stream-parse)
- [yetone/magpie](https://github.com/yetone/magpie)
- [QuantumNous/new-api](https://github.com/QuantumNous/new-api)
- [songquanpeng/one-api](https://github.com/songquanpeng/one-api)
- [lanqian528/chat2api](https://github.com/lanqian528/chat2api)
- [basketikun/chatgpt2api](https://github.com/basketikun/chatgpt2api)
- [jsonrepair](https://github.com/josdejong/jsonrepair)
- [@inhuman.tools/tool-call-normalize（jsDelivr 包页）](https://www.jsdelivr.com/package/npm/@inhuman.tools/tool-call-normalize)
- [llm-tool-capability（npm）](https://www.npmjs.com/package/llm-tool-capability) · [仓库](https://github.com/ll1r1k-1337/llm-tool-capability)
- [toolcall-rescue](https://github.com/insomniac-asif/toolcall-rescue)
- [tooluser（PyPI）](https://pypi.org/project/tooluser/) · [仓库](https://github.com/BeautyyuYanli/tooluser)
- [agent-tool-parser（PyPI）](https://pypi.org/project/agent-tool-parser/) · [仓库](https://github.com/inboost-dev/agent-tool-parser)
