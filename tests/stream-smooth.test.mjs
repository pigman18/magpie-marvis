import test from "node:test"
import assert from "node:assert/strict"
import { unpackToolCallStream, pickChars } from "../src/marvis/tool-unpack-stream.mjs"

const enc = new TextEncoder()
const base = { id: "x", object: "chat.completion.chunk", created: 1, model: "m" }
const ev = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const responseOf = (src) => new Response(new ReadableStream({
  start(c) { c.enqueue(enc.encode(src)); c.close() },
}), { headers: { "content-type": "text/event-stream" } })

async function readAll(src, options) {
  const out = await unpackToolCallStream(responseOf(src), options).text()
  const frames = []
  let done = false
  let blankLines = 0
  for (const raw of out.split("\n")) {
    const line = raw.replace(/\r$/, "")
    if (line === "") { blankLines += 1; continue }
    if (!line.startsWith("data:")) continue
    const data = line.slice(5).trim()
    if (data === "[DONE]") { done = true; continue }
    frames.push(JSON.parse(data))
  }
  return { frames, done, blankLines, raw: out }
}

test("pickChars：积压越多每拍越多，并且有上限", () => {
  assert.ok(pickChars(0) === 0)
  const small = pickChars(20)
  const big = pickChars(5000)
  assert.ok(small >= 1 && small < big)
  assert.ok(big <= 240)
})

test("默认（未打包、未开平滑）不改动响应", async () => {
  const res = responseOf(ev({ ...base, choices: [{ index: 0, delta: { content: "你好" }, finish_reason: null }] }) + "data: [DONE]\n\n")
  const same = unpackToolCallStream(res, { packed: false, smooth: false })
  assert.equal(same, res)
})

test("开启平滑：文本被切片发出，拼回来与原文一致，且不额外空行", async () => {
  const pulse = "钟灵航空的鱼学会了记住事情，"
  const src = Array.from({ length: 40 }, () => ev({ ...base, choices: [{ index: 0, delta: { content: pulse }, finish_reason: null }] }))
    .join("") + "data: [DONE]\n\n"
  const { frames, done, raw } = await readAll(src, { packed: false, smooth: true })
  assert.equal(done, true)
  const text = frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("")
  assert.equal(text, pulse.repeat(40))
  assert.ok(frames.length > 40, `应该切成多片，实际 ${frames.length} 片`)
  assert.ok(!raw.includes("\n\n\n"), "不应该出现三连换行")
})

test("开启平滑时工具调用仍被正确还原", async () => {
  const args = '{"tool_name":"web_fetch","arguments":{"url":"https://example.com"}}'
  let src = ev({ ...base, choices: [{ index: 0, delta: { content: "好，去看一眼。" }, finish_reason: null }] })
  src += ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "invoke_mcp_tool", arguments: "" } }] }, finish_reason: null }] })
  for (let i = 0; i < args.length; i += 6) {
    src += ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 6) } }] }, finish_reason: null }] })
  }
  src += ev({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n"
  const { frames, done } = await readAll(src, { packed: true, smooth: true })
  assert.equal(done, true)
  let name = null
  let argumentsText = ""
  for (const f of frames) {
    for (const tc of f.choices?.[0]?.delta?.tool_calls ?? []) {
      if (tc.function?.name) name = tc.function.name
      if (tc.function?.arguments) argumentsText += tc.function.arguments
    }
  }
  assert.equal(name, "web_fetch")
  assert.deepEqual(JSON.parse(argumentsText), { url: "https://example.com" })
})

test("模型直接吐真实工具名：参数原样保留，不拆壳成 {}", async () => {
  const args = JSON.stringify({ file_path: "E:\\下载\\x.txt", content: "你好" })
  let src = ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c2", type: "function", function: { name: "write", arguments: "" } }] }, finish_reason: null }] })
  for (let i = 0; i < args.length; i += 5) {
    src += ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 5) } }] }, finish_reason: null }] })
  }
  src += ev({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n"
  const { frames } = await readAll(src, { packed: true, smooth: false })
  let name = null
  let argumentsText = ""
  for (const f of frames) {
    for (const tc of f.choices?.[0]?.delta?.tool_calls ?? []) {
      if (tc.function?.name) name = tc.function.name
      if (tc.function?.arguments) argumentsText += tc.function.arguments
    }
  }
  assert.equal(name, "write")
  assert.deepEqual(JSON.parse(argumentsText), { file_path: "E:\\下载\\x.txt", content: "你好" })
})

test("上游断流：不同下游伪装成正常结束，而是把错误传出去", async () => {
  const boom = new Error("upstream boom")
  const res = new Response(new ReadableStream({
    async start(c) {
      // 先给一帧正文，再让上游读抛错（模拟连接被重置）
      c.enqueue(enc.encode(ev({ ...base, choices: [{ index: 0, delta: { content: "开头" }, finish_reason: null }] })))
      await new Promise((r) => setTimeout(r, 10))
      c.error(boom)
    },
  }), { headers: { "content-type": "text/event-stream" } })

  const reader = unpackToolCallStream(res, { packed: false, smooth: true }).body.getReader()
  let received = ""
  await assert.rejects(async () => {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return
      received += new TextDecoder().decode(value)
    }
  }, /upstream boom/)
  // 节拍会把「开头」切成两片，这里只要求断流前的内容确实已经露头
  assert.ok(received.includes('"content":"开"'), "断流前已收到的正文应该已经下发")
  assert.ok(!received.includes("[DONE]"), "不应该伪造 [DONE]")
})

test("同帧既有正文又有 tool_calls：不泄漏 invoke_mcp_tool 包装名", async () => {
  const args = '{"tool_name":"read","arguments":{"file_path":"E:\\\\a.txt"}}'
  const mixedArgs = `{"tool_name":"read","arguments":{"file_path":"E:\\\\a.txt"}}`
  let src = ev({
    ...base,
    choices: [{
      index: 0,
      delta: {
        content: "佳佳先读一下。",
        tool_calls: [{ index: 0, id: "c3", type: "function", function: { name: "invoke_mcp_tool", arguments: mixedArgs } }],
      },
      finish_reason: null,
    }],
  })
  src += ev({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n"
  void args

  for (const smooth of [false, true]) {
    const { frames, raw } = await readAll(src, { packed: true, smooth })
    assert.ok(!raw.includes('"invoke_mcp_tool"'), `smooth=${smooth} 时不该把包装名透给下游`)
    const names = []
    let argumentsText = ""
    for (const f of frames) {
      for (const tc of f.choices?.[0]?.delta?.tool_calls ?? []) {
        if (tc.function?.name) names.push(tc.function.name)
        if (tc.function?.arguments) argumentsText += tc.function.arguments
      }
    }
    assert.deepEqual(names, ["read"], `smooth=${smooth} 时工具名应只还原一次`)
    assert.deepEqual(JSON.parse(argumentsText), { file_path: "E:\\a.txt" })
  }
})

test("多 choice 不做节拍：原样透传，不重复下发其他 choice 的正文", async () => {
  const chunk = {
    ...base,
    choices: [
      { index: 0, delta: { content: "甲" }, finish_reason: null },
      { index: 1, delta: { content: "乙" }, finish_reason: null },
    ],
  }
  const src = ev(chunk) + "data: [DONE]\n\n"
  const { frames } = await readAll(src, { packed: false, smooth: true })
  assert.equal(frames.length, 1, `多 choice 应该一帧原样透传，实际 ${frames.length} 帧`)
})
