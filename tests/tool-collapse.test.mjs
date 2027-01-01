// tests/tool-collapse.test.mjs —— 旧 HTTP 入口的文本工具调用与响应还原
//
// 2027-01-01 起 /chat/completions 走旧 HTTP Observation 入口：
//   · 上游一律拒绝 tools 字段（4100406），工具 schema/历史/格式说明折进 user 文本；
//   · 模型输出 <tool_call>{name,arguments}</tool_call> 或纯 JSON，由 legacy-entry 还原成 OpenAI tool_calls；
//   · 同时保留老 tool-collapse 纯函数的少量单测（非 chat 协议仍走旧路径）。

import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.MARVIS_USKEY_MODE = "offline"
process.env.MARVIS_QIMEI36 = "0123456789abcdef0123456789abcdef0123"
process.env.MAGPIE_MARVIS_QIMEI_FILE = join(tmpdir(), `magpie-marvis-test-${process.pid}.qimei.json`)
process.env.MAGPIE_MARVIS_QIMEI_POOL_FILE = join(tmpdir(), `magpie-marvis-test-${process.pid}.qimei.pool.json`)
process.env.MARVIS_NATIVE_DIR = "Z:\\__no_such_marvis_native__"
process.env.MARVIS_CLIENT_ROOT = "Z:\\__no_such_marvis_client__"
process.env.MARVIS_CLIENT_VERSION = "1.60.3800.870"
process.env.MARVIS_PLATFORM_VERSION = "1.60.3800.92"
delete process.env.MARVIS_USKEY_URL
delete process.env.MARVIS_ALLOW_RANDOM_USKEY
delete process.env.MARVIS_MODEL_ROUTE
delete process.env.MARVIS_COOLDOWN_DISABLE
const DIR = mkdtempSync(join(tmpdir(), "magpie-marvis-tool-collapse-"))
process.env.MARVIS_COOLDOWN_FILE = join(DIR, "cooldown.json")
after(() => rmSync(DIR, { recursive: true, force: true }))

const { loaderHook } = await import("../src/hooks/loader.mjs")
const { collapseTools, unwrapToolCall, DISPATCHER_NAME } = await import("../src/marvis/tool-collapse.mjs")
const { OBSERVATION_WEB_FETCH_SYSTEM } = await import("../src/marvis/observation-template.mjs")
const { LEGACY_INJECT_SUFFIX } = await import("../src/marvis/legacy-entry.mjs")

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: {
    openid: "fedcba9876543210fedcba9876543210",
    guid: "0".repeat(32),
    loginType: "1",
  },
})

function stubFetch(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: typeof input === "string" ? input : String(input), init: init ?? {} })
    return handler(input, init ?? {}, calls.length)
  }
  return {
    calls,
    restore: () => {
      globalThis.fetch = real
    },
  }
}

async function loaderOf() {
  const describe = await loaderHook({}, {})(async () => AUTH)
  assert.equal(typeof describe.fetch, "function")
  return describe
}

function makeTools() {
  return [
    {
      type: "function",
      function: {
        name: "Bash",
        description: "Run shell",
        parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      },
    },
    {
      type: "function",
      function: {
        name: "Read",
        description: "Read file",
        parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
      },
    },
    {
      type: "function",
      function: {
        name: "Edit",
        description: "Edit file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, old: { type: "string" }, new: { type: "string" } },
          required: ["path", "old", "new"],
        },
      },
    },
  ]
}

function makeBody(stream = false, extra = {}) {
  return {
    model: "deepseek-v3.2",
    stream,
    tools: makeTools(),
    messages: [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "run echo hi" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_old", type: "function", function: { name: "Bash", arguments: '{"command":"ls"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_old", content: "a.txt" },
      { role: "user", content: "continue" },
    ],
    ...extra,
  }
}

function requestFor(body) {
  return {
    url: CHAT_URL,
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  }
}

function jsonReply(content, extra = {}) {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 1,
      model: "deepseek-v3.2",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
      ...extra,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

test("旧入口多工具请求：上游无 tools 字段，schema/历史折入 user，<tool_call> 还原为 tool_calls", async () => {
  const s = stubFetch(() => jsonReply('<tool_call>{"name":"Bash","arguments":{"command":"echo hi"}}</tool_call>'))
  try {
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(makeBody(false)).init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1, "一次请求完成，不需要 4100406 重试")
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal("tools" in sent, false, "上游不能带 tools 字段")
    assert.equal(sent.messages[0].role, "system")
    assert.equal(sent.messages[0].content, OBSERVATION_WEB_FETCH_SYSTEM)
    assert.equal(sent.messages.length, 2, "旧入口固定 system+user 两条消息")
    const prompt = sent.messages[1].content
    assert.ok(prompt.trimEnd().endsWith(LEGACY_INJECT_SUFFIX), "覆盖指令在最后")
    assert.match(prompt, /Bash/, "工具 schema 折入 user")
    assert.match(prompt, /Read/)
    assert.match(prompt, /Edit/)
    assert.match(prompt, /<tool_call>/, "历史 tool_call 用文本格式保留")
    assert.match(prompt, /【工具结果 call_id=call_old】/)
    assert.match(prompt, /a\.txt/)
    assert.match(prompt, /run echo hi/)
    assert.match(prompt, /continue/)

    const out = await res.json()
    const call = out.choices[0].message.tool_calls[0]
    assert.equal(call.function.name, "Bash", "响应还原成真实工具名")
    assert.deepEqual(JSON.parse(call.function.arguments), { command: "echo hi" })
    assert.equal(out.choices[0].finish_reason, "tool_calls")
    assert.match(call.id, /^call_/)
  } finally {
    s.restore()
  }
})

test("没有 tool_call 文本时非流式响应原样返回", async () => {
  const s = stubFetch(() => jsonReply("plain text"))
  try {
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(makeBody(false)).init)
    assert.equal(res.status, 200)
    const out = await res.json()
    assert.equal(out.choices[0].message.content, "plain text")
    assert.equal(out.choices[0].message.tool_calls, undefined)
  } finally {
    s.restore()
  }
})

test("纯 JSON 工具调用（无 <tool_call> 标签）也能还原", async () => {
  const s = stubFetch(() => jsonReply('{"name":"Read","arguments":{"file_path":"a.txt"}}'))
  try {
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(makeBody(false)).init)
    assert.equal(res.status, 200)
    const out = await res.json()
    assert.equal(out.choices[0].message.tool_calls[0].function.name, "Read")
    assert.deepEqual(JSON.parse(out.choices[0].message.tool_calls[0].function.arguments), { file_path: "a.txt" })
  } finally {
    s.restore()
  }
})

test("JSON 包装槽位：refined_observation 里的 <tool_call> 解包并还原", async () => {
  const wrapped = JSON.stringify({
    should_compress: true,
    refined_observation: '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>',
  })
  const s = stubFetch(() => jsonReply(wrapped))
  try {
    const body = makeBody(false, { model: "deepseek-v4.1-flash-official" })
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(body).init)
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.match(sent.messages[1].content, /refined_observation/)
    const out = await res.json()
    assert.equal(out.choices[0].message.tool_calls[0].function.name, "Bash")
  } finally {
    s.restore()
  }
})

test("流式 SSE：reasoning 透传，content 中的 tool_call 在结束时还原，usage 保留", async () => {
  const enc = new TextEncoder()
  const sse = [
    'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"deepseek-v3.2","choices":[{"index":0,"delta":{"reasoning_content":"think"},"finish_reason":null}]}\n\n',
    'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"deepseek-v3.2","choices":[{"index":0,"delta":{"content":"<tool_call>{\\"name\\":\\"Bash\\",\\"arguments\\":{\\"command\\":\\"ls\\"}}"},"finish_reason":null}]}\n\n',
    'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"deepseek-v3.2","choices":[{"index":0,"delta":{"content":"</tool_call>"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":5,"total_tokens":8}}\n\n',
    "data: [DONE]\n\n",
  ].join("")
  const s = stubFetch(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(enc.encode(sse))
            controller.close()
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
  )
  try {
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(makeBody(true)).init)
    assert.equal(res.status, 200)
    const text = await res.text()
    const events = text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter((p) => p && p !== "[DONE]")
      .map((p) => JSON.parse(p))
    assert.ok(events.some((e) => e.choices?.[0]?.delta?.reasoning_content === "think"), "reasoning 原样流式输出")
    const toolEvent = events.find((e) => Array.isArray(e.choices?.[0]?.delta?.tool_calls))
    assert.ok(toolEvent, "必须发出 tool_calls chunk")
    assert.equal(toolEvent.choices[0].delta.tool_calls[0].function.name, "Bash")
    assert.deepEqual(JSON.parse(toolEvent.choices[0].delta.tool_calls[0].function.arguments), { command: "ls" })
    const final = events.find((e) => e.choices?.[0]?.finish_reason === "tool_calls")
    assert.ok(final, "finish_reason 应为 tool_calls")
    assert.equal(final.usage?.total_tokens, 8, "usage 保留")
    assert.equal((text.match(/\[DONE\]/g) || []).length, 1, "只发一次 [DONE]")
  } finally {
    s.restore()
  }
})

test("tool_choice=none：不把工具说明放进 prompt，文本 JSON 不转成 tool_calls", async () => {
  const s = stubFetch(() => jsonReply('{"name":"Bash","arguments":{"command":"ls"}}'))
  try {
    const body = makeBody(false, { tool_choice: "none" })
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(body).init)
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.doesNotMatch(sent.messages[1].content, /可用工具（OpenAI JSON Schema）/)
    const out = await res.json()
    assert.equal(out.choices[0].message.tool_calls, undefined, "没启用工具时不误判 JSON 为 tool_call")
    assert.equal(out.choices[0].message.content, '{"name":"Bash","arguments":{"command":"ls"}}')
  } finally {
    s.restore()
  }
})

test("tool_choice 指定工具：只暴露目标工具并要求必须调用", async () => {
  const s = stubFetch(() => jsonReply('<tool_call>{"name":"Edit","arguments":{"path":"p","old":"a","new":"b"}}</tool_call>'))
  try {
    const body = makeBody(false, { tool_choice: { type: "function", function: { name: "Edit" } } })
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(body).init)
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    const prompt = sent.messages[1].content
    assert.match(prompt, /必须调用工具 Edit/)
    const catalog = prompt.slice(prompt.indexOf("【可用工具（OpenAI JSON Schema）】"), prompt.indexOf("【对话记录】"))
    assert.match(catalog, /Edit/)
    assert.doesNotMatch(catalog, /Bash/, "未选中的工具不应暴露在 schema 列表")
    const out = await res.json()
    assert.equal(out.choices[0].message.tool_calls[0].function.name, "Edit")
  } finally {
    s.restore()
  }
})

test("未知工具名的 JSON 不误判为 tool_call", async () => {
  const s = stubFetch(() => jsonReply('{"name":"NotATool","arguments":{}}'))
  try {
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(makeBody(false)).init)
    const out = await res.json()
    assert.equal(out.choices[0].message.tool_calls, undefined)
    assert.equal(out.choices[0].message.content, '{"name":"NotATool","arguments":{}}')
  } finally {
    s.restore()
  }
})

test("老 tool-collapse 纯函数（非 chat 协议仍使用）：折叠与还原", () => {
  const body = makeBody()
  const collapsed = collapseTools(body)
  assert.equal(collapsed.json.tools.length, 1)
  assert.equal(collapsed.json.tools[0].function.name, DISPATCHER_NAME)
  assert.match(collapsed.json.tools[0].function.description, /Bash/)
  const call = unwrapToolCall(
    {
      id: "c1",
      type: "function",
      function: {
        name: DISPATCHER_NAME,
        arguments: JSON.stringify({ tool_name: "Bash", arguments: { command: "ls" } }),
      },
    },
    collapsed.mapping,
  )
  assert.equal(call.function.name, "Bash")
  assert.deepEqual(JSON.parse(call.function.arguments), { command: "ls" })
})
