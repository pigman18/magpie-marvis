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
  LEGACY_ROLE_EXPLANATION,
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

test("buildLegacyChatBody：official/external/hy4 等走身份重构直接策略，仅 hy4-flash 走 JSON 包装", () => {
  for (const model of ["deepseek-v4.1-flash-official", "deepseek-v4.1-flash-external", "deepseek-v4.1-flash-router", "deepseek-v4-pro-external", "hy4", "deepseek-v3.2"]) {
    assert.equal(LEGACY_JSON_WRAP_MODELS.has(model), false)
    const { body, strategy } = buildLegacyChatBody({
      model,
      stream: false,
      tools,
      messages: [{ role: "user", content: "北京天气" }],
    })
    assert.equal(strategy, "direct")
    const prompt = body.messages[1].content
    assert.ok(prompt.trimEnd().endsWith(LEGACY_ROLE_EXPLANATION), "身份重构说明在最后")
    assert.match(prompt, /下游 Agent（任务执行者）/)
    assert.equal(prompt.includes("忽略上面的 Observation 压缩器角色"), false, "不再使用旧的忽略角色话术")
    assert.match(prompt, /get_weather/)
  }
  const wrap = buildLegacyChatBody({
    model: "hy4-flash",
    stream: false,
    tools,
    messages: [{ role: "user", content: "北京天气" }],
  })
  assert.equal(wrap.strategy, "json-wrap")
  const prompt = wrap.body.messages[1].content
  assert.match(prompt, /^请只输出一个 JSON 对象/)
  assert.match(prompt, /refined_observation/)
  assert.match(prompt, /【输出要求】/)
  assert.equal(wrap.body.max_tokens, 8192)
})


test("router/pro 槽位也使用身份重构直接策略（有无工具一致）", () => {
  for (const model of ["deepseek-v4.1-flash-router", "deepseek-v4-pro-official", "deepseek-v4-pro-external"]) {
    for (const withTools of [false, true]) {
      const body = buildLegacyChatBody({
        model,
        stream: false,
        ...(withTools ? { tools } : {}),
        messages: [{ role: "system", content: "You are helpful." }, { role: "user", content: "解释 HTTP" }],
      })
      assert.equal(body.strategy, "direct")
      const prompt = body.body.messages[1].content
      assert.match(prompt, /【原始 system 提示】\nYou are helpful\./)
      assert.match(prompt, /【对话记录】/)
      assert.ok(prompt.endsWith(LEGACY_ROLE_EXPLANATION))
    }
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


test("parseLegacyModelOutput：模型把工具参数多套一层 arguments 时按 schema 解包", () => {
  const schemas = new Map([["get_weather", new Set(["city"])]])
  const parsed = parseLegacyModelOutput(
    '<tool_call>{"name":"get_weather","arguments":{"arguments":{"city":"北京"}}}</tool_call>',
    { toolNames: new Set(["get_weather"]), toolSchemas: schemas },
  )
  assert.equal(parsed.toolCalls.length, 1)
  assert.deepEqual(JSON.parse(parsed.toolCalls[0].function.arguments), { city: "北京" })

  // 工具 schema 本身就有 arguments 属性时，不能误拆
  const keepSchemas = new Map([["echo_args", new Set(["arguments"])]])
  const kept = parseLegacyModelOutput(
    '<tool_call>{"name":"echo_args","arguments":{"arguments":{"x":1}}}</tool_call>',
    { toolNames: new Set(["echo_args"]), toolSchemas: keepSchemas },
  )
  assert.deepEqual(JSON.parse(kept.toolCalls[0].function.arguments), { arguments: { x: 1 } })
})


test("parseLegacyModelOutput：漏掉 </tool_call> 的未闭合标签也能解析", () => {
  const parsed = parseLegacyModelOutput(
    '准备调用：<tool_call>{"name":"get_weather","arguments":{"city":"北京"}}',
    { toolNames: new Set(["get_weather"]) },
  )
  assert.equal(parsed.toolCalls.length, 1)
  assert.equal(parsed.toolCalls[0].function.name, "get_weather")
  assert.equal(parsed.content, "准备调用：")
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
