# Loomy 2.0 原生客户端抓包流程（2026-12-20 实测）

供下一次需要看 Loomy 桌面端实际发了什么请求时复用。**抓包文件可能包含会话 cookie / token / 用户内容，不要提交进仓库，用完删除。**

## 关键结论：聊天请求不走 Chromium 代理

- 本机安装：`C:\Program Files\Loomy\Loomy.exe`（Loomy 2.0.0，Electron 40.8.2）；用户数据在 `C:\Users\pigman\.loomy`。
- 页面壳来自 `https://loomy.xunfei.cn`；登录态由 `POST /api/workspace/auth/model-session` 下发（`data.session` + `data.baseUrl = https://loomyad.xunfei.cn/api/v1`）。
- 模型目录：`GET https://loomyad.xunfei.cn/api/v1/desktop/models`。
- 聊天：`POST https://loomyad.xunfei.cn/api/v1/chat/completions`，**由主进程的本地 model-proxy（`resources/app/src/adapters/models/model-proxy.js` → `core-fetch.js`，Node `fetch`）发出**。
- 因此给 Loomy 加 `--proxy-server`（Chromium 代理）**只能抓到网页侧**（登录、模型目录、device-evidence 等），抓不到聊天。要抓聊天请用下面的「方案 A」。

## 方案 A：用 Loomy 内置 LLM debug 日志（推荐，能拿到聊天请求/响应）

1. 先结束现有 Loomy：`taskkill /IM Loomy.exe /F`
2. PowerShell 里设置环境变量并启动：
   ```powershell
   $env:LOOMY_LLM_DEBUG_PROXY = "1"
   $env:LOOMY_LLM_DEBUG_PROXY_LOG = "C:\code\pigman18\_loomy_capture\llm-proxy.log"
   $env:LOOMY_LLM_DEBUG_PROXY_PRETTY = "1"
   $env:LOOMY_LLM_DEBUG_PROXY_PRETTY_DIR = "C:\code\pigman18\_loomy_capture\pretty"
   Start-Process "C:\Program Files\Loomy\Loomy.exe"
   ```
3. 打开 `llm-proxy.log`，第一行应为 `{"type":"proxy_started",...}`；之后在客户端里正常发消息。
4. 产物：
   - `llm-proxy.log`：每行一条 JSON（`llm_request_start` / `llm_request` / `llm_response_start` / `llm_response`），带 `purpose`（`agent.run` 是聊天，`chat.title` 是标题）、`modelId`、`statusCode`、`durationMs`、`outcome`。
   - `pretty\<uuid>.request.json` / `pretty\<uuid>.response.json`：完整请求/响应。请求有 `headers`、`bodyJson`（或 `bodyRaw`）；响应有 `headers`、`statusCode`、`bodyRaw`（SSE 原文）——适合直接看模型、消息、工具、usage。
5. 该日志会自动脱敏 `authorization` / `cookie` / `x-loomy-device-id` / `x-loomy-device-token` 等敏感头（`model-debug-log.js` 的 `secretName`）。
6. 注意：日志里记录的 `headers` 是进入 `coreFetch` 之前的；`X-Loomy-Client: loomy-desktop/2.0.0` 和设备证据头由 `core-fetch.js` 之后补上，所以不会出现在 pretty 的 headers 中（见下文「原生请求形状」）。

## 方案 B：mitmproxy 抓网页侧（补登录态 / device-evidence / 模型目录）

1. 本机已有 mitmproxy 12.2.3，CA 在 `C:\Users\pigman\.mitmproxy`。启动代理：
   ```bash
   mitmdump --listen-port 8888 --set confdir=C:/Users/pigman/.mitmproxy -s C:/code/pigman18/_loomy_capture/addon.py
   ```
   addon 用 `request` / `response` / `error` 三个 hook 分别落盘，便于抓到流式或 `CANCEL` 的请求。
   - 注意：取响应体请用 `msg.get_text(strict=False)`（自动解 gzip）；直接读 `raw_content` 会把 gzip 字节损坏。
2. 带代理并绕过本机回环启动 Loomy（**bypass-list 必须带 `127.0.0.1;localhost;[::1]`**，避免本地 model-proxy 的 loopback 被代理）：
   ```bash
   "/c/Program Files/Loomy/Loomy.exe" \
     --proxy-server=http://127.0.0.1:8888 \
     --ignore-certificate-errors \
     "--proxy-bypass-list=127.0.0.1;localhost;[::1]"
   ```
3. 可抓到的有用接口：
   - `POST /api/workspace/auth/model-session` → 响应 `data.session`（32 hex）与 `data.baseUrl`。
   - `GET /api/v1/desktop/models` → 原生模型目录（含 `deepseek-v4.1-flash-1214` 等）。
   - `/api/workspace/device-evidence/*`、`/api/auth/desktop/device-evidence/*` → 设备证据流程；`device-evidence-service.js` 的 `headers()` 会产出 `X-Loomy-Device-Token` + `X-Loomy-Risk-Authorized: true`。
   - 聊天 `POST /api/v1/chat/completions` 不在 Chromium 流量里（方案 A 才能抓到）。
4. 不要打印或保存完整 cookie / session；抓完把 `flows.jsonl`、旧 `capture.jsonl` 删除。

## 2026-12-20 抓到的原生聊天请求形状

- `POST https://loomyad.xunfei.cn/api/v1/chat/completions`
- 请求头（debug 日志可见部分）：
  - `content-type: application/json`
  - `authorization: Bearer <session>`
  - `chatid: <uuid>`、`msgid: <uuid>`、`turnid: <uuid>`
  - `traceparent: 00-<32hex>-<16hex>-01`
  - `x-loomy-device-id: <~/.loomy/device-id>`（`desktop-<uuid>` 格式）
  - `x-loomy-kernel: pi/1.4.0`
  - 之后 `coreFetch` 追加：`X-Loomy-Client: loomy-desktop/2.0.0`、`X-Loomy-Device-Token`、`X-Loomy-Risk-Authorized: true`（`CORE_EXECUTION` 正则含 `chat/completions`）
- 请求体字段：`model`（例 `deepseek-v4.1-flash-1214`）、`messages`、`stream: true`、`stream_options: {include_usage: true}`、`store: false`、`max_completion_tokens`、`tools`；未带 `temperature` / `reasoning_effort`
- 响应：HTTP 200 `text/event-stream`，`server: xunfei`，`x-trace-id`；SSE 帧 `model` 为同一模型；`id` 形如 `cht...@dx...`；末帧 usage 含 `prompt_tokens` / `completion_tokens` / `completion_tokens_details.reasoning_tokens` / `prompt_tokens_details.cached_tokens` / `points_consumed`

对照 magpie 的 `@magpie-community/opencode-loomy-auth@0.1.20`：插件发送 `X-Loomy-Client` / `X-Loomy-Kernel` / `traceparent` / `TurnId` / `X-Loomy-Device-ID`，但**不带** `chatid`、`msgid`、`X-Loomy-Device-Token`、`X-Loomy-Risk-Authorized`；插件另发 `token` 头和 `Content-Type: application/json;charset=utf-8`。

## 清理

```powershell
taskkill /IM Loomy.exe /F
# 结束 mitmdump（如还在跑）
Get-Process mitmdump -ErrorAction SilentlyContinue | Stop-Process
# 删除包含 cookie/token 的抓包原件
Remove-Item C:\code\pigman18\_loomy_capture\flows.jsonl, C:\code\pigman18\_loomy_capture\capture.jsonl -ErrorAction SilentlyContinue
```

## msgid / turnid / chatid 的源码来源（Loomy 2.0.2，2026-12-20）

新版安装包把主进程代码打包进了 `resources/app.asar`（`electron/chunk-*.js`，已压缩变量名，函数名通过 `o(fn,"name")` 保留）。对应逻辑：

- `chunk-2ADW5JLJ.js` 的 `RunService.start()` 调用 `database.call("begin", { conversationId, text, clientMessageId, ... })`，返回 `{ runId, messageId }`；随后调用
  `officialProviderHeaders({ conversationId, messageId: q.messageId, runId: q.runId, deviceId, loomyId, loomy_id })`，
  返回 `{ traceparent, ChatId, MsgId, TurnId, X-Loomy-Device-ID }`。
- `src/adapters/storage/database-worker.js` 的 `begin()` 内（`Re` = `node:crypto` 的 `randomUUID`）：
  ```js
  let b = Re()   // runs.id     → runId → 请求头 TurnId
  let S = Re()   // assistant 消息 id → messageId → 请求头 MsgId
  let F = Re()   // user 消息 id
  // INSERT runs(id=b, client_message_id=clientMessageId)
  // INSERT messages(id=F, role='user'); INSERT messages(id=S, role='assistant')
  return { runId: b, messageId: S }
  ```
  所以：**`turnid` = 本次 run 的 UUID**；**`msgid` = 本次助手回复消息的 UUID**（不是用户消息 id，用户消息 id 是另一个 UUID，事后再用 `runUserMessageId` 查）；两者在同一个 DB 事务里一次生成。
- `chatid` = 会话 id；`createConversation()` 里 `let d = Re(); INSERT INTO conversations(id...)`，同一会话内不变（与抓包中第一次/第二次请求 chatid 相同一致）。
- `traceparent`（`officialProviderHeaders`）：``00-${randomUUID().replaceAll("-","")}-${randomUUID().replaceAll("-","").slice(0,16)}-01``（每次请求新生成；32 hex trace id + 16 hex span id）。设备证据模块之后可能再改写 traceparent 的 span 部分（源码 `apply`）。
- `X-Loomy-Device-ID`：取 `deviceId`（缺省回退 `loomyId` / `loomy_id`），只接受 `/^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/`，来自 `~/.loomy/device-id`。
- `clientMessageId`（`RemoteAssistantService.send` 默认 `Die()`，`Die` 也是 `randomUUID`）只用于去重/队列/`accepted` 幂等键，不直接作为 `msgid` 请求头。
