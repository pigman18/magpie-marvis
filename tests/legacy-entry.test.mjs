// tests/legacy-entry.test.mjs —— 旧 HTTP Observation 入口的纯转换单测（离线，不触网）

import test from "node:test"
import assert from "node:assert/strict"

import {
  buildLegacyChatBody,
  parseLegacyModelOutput,
  transformLegacyResponse,
  LegacyEntryError,
  LEGACY_INJECT_SUFFIX,
  LEGACY_JSON_WRAP_MODELS,
} from "../src/marvis/legacy-entry.mjs"
import { OBSERVATION_WEB_FETCH_SYSTEM } from "../src/marvis/observation-template.mjs"

const tools = [
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "天气",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "读文件",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    },
  },
]

test("buildLegacyChatBody：直接策略 system 固定模板，工具/历史折入 user，覆盖句在最后", () => {
  const { body, toolNames, strategy } = buildLegacyChatBody({
    model: "deepseek-v3.2",
    stream: true,
    max_tokens: 128,
    temperature: 0.5,
    tools,
    messages: [
      { role: "system", content: "原始系统提示" },
      { role: "user", content: "你好" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"北京"}' } }],
      },
      { role: "tool", tool_call_id: "c1", content: "晴 25 度" },
      { role: "user", content: "继续" },
    ],
  })
  assert.equal(strategy, "direct")
  assert.equal(body.model, "deepseek-v3.2")
  assert.equal(body.stream, true)
  assert.equal(body.max_tokens, 4096)
  assert.equal(body.temperature, 0.5)
  assert.equal("tools" in body, false)
  assert.equal(body.messages.length, 2)
  assert.equal(body.messages[0].role, "system")
  assert.equal(body.messages[0].content, OBSERVATION_WEB_FETCH_SYSTEM)
  assert.equal(body.messages[0].content.length, 2364)
  const prompt = body.messages[1].content
  assert.match(prompt, /【原始 system 提示】\n原始系统提示/)
  assert.match(prompt, /【可用工具（OpenAI JSON Schema）】/)
  assert.match(prompt, /"name":"get_weather"/)
  assert.match(prompt, /【助手】\n<tool_call>\{"name":"get_weather","arguments":\{"city":"北京"\}\}<\/tool_call>/)
  assert.match(prompt, /【工具结果 call_id=c1】\n晴 25 度/)
  assert.match(prompt, /【工具调用输出格式】/)
  assert.ok(prompt.endsWith(LEGACY_INJECT_SUFFIX))
  assert.deepEqual([...toolNames].sort(), ["get_weather", "read_file"])
})

test("buildLegacyChatBody：JSON 包装策略（official/external/hy4）用 refined_observation 提示", () => {
  for (const model of ["deepseek-v4.1-flash-official", "deepseek-v4.1-flash-external", "hy4"]) {
    assert.equal(LEGACY_JSON_WRAP_MODELS.has(model), true)
    const { body, strategy } = buildLegacyChatBody({
      model,
      stream: false,
      tools,
      messages: [{ role: "user", content: "北京天气" }],
    })
    assert.equal(strategy, "json-wrap")
    const prompt = body.messages[1].content
    assert.match(prompt, /^请只输出一个 JSON 对象/)
    assert.match(prompt, /refined_observation/)
    assert.equal(prompt.includes(LEGACY_INJECT_SUFFIX), false)
    assert.match(prompt, /get_weather/)
    assert.equal(body.max_tokens, 8192, "未传 max_tokens 默认 8192")
  }
})


test("router/pro 槽位无工具用覆盖句前缀，带工具切回 JSON 包装", () => {
  for (const model of ["deepseek-v4.1-flash-router", "deepseek-v4-pro-official", "deepseek-v4-pro-external"]) {
    const plain = buildLegacyChatBody({
      model,
      stream: false,
      messages: [{ role: "system", content: "You are helpful." }, { role: "user", content: "解释 HTTP" }],
    })
    assert.equal(plain.strategy, "direct")
    assert.ok(plain.body.messages[1].content.startsWith(LEGACY_INJECT_SUFFIX))
    assert.match(plain.body.messages[1].content, /You are helpful\.\n\n解释 HTTP/)
    assert.equal(plain.body.messages[1].content.includes("【对话记录】"), false)

    const withTools = buildLegacyChatBody({
      model,
      stream: false,
      tools,
      messages: [{ role: "user", content: "查询北京天气" }],
    })
    assert.equal(withTools.strategy, "json-wrap")
    assert.match(withTools.body.messages[1].content, /refined_observation/)
    assert.match(withTools.body.messages[1].content, /【用户请求】/)
  }
})

test("buildLegacyChatBody：tool_choice=none 不暴露工具；指定工具时只暴露目标工具", () => {
  const none = buildLegacyChatBody({
    model: "deepseek-v3.2",
    tool_choice: "none",
    tools,
    messages: [{ role: "user", content: "hi" }],
  })
  assert.equal(none.toolNames.size, 0)
  assert.doesNotMatch(none.body.messages[1].content, /可用工具/)
  assert.doesNotMatch(none.body.messages[1].content, /工具调用输出格式/)

  const forced = buildLegacyChatBody({
    model: "deepseek-v3.2",
    tool_choice: { type: "function", function: { name: "read_file" } },
    tools,
    messages: [{ role: "user", content: "hi" }],
  })
  assert.deepEqual([...forced.toolNames], ["read_file"])
  assert.match(forced.body.messages[1].content, /必须调用工具 read_file/)
  assert.doesNotMatch(forced.body.messages[1].content, /get_weather/)
})

test("buildLegacyChatBody：图片块保留为 content 数组并排在文字前；未知媒体块报 LegacyEntryError", () => {
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }
  const { body } = buildLegacyChatBody({
    model: "hunyuan-turbos-vision",
    messages: [{ role: "user", content: [image, { type: "text", text: "描述图片" }] }],
  })
  assert.ok(Array.isArray(body.messages[1].content))
  assert.deepEqual(body.messages[1].content[0], image)
  assert.equal(body.messages[1].content[1].type, "text")
  assert.match(body.messages[1].content[1].text, /描述图片/)
  assert.ok(body.messages[1].content[1].text.endsWith(LEGACY_INJECT_SUFFIX))

  assert.throws(
    () =>
      buildLegacyChatBody({
        model: "deepseek-v3.2",
        messages: [{ role: "user", content: [{ type: "input_file", file_id: "f1" }] }],
      }),
    (err) => err instanceof LegacyEntryError && err.status === 400 && err.code === "invalid_image",
  )
  assert.throws(
    () => buildLegacyChatBody({ model: "  ", messages: [] }),
    (err) => err instanceof LegacyEntryError && err.code === "invalid_request",
  )
})

test("parseLegacyModelOutput：<tool_call> 多个标签、纯 JSON、未知工具名与非法标签", () => {
  const toolNames = new Set(["get_weather", "read_file"])
  const multi = parseLegacyModelOutput(
    '先看看：<tool_call>{"name":"get_weather","arguments":{"city":"北京"}}</tool_call>\n<tool_call>{"name":"read_file","arguments":{"path":"a.txt"}}</tool_call>',
    { toolNames },
  )
  assert.equal(multi.toolCalls.length, 2)
  assert.equal(multi.content, "先看看：")
  assert.deepEqual(JSON.parse(multi.toolCalls[0].function.arguments), { city: "北京" })
  assert.equal(multi.toolCalls[1].function.name, "read_file")

  const plain = parseLegacyModelOutput('```json\n{"name":"get_weather","arguments":{"city":"上海"}}\n```', { toolNames })
  assert.equal(plain.toolCalls.length, 1)
  assert.equal(plain.content, "")

  const unknown = parseLegacyModelOutput('{"name":"other","arguments":{}}', { toolNames })
  assert.equal(unknown.toolCalls.length, 0)
  assert.equal(unknown.content, '{"name":"other","arguments":{}}')

  const bad = parseLegacyModelOutput("<tool_call>{bad json}</tool_call>", { toolNames })
  assert.equal(bad.toolCalls.length, 0)
  assert.match(bad.content, /<tool_call>/)

  const noTools = parseLegacyModelOutput('{"name":"get_weather","arguments":{}}', { toolNames: new Set() })
  assert.equal(noTools.toolCalls.length, 0)
  assert.equal(noTools.content, '{"name":"get_weather","arguments":{}}')
})

test("parseLegacyModelOutput：json-wrap 解包 refined_observation 后再解析工具调用", () => {
  const raw = JSON.stringify({
    should_compress: true,
    refined_observation: '<tool_call>{"name":"get_weather","arguments":{"city":"北京"}}</tool_call>',
  })
  const parsed = parseLegacyModelOutput(raw, {
    toolNames: new Set(["get_weather"]),
    strategy: "json-wrap",
  })
  assert.equal(parsed.content, "")
  assert.equal(parsed.toolCalls[0].function.name, "get_weather")
  const empty = parseLegacyModelOutput('{"should_compress": false, "refined_observation": ""}', {
    toolNames: new Set(["get_weather"]),
    strategy: "json-wrap",
  })
  assert.equal(empty.content, "")
  assert.equal(empty.toolCalls.length, 0)
})

test("transformLegacyResponse：非流式 JSON 工具调用改写并保留 reasoning_content", async () => {
  const upstream = new Response(
    JSON.stringify({
      id: "x",
      object: "chat.completion",
      model: "m",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: '<tool_call>{"name":"get_weather","arguments":{"city":"北京"}}</tool_call>',
            reasoning_content: "think",
          },
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
  const out = await transformLegacyResponse(upstream, {
    stream: false,
    toolNames: new Set(["get_weather"]),
    strategy: "direct",
  })
  const obj = await out.json()
  assert.equal(obj.choices[0].finish_reason, "tool_calls")
  assert.equal(obj.choices[0].message.content, null)
  assert.equal(obj.choices[0].message.reasoning_content, "think")
  assert.equal(obj.choices[0].message.tool_calls[0].function.name, "get_weather")
})

test("transformLegacyResponse：无工具时直接透传；有工具流式转换并保留 usage", async () => {
  const upstream = new Response(
    JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "pong" } }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
  const passthrough = await transformLegacyResponse(upstream, {
    stream: false,
    toolNames: new Set(),
    strategy: "direct",
  })
  assert.equal((await passthrough.json()).choices[0].message.content, "pong")

  const enc = new TextEncoder()
  const sse = [
    'data: {"id":"x","model":"m","choices":[{"index":0,"delta":{"reasoning_content":"r"},"finish_reason":null}]}\n\n',
    'data: {"id":"x","model":"m","choices":[{"index":0,"delta":{"content":"hello "},"finish_reason":null}]}\n\n',
    'data: {"id":"x","model":"m","choices":[{"index":0,"delta":{"content":"world"},"finish_reason":"stop"}],"usage":{"total_tokens":9}}\n\n',
    "data: [DONE]\n\n",
  ].join("")
  const streamUp = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode(sse))
        controller.close()
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
  const streamOut = await transformLegacyResponse(streamUp, {
    stream: true,
    toolNames: new Set(["get_weather"]),
    strategy: "direct",
  })
  assert.equal(streamOut.headers.get("content-type"), "text/event-stream; charset=utf-8")
  const text = await streamOut.text()
  const events = text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .filter((p) => p && p !== "[DONE]")
    .map((p) => JSON.parse(p))
  assert.equal(events.find((e) => e.choices?.[0]?.delta?.reasoning_content === "r")?.choices?.[0]?.delta?.role, "assistant")
  assert.equal(events.find((e) => e.choices?.[0]?.delta?.content === "hello world")?.choices?.[0]?.finish_reason, null)
  const final = events.find((e) => e.choices?.[0]?.finish_reason === "stop")
  assert.equal(final.usage.total_tokens, 9)
  assert.equal((text.match(/\[DONE\]/g) || []).length, 1)
})
