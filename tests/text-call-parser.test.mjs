import test from "node:test"
import assert from "node:assert/strict"

import {
  extractTextToolCalls,
  safeJsonLoads,
  StreamingTextCallParser,
} from "../src/marvis/text-call-parser.mjs"
import { restoreTextBridgeResponse } from "../src/marvis/text-bridge.mjs"

const TOOLS = [
  {
    type: "function",
    function: {
      name: "read",
      description: "read file",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          limit: { type: "integer" },
          query: { type: "string" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "Bash",
      description: "run command",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          description: { type: "string" },
          timeout: { type: "number" },
        },
        required: ["command"],
      },
    },
  },
]

const extract = (src, tools = TOOLS) => extractTextToolCalls(src, tools)

test("Hermes <tool_call> 多个块 + 正文保留", () => {
  const src =
    '先看两个文件。\n<tool_call>{"name":"read","arguments":{"path":"/a.txt"}}</tool_call>\n' +
    '<tool_call>{"name":"read","arguments":{"path":"/b.txt"}}</tool_call>'
  const { text, calls } = extract(src)
  assert.equal(text, "先看两个文件。")
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.map((c) => c.name), ["read", "read"])
  assert.deepEqual(calls[1].arguments, { path: "/b.txt" })
})

test("GLM <arg_key>/<arg_value> 格式（含 JSON 值）", () => {
  const src =
    '<tool_call>Bash<arg_key>command</arg_key><arg_value>ls -la</arg_value>' +
    '<arg_key>timeout</arg_key><arg_value>5000</arg_value></tool_call>'
  const { text, calls } = extract(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "ls -la", timeout: 5000 })
})

test("半个 Hermes + DeepSeek <parameter> 混合格式", () => {
  const src =
    '<tool_call>{"name":"read"}<parameter name="path" string="true">/tmp/hello world.txt</parameter>' +
    '<parameter name="limit">10</parameter></tool_call>'
  const { text, calls } = extract(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.deepEqual(calls[0].arguments, { path: "/tmp/hello world.txt", limit: 10 })
})

test("half-Hermes 参数块无闭合标签时保留后续正文", () => {
  const src =
    '<tool_call>{"name":"read"}<parameter name="path" string="true">/tmp/a.txt</parameter>\n后面的话'
  const { text, calls } = extract(src)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].arguments, { path: "/tmp/a.txt" })
  assert.equal(text, "后面的话")
})

test("Qwen <parameter=k> 写法", () => {
  const src = '<tool_call>{"name":"read"}<parameter=path>/tmp/a.txt</parameter></tool_call>'
  const { calls } = extract(src)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].arguments, { path: "/tmp/a.txt" })
})

test("DeepSeek 全角 DSML invoke/parameter", () => {
  const src =
    "前文\n<｜DSML｜invoke name=\"read\">\n" +
    '<｜DSML｜parameter name="path" string="true">/tmp/a.txt</｜DSML｜parameter>\n' +
    "</｜DSML｜invoke>"
  const { text, calls } = extract(src)
  assert.equal(text, "前文")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.deepEqual(calls[0].arguments, { path: "/tmp/a.txt" })
})

test("多个 DSML invoke 连发 + 后续正文保留", () => {
  const src =
    '开始\n<|DSML| invoke name="read"><|DSML| parameter name="path" string="true">/1.txt</|DSML| parameter></|DSML| invoke>\n' +
    '<|DSML| invoke name="read"><|DSML| parameter name="path" string="true">/2.txt</|DSML| parameter></|DSML| invoke>\n结束'
  const { text, calls } = extract(src)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.map((c) => c.arguments.path), ["/1.txt", "/2.txt"])
  assert.match(text, /^开始\s+结束$/)
})

test("Anthropic <tool_use>（属性或子标签 name + JSON input）", () => {
  const src1 = '<tool_use name="read"><input>{"path":"/a.txt"}</input></tool_use>'
  const r1 = extract(src1)
  assert.equal(r1.calls.length, 1)
  assert.equal(r1.calls[0].name, "read")
  assert.deepEqual(r1.calls[0].arguments, { path: "/a.txt" })

  const src2 =
    "<tool_use><name>read</name><input>{\"path\":\"/b.txt\",\"limit\":3}</input></tool_use>"
  const r2 = extract(src2)
  assert.equal(r2.calls.length, 1)
  assert.deepEqual(r2.calls[0].arguments, { path: "/b.txt", limit: 3 })
})

test("plain <invoke> 子标签参数 / MiniMax wrapper", () => {
  const src =
    '<minimax:tool_call><invoke name="read"><parameter name="path" string="true">/x.txt</parameter></invoke></minimax:tool_call>'
  const { text, calls } = extract(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.deepEqual(calls[0].arguments, { path: "/x.txt" })
})

test("命名空间 <atem:function_calls>/<atem:invoke>", () => {
  const src =
    '<atem:function_calls><atem:invoke name="read"><atem:parameter name="path" string="true">/ns.txt</atem:parameter></atem:invoke></atem:function_calls>'
  const { text, calls } = extract(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.deepEqual(calls[0].arguments, { path: "/ns.txt" })
})

test("直接标签格式 <tool_name>/<参数> 整体剥离", () => {
  const src = '前言\n<tool_name>read</tool_name><path>/tag.txt</path><limit>2</limit>\n后记'
  const { text, calls } = extract(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.deepEqual(calls[0].arguments, { path: "/tag.txt", limit: 2 })
  assert.equal(text, "前言\n后记")
})

test("Qwen-Agent <|action_name|> 格式", () => {
  const src =
    '<|action_start|><|action_name|>read<|action_args|>{"path":"/q.txt"}<|action_end|>'
  const { text, calls } = extract(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.deepEqual(calls[0].arguments, { path: "/q.txt" })
})

test("ChatGLM ✿FUNCTION✿ / ✿ARGS✿ 格式", () => {
  const src = '✿FUNCTION✿: read\n✿ARGS✿: {"path":"/g.txt"}'
  const { text, calls } = extract(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.deepEqual(calls[0].arguments, { path: "/g.txt" })
})

test("Mistral [TOOL_CALLS] 数组格式", () => {
  const src = '[TOOL_CALLS] [{"name":"read","arguments":{"path":"/m1.txt"}},{"name":"read","arguments":{"path":"/m2.txt"}}]'
  const { text, calls } = extract(src)
  assert.equal(text, "")
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.map((c) => c.arguments.path), ["/m1.txt", "/m2.txt"])
})

test("Llama <|python_tag|> JSON 与 Python 表达式", () => {
  const r1 = extract('<|python_tag|>{"name":"read","parameters":{"path":"/l.txt"}}<|eom_id|>')
  assert.equal(r1.calls.length, 1)
  assert.deepEqual(r1.calls[0].arguments, { path: "/l.txt" })

  const r2 = extract('<|python_tag|>read(path="/l2.txt", limit=4)<|eom_id|>')
  assert.equal(r2.calls.length, 1)
  assert.deepEqual(r2.calls[0].arguments, { path: "/l2.txt", limit: 4 })
})

test("DeepSeek native 特殊 token", () => {
  const src =
    "<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function=read<｜tool▁sep｜>" +
    '{"path":"/d.txt"}<｜tool▁call▁end｜><｜tool▁calls▁end｜>'
  const { text, calls } = extract(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.deepEqual(calls[0].arguments, { path: "/d.txt" })
})

test("JSON fallback：顶层对象 / code fence / OpenAI tool_calls 包装", () => {
  const r1 = extract('{"name":"read","arguments":{"path":"/j.txt"}}')
  assert.equal(r1.calls.length, 1)
  assert.equal(r1.text, "")

  const r2 = extract('说明\n```json\n{"name":"read","arguments":{"path":"/f.txt"}}\n```')
  assert.equal(r2.calls.length, 1)
  assert.equal(r2.calls[0].arguments.path, "/f.txt")
  assert.equal(r2.text.trim(), "说明")

  const r3 = extract(
    '{"tool_calls":[{"type":"function","function":{"name":"read","arguments":"{\\"path\\":\\"/o.txt\\"}"}}]}',
  )
  assert.equal(r3.calls.length, 1)
  assert.deepEqual(r3.calls[0].arguments, { path: "/o.txt" })
})

test("JSON 修复：尾逗号、单引号、Python 字面量、裸换行、非法反斜杠、未转义引号", () => {
  assert.deepEqual(safeJsonLoads("{'a': 1,}"), { a: 1 })
  assert.deepEqual(safeJsonLoads('{"a": True, "b": None, "c": False}'), { a: true, b: null, c: false })
  assert.deepEqual(safeJsonLoads('{"path":"C:\\Users\\demo"}'), { path: "C:\\Users\\demo" })
  assert.deepEqual(safeJsonLoads('{"path":"/tmp/a\\db"}'), { path: "/tmp/a\\db" })
  const rawNewline = '{"command":"cat <<EOF\nhello\nEOF"}'
  assert.deepEqual(safeJsonLoads(rawNewline), { command: "cat <<EOF\nhello\nEOF" })
  const unescaped = '{"command":"echo "hello world""}'
  assert.deepEqual(safeJsonLoads(unescaped), { command: 'echo "hello world"' })
})

test("截断 JSON（缺少外层括号/字符串未闭合）可补全", () => {
  const src = '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"'
  const { calls } = extract(src)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].arguments, { path: "/tmp/a.txt" })
})

test("schema 感知参数归一：不把工具自己声明的 query 改名为 pattern", () => {
  const src = '<tool_call>{"name":"read","arguments":{"path":"/a.txt","query":"needle"}}</tool_call>'
  const { calls } = extract(src)
  assert.deepEqual(calls[0].arguments, { path: "/a.txt", query: "needle" })
})

test("多键 arguments 外壳拆解并合并外层字段（对齐 agent-tool-parser / zhuweiyou #55）", () => {
  const src =
    '<tool_call>{"name":"Bash","arguments":{"arguments":{"command":"ls -la"},"description":"列目录"}}</tool_call>'
  const { calls } = extract(src)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].arguments, { command: "ls -la", description: "列目录" })

  const nested =
    '<tool_call>{"name":"Bash","arguments":{"name":"Bash","arguments":{"command":"pwd","description":"路径"}}}</tool_call>'
  const r2 = extract(nested)
  assert.deepEqual(r2.calls[0].arguments, { command: "pwd", description: "路径" })
  assert.equal("name" in r2.calls[0].arguments, false)
  assert.equal("arguments" in r2.calls[0].arguments, false)
})

test("schema 声明了 arguments/input 参数时不误拆", () => {
  const tools = [
    {
      type: "function",
      function: {
        name: "call_raw",
        parameters: {
          type: "object",
          properties: {
            arguments: { type: "object" },
            input: { type: "object" },
          },
        },
      },
    },
  ]
  const src =
    '<tool_call>{"name":"call_raw","arguments":{"arguments":{"command":"ls"},"input":{"f":"v"}}}</tool_call>'
  const { calls } = extract(src, tools)
  assert.equal(calls.length, 1)
  // 外层 arguments 是调用协议壳（schema 声明的是参数对象里的 arguments 字段），
  // 拆掉外层后，内层 arguments / input 作为合法参数原样保留。
  assert.deepEqual(calls[0].arguments, {
    arguments: { command: "ls" },
    input: { f: "v" },
  })
})

test("arguments 是字符串且尾部多吐闭合括号也能拆壳（2027-01-02 会话实拍）", () => {
  const command = `awk '$1=="2027/01/02"' app.log`
  const inner = JSON.stringify({ command, description: "查看日志" }) + "}"
  const src = `<tool_call>${JSON.stringify({ name: "Bash", arguments: inner })}</tool_call>`
  for (const opts of [{}, { useLibrary: false }]) {
    const { text, calls } = extractTextToolCalls(src, TOOLS, opts)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].name, "Bash")
    assert.deepEqual(calls[0].arguments, { command, description: "查看日志" })
    assert.equal(text, "")
  }
})

test("截断 JSON 后带 </tool_call> 闭合标签也能还原（2027-01-02 会话 14:37 实拍）", () => {
  const full = JSON.stringify({
    name: "Bash",
    arguments: {
      command: `curl -s "https://usemagpie.ai/api/plugins/tagged" -o /tmp/out.json`,
      description: "再次查询 usemagpie.ai 索引的生成时间是否更新",
    },
  })
  // 缺外层 `}`，但后面有闭合标签（解析失败时 stripOrphanCloseTags 会把标签剥掉）。
  const src = `<tool_call>${full.slice(0, -1)}</tool_call>`
  for (const opts of [{}, { useLibrary: false }]) {
    const { text, calls } = extractTextToolCalls(src, TOOLS, opts)
    assert.equal(calls.length, 1, JSON.stringify(opts))
    assert.equal(calls[0].name, "Bash")
    assert.match(calls[0].arguments.command, /usemagpie\.ai/)
    assert.equal(calls[0].arguments.description, "再次查询 usemagpie.ai 索引的生成时间是否更新")
    assert.equal(text, "")
  }
  const withTail = `${src}\n后面的话`
  const r2 = extractTextToolCalls(withTail, TOOLS, { useLibrary: false })
  assert.equal(r2.calls.length, 1)
  assert.equal(r2.text, "后面的话")
})

test("白名单护栏：未提供的工具调用保留为正文，不被还原", () => {
  const src =
    '前文\n<tool_call>{"name":"delete_everything","arguments":{"path":"/"}}</tool_call>\n' +
    '<tool_call>{"name":"read","arguments":{"path":"/ok.txt"}}</tool_call>'
  const { text, calls } = extract(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.match(text, /delete_everything/)
  assert.ok(!text.includes('"path":"/ok.txt"'))
})

test("大小写解析到本轮提供的工具名", () => {
  const src = '<tool_call>{"name":"bash","arguments":{"command":"pwd"}}</tool_call>'
  const { calls } = extract(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
})

test("未闭合/损坏的 <tool_call> 不会被 JSON fallback 二次误解析", () => {
  const src = '<tool_call>{"name":"read","arguments":{"path":"/a.txt"}} extra</tool_call>'
  const { text, calls } = extract(src)
  assert.equal(calls.length, 0)
  assert.ok(text.includes('"path":"/a.txt"'))
})

test("ReAct Action/Action Input 格式（bash 裸命令）", () => {
  const src = "先查一下。\nAction: Bash\nAction Input: ls -la /tmp"
  const { text, calls } = extract(src)
  assert.equal(text, "先查一下。")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "ls -la /tmp" })
})

test("Python 函数调用语法：call: 前缀可解析，赋值语句不误解析", () => {
  const r1 = extract('call: read(path="/py.txt", limit=5)')
  assert.equal(r1.calls.length, 1)
  assert.deepEqual(r1.calls[0].arguments, { path: "/py.txt", limit: 5 })

  const r2 = extract('x = read(path="/py.txt")')
  assert.equal(r2.calls.length, 0)
})

test("引号里的其他方言标记不误解析", () => {
  const samples = [
    "const s = '[TOOL_CALLS] [{\"name\":\"read\",\"arguments\":{\"path\":\"/q.txt\"}}]'",
    "const s = '<|action_start|><|action_name|>read<|action_args|>{\"path\":\"/q.txt\"}<|action_end|>'",
    "const s = '<|python_tag|>read(path=\"/q.txt\")<|eom_id|>'",
    "const s = 'Action: read\\nAction Input: {\"path\":\"/q.txt\"}'",
  ]
  for (const src of samples) {
    const { calls, text } = extract(src)
    assert.equal(calls.length, 0, src)
    assert.equal(text, src, src)
  }
  const prose = 'It\'s a normal note: {"name":"read","arguments":{"path":"/p.txt"}}'
  assert.equal(extract(prose).calls.length, 1)
})

test("StreamingTextCallParser：普通文本立即产出，标记前缀与调用先扣留后收尾", () => {
  const parser = new StreamingTextCallParser(TOOLS)
  assert.deepEqual(parser.feed("你好"), [{ type: "text", text: "你好" }])
  assert.deepEqual(parser.feed("，世界<"), [{ type: "text", text: "，世界" }])
  assert.deepEqual(parser.feed("tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"/s.txt\"}}</tool_call>"), [])
  const events = parser.finish()
  assert.equal(events.length, 1)
  assert.equal(events[0].type, "tool_call")
  assert.equal(events[0].call.name, "read")
  assert.deepEqual(events[0].call.arguments, { path: "/s.txt" })
})

test("StreamingTextCallParser：引号里的标记仍按正文流式输出", () => {
  const parser = new StreamingTextCallParser(TOOLS)
  const out = []
  out.push(...parser.feed("示例：'<tool_call>"))
  out.push(...parser.feed("{\"name\":\"read\",\"arguments\":{\"path\":\"/quoted\"}}</tool_call>'"))
  out.push(...parser.finish())
  assert.equal(out.filter((e) => e.type === "tool_call").length, 0)
  assert.equal(out.filter((e) => e.type === "text").map((e) => e.text).join(""), "示例：'<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"/quoted\"}}</tool_call>'")
})

test("restoreTextBridgeResponse：SSE 普通正文在 finish 前就增量透出，调用在收尾还原", async () => {
  const enc = new TextEncoder()
  const sse = (delta, finish = null) =>
    `data: ${JSON.stringify({
      id: "x",
      object: "chat.completion.chunk",
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`
  let ctrl
  const upstream = new ReadableStream({
    start(c) {
      ctrl = c
      c.enqueue(enc.encode(sse({ content: "先输出正文" })))
    },
  })
  const res = new Response(upstream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = await restoreTextBridgeResponse(res, { wantsStream: true, tools: TOOLS })
  const reader = out.body.getReader()
  const dec = new TextDecoder()
  const first = await reader.read()
  const firstText = dec.decode(first.value, { stream: true })
  assert.match(firstText, /先输出正文/)
  assert.ok(!firstText.includes("finish_reason\":\"stop"))

  // Finish the upstream later with a GLM-style call split across chunks.
  ctrl.enqueue(
    enc.encode(
      sse({ content: "\n<tool_call>Bash<arg_key>command</arg_key><arg_value>pwd" }),
    ),
  )
  ctrl.enqueue(enc.encode(sse({ content: "</arg_value></tool_call>" })))
  ctrl.enqueue(enc.encode(sse({}, "stop")))
  ctrl.enqueue(enc.encode("data: [DONE]\n\n"))
  ctrl.close()

  let rest = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    rest += dec.decode(value, { stream: true })
  }
  rest += dec.decode()
  let content = "先输出正文"
  let finish = null
  const toolCalls = []
  for (const line of rest.split("\n")) {
    if (!line.startsWith("data:")) continue
    const p = line.slice(5).trim()
    if (!p || p === "[DONE]") continue
    const d = JSON.parse(p)
    const ch = d.choices?.[0]
    if (ch?.finish_reason) finish = ch.finish_reason
    if (typeof ch?.delta?.content === "string") content += ch.delta.content
    if (Array.isArray(ch?.delta?.tool_calls)) toolCalls.push(...ch.delta.tool_calls)
  }
  assert.equal(finish, "tool_calls")
  assert.equal(toolCalls.length, 1)
  assert.equal(toolCalls[0].function.name, "Bash")
  assert.deepEqual(JSON.parse(toolCalls[0].function.arguments), { command: "pwd" })
  assert.match(content, /先输出正文/)
  assert.ok(!content.includes("<arg_key>"))
})
