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

// ---------------------------------------------------------------------------
// zhuweiyou/magpie-marvis issue regressions (#54 / #50 / #41 / #35)
// ---------------------------------------------------------------------------

const ZW_PWSH_TOOL = {
  type: "function",
  function: {
    name: "pwsh",
    parameters: {
      type: "object",
      properties: { command: { type: "string" }, description: { type: "string" } },
      required: ["command"],
    },
  },
}
const ZW_READ_TOOL = {
  type: "function",
  function: {
    name: "Read",
    parameters: {
      type: "object",
      properties: { file_path: { type: "string" }, limit: { type: "number" }, offset: { type: "number" } },
      required: ["file_path"],
    },
  },
}
const ZW_GREP_TOOL = {
  type: "function",
  function: {
    name: "grep",
    parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } } },
  },
}

test("issue #54-1：arguments 键缺冒号 + 裸引号命令也能还原", () => {
  const src =
    '<tool_call>{"name":"Bash","arguments"{"command":"cd F:/code/demo && for i in $(seq 1 150); do line="$(date +%H:%M:%S)"; j=$(grep -o \'"jobId":"[^"]*"\' "$D/active.json" | cut -d\'"\' -f4); echo "$line"; done; awk \'{$1=""; print}\' "$OUT"","description":"采样并记录每个槽的 jobId","timeout_ms":240000,"run_in_background":false}}'
  const { text, calls } = extractTextToolCalls(src, TOOLS)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.match(calls[0].arguments.command, /awk '\{\$1=""; print\}' "\$OUT"/)
  assert.equal(calls[0].arguments.description, "采样并记录每个槽的 jobId")
  assert.equal(calls[0].arguments.timeout_ms, 240000)
  assert.equal(calls[0].arguments.run_in_background, false)
  assert.equal(text, "")
})

test("issue #54-2：无外层壳的裸 parameter 块（arguments 在前 name 在后）", () => {
  const src = String.raw`远端分支已随合并自动删除，本地残留分支由看板 worktree 持有，不强行删除。现在更新记忆。 <parameter name="arguments">{"file_path":"C:\Users\demo\.config\app\MEMORY.md","limit":10,"offset":1}</parameter> <parameter name="name">Read</parameter>`
  const { text, calls } = extractTextToolCalls(src, [ZW_READ_TOOL])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Read")
  assert.deepEqual(calls[0].arguments, {
    file_path: "C:\\Users\\demo\\.config\\app\\MEMORY.md",
    limit: 10,
    offset: 1,
  })
  assert.equal(text, "远端分支已随合并自动删除，本地残留分支由看板 worktree 持有，不强行删除。现在更新记忆。")
})

test("issue #54-2：name 在前也能还原，且不是白名单工具时不误吞", () => {
  const src =
    '现在保存。 <parameter name="name">Read</parameter> <parameter name="arguments">{"file_path":"/tmp/a.txt"}</parameter>'
  const ok = extractTextToolCalls(src, [ZW_READ_TOOL])
  assert.equal(ok.calls.length, 1)
  assert.deepEqual(ok.calls[0].arguments, { file_path: "/tmp/a.txt" })
  assert.equal(ok.text, "现在保存。")

  const bad =
    '示例： <parameter name="name">delete_all</parameter> <parameter name="arguments">{"file_path":"/tmp/a.txt"}</parameter>'
  const r = extractTextToolCalls(bad, [ZW_READ_TOOL])
  assert.equal(r.calls.length, 0)
  assert.match(r.text, /delete_all/)
})

test("issue #54-2：流式输入也能扣留裸 parameter 块并还原", () => {
  const parser = new StreamingTextCallParser([ZW_READ_TOOL])
  const full = String.raw`现在更新记忆。 <parameter name="arguments">{"file_path":"C:\Users\demo\MEMORY.md","limit":10}</parameter> <parameter name="name">Read</parameter>`
  const events = []
  events.push(...parser.feed(full.slice(0, 8)))
  events.push(...parser.feed(full.slice(8)))
  events.push(...parser.finish())
  assert.equal(events.filter((e) => e.type === "tool_call").length, 1)
  assert.equal(events.filter((e) => e.type === "tool_call")[0].call.name, "Read")
  assert.equal(events.filter((e) => e.type === "text").map((e) => e.text).join(""), "现在更新记忆。 ")
})

test("issue #50：非法反斜杠转义保留原义，不整块泄漏也不丢反斜杠", () => {
  const bs = String.fromCharCode(92)
  const closed = `<tool_call>{"name":"pwsh","arguments":{"command":"cd E:${bs}docs"}}</tool_call>`
  const r1 = extractTextToolCalls(closed, [ZW_PWSH_TOOL])
  assert.equal(r1.calls.length, 1)
  assert.equal(r1.calls[0].arguments.command, `cd E:${bs}docs`)
  assert.equal(r1.text, "")

  const regexCall = `<tool_call>{"name":"pwsh","arguments":{"command":"node -e \\"if(/<tool_call${bs}s+name=/.test(b))\\""}}</tool_call>`
  const r2 = extractTextToolCalls(regexCall, [ZW_PWSH_TOOL])
  assert.equal(r2.calls.length, 1)
  assert.match(r2.calls[0].arguments.command, new RegExp(`<tool_call${bs}${bs}s\\+name=`))

  const unclosed = `<tool_call>{"name":"pwsh","arguments":{"command":"cd E:${bs}docs"}`
  const r3 = extractTextToolCalls(unclosed, [ZW_PWSH_TOOL])
  assert.equal(r3.calls.length, 1)
  assert.equal(r3.calls[0].arguments.command, `cd E:${bs}docs`)
})

test("issue #35：DSML arguments 双层壳 / 属性 arguments / 三层壳 / 杂交标签", () => {
  const d = "<" + "|DSML| "
  const dc = "</" + "|DSML| "
  const dsmlObj = `${d}invoke name="pwsh">${d}parameter name="arguments" string="false">{"command":"ls","description":"list"}${dc}parameter>${dc}invoke>`
  const r1 = extractTextToolCalls(dsmlObj, [ZW_PWSH_TOOL])
  assert.deepEqual(r1.calls[0].arguments, { command: "ls", description: "list" })

  const dsmlStr = `${d}invoke name="pwsh">${d}parameter name="arguments" string="true">{"command":"ls","description":"list"}${dc}parameter>${dc}invoke>`
  const r2 = extractTextToolCalls(dsmlStr, [ZW_PWSH_TOOL])
  assert.deepEqual(r2.calls[0].arguments, { command: "ls", description: "list" })

  const attr = `<tool_call name="pwsh" arguments='{"arguments":{"command":"ls","description":"list"}}'></tool_call>`
  const r3 = extractTextToolCalls(attr, [ZW_PWSH_TOOL])
  assert.deepEqual(r3.calls[0].arguments, { command: "ls", description: "list" })
  assert.equal(r3.text, "")

  const nested =
    '<tool_call>{"name":"pwsh","arguments":{"arguments":{"arguments":{"command":"ls","description":"list"}}}}</tool_call>'
  const r4 = extractTextToolCalls(nested, [ZW_PWSH_TOOL])
  assert.deepEqual(r4.calls[0].arguments, { command: "ls", description: "list" })

  const hybrid = '<tool invoke name="grep" arguments="{}">'
  const r5 = extractTextToolCalls(hybrid, [ZW_GREP_TOOL])
  assert.equal(r5.calls.length, 1)
  assert.equal(r5.calls[0].name, "grep")
  assert.deepEqual(r5.calls[0].arguments, {})
  assert.equal(r5.text, "")
})

const GUARD_TOOLS = [...TOOLS, ZW_PWSH_TOOL]

test("issue #41：块尾幻觉闭合标签被吞掉，普通 XML 与远处标签不受影响", () => {
  const base = '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>'
  const r1 = extractTextToolCalls(`${base}\n\n</result_removed>`, TOOLS)
  assert.equal(r1.calls.length, 1)
  assert.equal(r1.text, "")

  const r2 = extractTextToolCalls(
    '根本原因已经查清了。现在清理之前那条测试记忆。\n\n' + base + "\n</result_removed>",
    TOOLS,
  )
  assert.equal(r2.calls.length, 1)
  assert.equal(r2.text, "根本原因已经查清了。现在清理之前那条测试记忆。")

  const r3 = extractTextToolCalls(
    '<tool_call>{"command":"ls","description":"列目录"}</tool_call>\n</result_removed>',
    TOOLS,
  )
  assert.equal(r3.calls.length, 1)
  assert.equal(r3.calls[0].name, "Bash")
  assert.equal(r3.text, "")

  const twoBlocks =
    base + "\n</result_removed>\n" +
    '<tool_call>{"name":"Bash","arguments":{"command":"pwd"}}</tool_call>\n</other_gone>'
  const r4 = extractTextToolCalls(twoBlocks, TOOLS)
  assert.equal(r4.calls.length, 2)
  assert.equal(r4.text, "")

  const r5 = extractTextToolCalls(
    '<tool_call name="Bash">{"command":"ls"}\n</result_removed>',
    TOOLS,
  )
  assert.equal(r5.calls.length, 1)
  assert.equal(r5.text, "")

  const r6 = extractTextToolCalls(
    '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>\n<config>\n</config>',
    TOOLS,
  )
  assert.equal(r6.calls.length, 1)
  assert.match(r6.text, /<config>[\s\S]*<\/config>/)

  const r7 = extractTextToolCalls("只是引用了一个标签：</result_removed>", TOOLS)
  assert.equal(r7.calls.length, 0)
  assert.equal(r7.text, "只是引用了一个标签：</result_removed>")

  const far =
    base + "\n\n再补充一句结论。\n\n</result_removed>"
  const r8 = extractTextToolCalls(far, TOOLS)
  assert.equal(r8.calls.length, 1)
  assert.match(r8.text, /再补充一句结论。[\s\S]*<\/result_removed>/)

  const dsml =
    '<|DSML| invoke name="Bash">\n<|DSML| parameter name="command" string="true">ls</|DSML| parameter>\n</|DSML| invoke>\n</result_removed>'
  const r9 = extractTextToolCalls(dsml, TOOLS)
  assert.equal(r9.calls.length, 1)
  assert.equal(r9.text, "")
})

test("Markdown 代码围栏里的工具调用示例不会被执行，围栏内容保持原样", () => {
  const example =
    '````text\n下面是协议示例（只是文本，不要执行）：\n' +
    '<tool_call>{"name":"Bash","arguments":{"command":"echo SHOULD_NOT_RUN"}}</tool_call>\n' +
    '结束\n````'
  const src = `example.txt 的内容原样如下：\n\n${example}\n\n以上为示例文本。`
  const r = extractTextToolCalls(src, TOOLS)
  assert.equal(r.calls.length, 0)
  assert.equal(r.text, src.trim())

  const dsmlExample =
    '```text\n<|DSML| invoke name="Bash"><|DSML| parameter name="command" string="true">ls</|DSML| parameter></|DSML| invoke>\n```'
  const r2 = extractTextToolCalls(`说明：\n${dsmlExample}`, TOOLS)
  assert.equal(r2.calls.length, 0)
  assert.equal(r2.text, `说明：\n${dsmlExample}`)
})

test("围栏示例与真实工具调用同时存在时只执行真实块", () => {
  const example = '```text\n<tool_call>{"name":"Bash","arguments":{"command":"echo fake"}}</tool_call>\n```'
  const real = '<tool_call>{"name":"Bash","arguments":{"command":"echo real"}}</tool_call>'
  const src = `${example}\n\n实际执行：\n${real}`
  const r = extractTextToolCalls(src, TOOLS)
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].arguments.command, "echo real")
  assert.equal(r.text, `${example}\n\n实际执行：`)
})

test("纯 JSON 代码围栏工具调用仍然兼容，非调用 JSON 围栏保持原样", () => {
  const callFence = '说明\n```json\n{"name":"read","arguments":{"path":"/f.txt"}}\n```'
  const r = extractTextToolCalls(callFence, TOOLS)
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, "read")
  assert.equal(r.text, "说明")

  const dataFence = '示例配置：\n```json\n{"name":"demo","version":"1.0.0"}\n```'
  const r2 = extractTextToolCalls(dataFence, TOOLS)
  assert.equal(r2.calls.length, 0)
  assert.equal(r2.text, dataFence)
})

test("行内反引号里的工具调用示例不误触发，后面真实块仍解析", () => {
  const inline = "示例：`前缀 <tool_call>{\"name\":\"Bash\",\"arguments\":{\"command\":\"echo fake\"}}</tool_call> 后缀` 只是文本"
  const r = extractTextToolCalls(inline, TOOLS)
  assert.equal(r.calls.length, 0)
  assert.equal(r.text, inline)

  const real = '<tool_call>{"name":"Bash","arguments":{"command":"echo real"}}</tool_call>'
  const r2 = extractTextToolCalls(`${inline}\n${real}`, TOOLS)
  assert.equal(r2.calls.length, 1)
  assert.equal(r2.calls[0].arguments.command, "echo real")
  assert.equal(r2.text, inline)
})

test("StreamingTextCallParser：跨分片代码围栏里的工具调用示例不触发，围栏原文完整输出", () => {
  const parser = new StreamingTextCallParser(GUARD_TOOLS)
  const chunks = [
    "示例：\n````text\n下面是协议示例：\n<tool_",
    'call>{"name":"pwsh","arguments":{"command":"echo fake"}}</tool_call>\n结束\n````\n这是说明文本。',
  ]
  const out = []
  for (const c of chunks) out.push(...parser.feed(c))
  out.push(...parser.finish())
  assert.equal(out.filter((e) => e.type === "tool_call").length, 0)
  const text = out.filter((e) => e.type === "text").map((e) => e.text).join("")
  assert.equal(
    text,
    "示例：\n````text\n下面是协议示例：\n<tool_call>{\"name\":\"pwsh\",\"arguments\":{\"command\":\"echo fake\"}}</tool_call>\n结束\n````\n这是说明文本。",
  )
})

test("StreamingTextCallParser：围栏示例后紧跟真实调用时只解析真实调用", () => {
  const parser = new StreamingTextCallParser(TOOLS)
  const out = []
  out.push(...parser.feed("示例：\n```text\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"/fake\"}}</tool_call>\n```\n"))
  out.push(...parser.feed('<tool_call>{"name":"read","arguments":{"path":"/real"}}</tool_call>'))
  out.push(...parser.finish())
  const calls = out.filter((e) => e.type === "tool_call").map((e) => e.call)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.path, "/real")
  const text = out.filter((e) => e.type === "text").map((e) => e.text).join("")
  assert.equal(text, "示例：\n```text\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"/fake\"}}</tool_call>\n```\n")
})

test("StreamingTextCallParser：跨分片行内反引号里的调用示例不触发", () => {
  const parser = new StreamingTextCallParser(TOOLS)
  const out = []
  out.push(...parser.feed("示例：`前缀 <tool_"))
  out.push(...parser.feed('call>{"name":"read","arguments":{"path":"/fake"}}</tool_call> 后缀` 只是文本'))
  out.push(...parser.finish())
  assert.equal(out.filter((e) => e.type === "tool_call").length, 0)
  assert.equal(
    out.filter((e) => e.type === "text").map((e) => e.text).join(""),
    "示例：`前缀 <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"/fake\"}}</tool_call> 后缀` 只是文本",
  )
})

test("Markdown 缩进代码块里的工具调用示例不会被执行，内容保持原样", () => {
  const src =
    "以下是 example.txt 的原文：\n\n" +
    "    下面是协议示例（只是文本，不要执行）：\n" +
    '    <tool_call>{"name":"pwsh","arguments":{"command":"Write-Output SHOULD_NOT_RUN"}}</tool_call>\n' +
    "    结束\n\n" +
    "以上是示例文本。"
  const r = extractTextToolCalls(src, GUARD_TOOLS)
  assert.equal(r.calls.length, 0)
  assert.equal(r.text, src.trim())

  const streamed = new StreamingTextCallParser(GUARD_TOOLS)
  const out = []
  for (let i = 0; i < src.length; i += 7) out.push(...streamed.feed(src.slice(i, i + 7)))
  out.push(...streamed.finish())
  assert.equal(out.filter((e) => e.type === "tool_call").length, 0)
  assert.equal(out.filter((e) => e.type === "text").map((e) => e.text).join(""), src)
})

test("缩进代码块里的纯 JSON 不会被当作工具调用", () => {
  const src = '示例配置：\n\n    {"name":"read","arguments":{"path":"/fake"}}\n\n结束'
  const r = extractTextToolCalls(src, TOOLS)
  assert.equal(r.calls.length, 0)
  assert.equal(r.text, src.trim())
})

test("HTML pre/code 块里的工具调用示例不会被执行，内容保持原样", () => {
  const src =
    "原文：\n<pre><code>下面是协议示例：\n" +
    '<tool_call>{"name":"pwsh","arguments":{"command":"Write-Output SHOULD_NOT_RUN"}}</tool_call>\n' +
    "结束</code></pre>\n以上是示例文本。"
  const r = extractTextToolCalls(src, GUARD_TOOLS)
  assert.equal(r.calls.length, 0)
  assert.equal(r.text, src.trim())

  const streamed = new StreamingTextCallParser(GUARD_TOOLS)
  const out = []
  for (let i = 0; i < src.length; i += 6) out.push(...streamed.feed(src.slice(i, i + 6)))
  out.push(...streamed.finish())
  assert.equal(out.filter((e) => e.type === "tool_call").length, 0)
  assert.equal(out.filter((e) => e.type === "text").map((e) => e.text).join(""), src)

  const inline = '说明 <code><tool_call>{"name":"pwsh","arguments":{"command":"echo fake"}}</tool_call></code> 结束'
  const r2 = extractTextToolCalls(inline, GUARD_TOOLS)
  assert.equal(r2.calls.length, 0)
  assert.equal(r2.text, inline)
})

test("HTML code 块之后的真实工具调用仍能解析", () => {
  const src =
    '<pre><code><tool_call>{"name":"pwsh","arguments":{"command":"echo fake"}}</tool_call></code></pre>\n' +
    '<tool_call>{"name":"pwsh","arguments":{"command":"echo real"}}</tool_call>'
  const r = extractTextToolCalls(src, GUARD_TOOLS)
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].arguments.command, "echo real")
  assert.equal(r.text, '<pre><code><tool_call>{"name":"pwsh","arguments":{"command":"echo fake"}}</tool_call></code></pre>')
})

test("Markdown 引用块与列表项中的工具调用示例不会被执行，纯文本保留", () => {
  const src =
    "> 下面是示例：\n" +
    '> <tool_call>{"name":"pwsh","arguments":{"command":"Write-Output SHOULD_NOT_RUN"}}</tool_call>\n' +
    "> 结束"
  const r = extractTextToolCalls(src, GUARD_TOOLS)
  assert.equal(r.calls.length, 0)
  assert.equal(r.text, src)

  const listSrc =
    "示例如下：\n" +
    '- <tool_call>{"name":"pwsh","arguments":{"command":"Write-Output SHOULD_NOT_RUN"}}</tool_call>\n' +
    "1. <tool_call>{\"name\":\"pwsh\",\"arguments\":{\"command\":\"echo fake\"}}</tool_call>"
  const r2 = extractTextToolCalls(listSrc, GUARD_TOOLS)
  assert.equal(r2.calls.length, 0)
  assert.equal(r2.text, listSrc)

  const streamed = new StreamingTextCallParser(GUARD_TOOLS)
  const out = []
  for (let i = 0; i < src.length; i += 5) out.push(...streamed.feed(src.slice(i, i + 5)))
  out.push(...streamed.finish())
  assert.equal(out.filter((e) => e.type === "tool_call").length, 0)
  assert.equal(out.filter((e) => e.type === "text").map((e) => e.text).join(""), src)
})

test("反斜杠转义后的工具调用示例不执行，未转义的真实调用仍解析", () => {
  const escaped =
    '说明：\\<tool_call>{"name":"pwsh","arguments":{"command":"Write-Output SHOULD_NOT_RUN"}}</tool_call>'
  const r = extractTextToolCalls(escaped, GUARD_TOOLS)
  assert.equal(r.calls.length, 0)
  assert.equal(r.text, escaped)

  const real = '<tool_call>{"name":"pwsh","arguments":{"command":"echo real"}}</tool_call>'
  const r2 = extractTextToolCalls(`${escaped}\n${real}`, GUARD_TOOLS)
  assert.equal(r2.calls.length, 1)
  assert.equal(r2.calls[0].arguments.command, "echo real")
  assert.equal(r2.text, escaped)
})

test("引用块示例之后另起一行的真实调用仍解析", () => {
  const src =
    '> <tool_call>{"name":"pwsh","arguments":{"command":"echo fake"}}</tool_call>\n' +
    '<tool_call>{"name":"pwsh","arguments":{"command":"echo real"}}</tool_call>'
  const r = extractTextToolCalls(src, GUARD_TOOLS)
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].arguments.command, "echo real")
  assert.equal(r.text, '> <tool_call>{"name":"pwsh","arguments":{"command":"echo fake"}}</tool_call>')
})

test("正文行内提及 <code> 标签不会把后面的真实工具调用屏蔽掉", () => {
  const src =
    "可以先用 `<code>` 标签包起来，另外 <pre></pre> 也是标签例子。\n" +
    '<tool_call>{"name":"pwsh","arguments":{"command":"echo real"}}</tool_call>'
  const r = extractTextToolCalls(src, GUARD_TOOLS)
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].arguments.command, "echo real")
})

test("混合格式 <tool_call name=\"X\"><arguments>JSON</arguments></tool_call> 可解析且不残留正文", () => {
  const tools = [
    ...GUARD_TOOLS,
    {
      type: "function",
      function: {
        name: "Write",
        parameters: {
          type: "object",
          properties: { file_path: { type: "string" }, content: { type: "string" } },
          required: ["file_path", "content"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "WebFetch",
        parameters: { type: "object", properties: { url: { type: "string" }, prompt: { type: "string" } } },
      },
    },
  ]
  const raw =
    '<tool_call>{"name":"Bash","arguments":{"command":"echo one"}}</tool_call>\n' +
    '<tool_call name="Write"><arguments>{"file_path":"C:\\\\code\\\\pigman18\\\\.tool-verify-20270102\\\\不存在的子目录\\\\nested.txt","content":"nested write test"}</arguments></tool_call>\n' +
    '<｜｜DSML｜｜ calls>\n' +
    '<｜｜DSML｜｜ invoke name="WebFetch">\n' +
    '<｜｜DSML｜｜ parameter name="url" string="true">https://www.baidu.com</｜｜DSML｜｜ parameter>\n' +
    '</｜｜DSML｜｜ invoke>\n' +
    '</｜｜DSML｜｜ calls>'
  const r = extractTextToolCalls(raw, tools)
  assert.deepEqual(r.calls.map((c) => c.name).sort(), ["Bash", "WebFetch", "Write"])
  const write = r.calls.find((c) => c.name === "Write")
  assert.equal(write.arguments.content, "nested write test")
  assert.match(write.arguments.file_path, /不存在的子目录\\nested\.txt$/)
  assert.ok(!r.text.includes("<tool_call"))
  assert.ok(r.text.trim() === "")

  const streamed = new StreamingTextCallParser(tools)
  const events = [...streamed.feed(raw), ...streamed.finish()]
  assert.deepEqual(
    events.filter((e) => e.type === "tool_call").map((e) => e.call.name).sort(),
    ["Bash", "WebFetch", "Write"],
  )
  assert.ok(!events.filter((e) => e.type === "text").map((e) => e.text).join("").includes("<tool_call"))
})

test("混合格式 arguments 内是完整调用对象时仍取名字并解包", () => {
  const tools = [TOOLS[0], { type: "function", function: { name: "Write", parameters: { type: "object", properties: { file_path: { type: "string" }, content: { type: "string" } }, required: ["file_path", "content"] } } }]
  const raw =
    '<tool_call name="Write"><arguments>{"name":"Write","arguments":{"file_path":"a.txt","content":"hi"}}</arguments></tool_call>'
  const r = extractTextToolCalls(raw, tools)
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].name, "Write")
  assert.deepEqual(r.calls[0].arguments, { file_path: "a.txt", content: "hi" })
  assert.equal(r.text, "")
})
