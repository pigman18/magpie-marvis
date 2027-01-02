process.env.MARVIS_REQ_GATE_DISABLE = "1"
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loaderHook } from "../src/hooks/loader.mjs"
import {
  HELLO_SYSTEM,
  OBSERVATION_SYSTEM,
  OBSERVATION_ROLE_PROMPT,
  prepareTextBridgeRequest,
  extractTextBridgeCalls,
  restoreTextBridgeCompletion,
  restoreTextBridgeResponse,
  escapeMagpieTextCalls,
} from "../src/marvis/text-bridge.mjs"

const MODEL = "main-auto"
const TOOL_READ = {
  type: "function",
  function: {
    name: "read",
    description: "读文件",
    parameters: { type: "object", properties: { path: { type: "string" } } },
  },
}
const TOOL_BASH = {
  type: "function",
  function: {
    name: "Bash",
    description: "执行命令",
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
}

// ---------------------------------------------------------------------------
// 请求侧：prepareTextBridgeRequest
// ---------------------------------------------------------------------------

test("prepareTextBridgeRequest：system 固定 read_file Observation 模板，原 system 折进前置 user", () => {
  const json = {
    model: MODEL,
    messages: [
      { role: "system", content: "你是助手" },
      { role: "user", content: "你好" },
    ],
  }
  const out = prepareTextBridgeRequest(json)
  assert.notEqual(out, json)
  assert.equal(out.messages[0].role, "system")
  assert.equal(out.messages[0].content, OBSERVATION_SYSTEM)
  assert.equal(out.messages[1].role, "user")
  assert.match(out.messages[1].content, /你是助手/)
  assert.equal(out.messages[2].content, `你好\n\n${OBSERVATION_ROLE_PROMPT}`)
  assert.equal(out.tools, undefined)
})

test("prepareTextBridgeRequest：tools 折成协议文本追加到最后一条 user，tools / tool_choice 被删", () => {
  const json = {
    model: MODEL,
    messages: [{ role: "user", content: "读文件" }],
    tools: [TOOL_READ],
    tool_choice: "auto",
  }
  const out = prepareTextBridgeRequest(json)
  assert.equal(out.messages[0].content, OBSERVATION_SYSTEM)
  assert.deepEqual(out.messages.map((m) => m.role), ["system", "user"])
  assert.match(out.messages[1].content, /^读文件\n\n## Tools \(text bridge\)/)
  assert.ok(out.messages[1].content.endsWith(OBSERVATION_ROLE_PROMPT))
  assert.match(out.messages[1].content, /- read/)
  assert.match(out.messages[1].content, /parameters: /)
  assert.equal(out.tools, undefined)
  assert.equal("tool_choice" in out, false)
})

test("prepareTextBridgeRequest：历史 tool_calls / tool 结果摊平成文本", () => {
  const json = {
    model: MODEL,
    messages: [
      { role: "user", content: "读文件" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"/tmp/a.txt"}' } }],
      },
      { role: "tool", tool_call_id: "c1", content: "hello" },
      { role: "user", content: "继续" },
    ],
    tools: [TOOL_READ],
  }
  const out = prepareTextBridgeRequest(json)
  assert.deepEqual(
    out.messages.map((m) => m.role),
    ["system", "user", "assistant", "user", "user"],
  )
  const assistant = out.messages[2]
  assert.equal(assistant.tool_calls, undefined)
  assert.equal(assistant.content, '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>')
  const toolMsg = out.messages[3]
  assert.equal(toolMsg.content, "<tool_result>hello</tool_result>")
  assert.match(out.messages[4].content, /^继续\n\n## Tools \(text bridge\)/)
  assert.ok(out.messages[4].content.endsWith(OBSERVATION_ROLE_PROMPT))
})

test("prepareTextBridgeRequest：tool_choice:none 不注入协议文本，仍删 tools", () => {
  const json = {
    model: MODEL,
    messages: [{ role: "user", content: "hi" }],
    tools: [TOOL_READ],
    tool_choice: "none",
  }
  const out = prepareTextBridgeRequest(json)
  assert.deepEqual(out.messages.map((m) => m.role), ["system", "user"])
  assert.equal(out.messages[0].content, OBSERVATION_SYSTEM)
  assert.equal(out.messages[1].content, `hi\n\n${OBSERVATION_ROLE_PROMPT}`)
  assert.equal(out.tools, undefined)
  assert.equal(out.tool_choice, undefined)
})

test("prepareTextBridgeRequest：Anthropic 形态 tool_choice:{type:none} 同样不注入协议", () => {
  const json = {
    model: MODEL,
    messages: [{ role: "user", content: "hi" }],
    tools: [TOOL_READ],
    tool_choice: { type: "none" },
  }
  const out = prepareTextBridgeRequest(json)
  assert.deepEqual(out.messages.map((m) => m.role), ["system", "user"])
  assert.equal(out.messages[1].content, `hi\n\n${OBSERVATION_ROLE_PROMPT}`)
  assert.equal(out.tools, undefined)
})

test("prepareTextBridgeRequest：无 messages 原样返回同一对象", () => {
  const json = { model: MODEL }
  assert.equal(prepareTextBridgeRequest(json), json)
})

// ---------------------------------------------------------------------------
// 响应侧：纯函数
// ---------------------------------------------------------------------------

test("extractTextBridgeCalls：<tool_call> 块被抽出，正文剥净", () => {
  const { text, calls } = extractTextBridgeCalls(
    '先读一下。\n<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>',
  )
  assert.equal(text, "先读一下。")
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "read", arguments: { path: "/tmp/a.txt" } })
})

test("extractTextBridgeCalls：正文先出现 <tool_call> 字样（引用提交标题）时，后面的真块仍能还原", () => {
  const src =
    "找到了：提交标题是 `fix: 未闭合 <tool_call> 块也能还原成 tool_calls`。先看它改了什么：\n" +
    '<tool_call>{"name":"Bash","arguments":{"command":"git show abc123 --stat","description":"查看改动"}}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "git show abc123 --stat", description: "查看改动" })
  assert.match(text, /未闭合 <tool_call> 块也能还原成 tool_calls/)
  assert.ok(!text.includes('"name":"Bash"'))
})

test("extractTextBridgeCalls：arguments 是 {name, arguments} 外壳时拆开（2027-01-02 实拍）", () => {
  const src =
    '<tool_call>{"name":"Bash","arguments":{"arguments":{"command":"gh pr view 44 --json body","description":"读取 PR 正文"},"name":"Bash"}}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "gh pr view 44 --json body", description: "读取 PR 正文" })
})

test("extractTextBridgeCalls：单键 arguments 套娃也拆开", () => {
  const src = '<tool_call>{"name":"read","arguments":{"arguments":{"path":"/tmp/a.txt"}}}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "read", arguments: { path: "/tmp/a.txt" } })
})

test("extractTextBridgeCalls：arguments 是字符串套娃（JSON 字符串里再包 arguments）也拆开", () => {
  const src = '<tool_call>{"name":"Bash","arguments":"{\\"arguments\\":{\\"command\\":\\"ls\\"}}"}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "Bash", arguments: { command: "ls" } })
})

test("extractTextBridgeCalls：未闭合 <tool_call>（缺最外层 }，无闭合标签，2027-01-02 实拍）也能还原", () => {
  const src =
    '<tool_call>{"name":"Bash","arguments":{"command":"gh pr checks 44 --watch --interval 10","description":"等待 PR 44 的 CI 检查完成","timeout":600000}'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, {
    command: "gh pr checks 44 --watch --interval 10",
    description: "等待 PR 44 的 CI 检查完成",
    timeout: 600000,
  })
})

test("extractTextBridgeCalls：JSON 完整但缺 </tool_call> 也能还原", () => {
  const src = '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "read", arguments: { path: "/tmp/a.txt" } })
})

test("extractTextBridgeCalls：未闭合块后面还有正文时正文保留", () => {
  const src = '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}\n后面的话'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.equal(text, "后面的话")
})

test("extractTextBridgeCalls：不是 JSON 的 <tool_call> 文本原样保留", () => {
  const src = "<tool_call>这里不是 JSON，只是提到了标签"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  assert.equal(text, src)
})

test("extractTextBridgeCalls：无 name 块按本轮 tools schema 唯一匹配推断工具名（2027-01-02 实拍）", () => {
  const src = '<tool_call>{"command":"gh issue view 41","description":"查看 issue 41 内容"}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src, [TOOL_BASH, TOOL_READ])
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "gh issue view 41", description: "查看 issue 41 内容" })
})

test("extractTextBridgeCalls：无 name 块没有 tools 时不猜（原样保留）", () => {
  const src = '<tool_call>{"command":"ls"}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  // </tool_call> 残留会被 stripOrphanCloseTags 剥掉，块本身原样保留
  assert.equal(text, '<tool_call>{"command":"ls"}')
})

test("extractTextBridgeCalls：无 name 块匹配多个工具时不猜", () => {
  const toolA = {
    type: "function",
    function: { name: "A", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
  }
  const toolB = {
    type: "function",
    function: { name: "B", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
  }
  const src = '<tool_call>{"command":"ls"}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src, [toolA, toolB])
  assert.equal(calls.length, 0)
  assert.equal(text, '<tool_call>{"command":"ls"}')
})

test("extractTextBridgeCalls：未闭合的无 name 块连发（2027-01-02 实拍）按 schema 推断还原", () => {
  const src =
    '<tool_call>{"command":"gh issue view 41 --repo zhuweiyou/magpie-marvis 2>&1 | head -60","description":"查看 issue 41 内容"}\n' +
    '<tool_call>{"command":"cd /demo/proj && grep -n \\"sawCall\\" src/marvis/text-bridge.mjs","description":"定位 sawCall 使用点"}'
  const { text, calls } = extractTextBridgeCalls(src, [TOOL_BASH, TOOL_READ])
  assert.equal(calls.length, 2)
  assert.equal(calls[0].name, "Bash")
  assert.equal(calls[1].name, "Bash")
  assert.equal(text, "")
})

test("extractTextBridgeCalls：属性式开标签 <tool_call name=\"Bash\"> + JSON 参数（2027-01-02 实拍）", () => {
  const src =
    '<tool_call name="Bash">{"command":"git diff main...HEAD -- tests/text-bridge.test.mjs","description":"查看测试改动"}'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, {
    command: "git diff main...HEAD -- tests/text-bridge.test.mjs",
    description: "查看测试改动",
  })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：属性式开标签带 </tool_call> 闭合也能还原", () => {
  const src = '<tool_call name="Bash">{"command":"ls"}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "ls" })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：属性式开标签单引号 name 也能还原", () => {
  const src = "<tool_call name='Bash'>{\"command\":\"ls\"}</tool_call>"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.deepEqual(calls[0].arguments, { command: "ls" })
  assert.equal(text, "")
})

test("extractTextBridgeCalls：属性式开标签没有 name 时按本轮 tools schema 推断", () => {
  const src = '<tool_call foo="x">{"command":"ls"}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src, [TOOL_BASH, TOOL_READ])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(text, "")
})

test("extractTextBridgeCalls：引号里的属性式开标签字面量不当成调用", () => {
  const src = "const s = '<tool_call name=\"Bash\">{\"command\":\"ls\"}</tool_call>'"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  assert.equal(text, src)
})

test("extractTextBridgeCalls：引号字符串里的 <tool_call> 字面量不当成调用（2027-01-02 实拍）", () => {
  const src =
    'test("x", () => {\n' +
    "  const src = '<tool_call>{\"name\":\"Bash\",\"arguments\":{\"command\":\"ls\"}}</tool_call>'\n" +
    "})"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  assert.equal(text, src)
})

test("extractTextBridgeCalls：双引号 / 反引号里的 <tool_call> 字面量也不当成调用", () => {
  for (const q of ['"', "`"]) {
    const src = `const s = ${q}<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>${q}`
    const { text, calls } = extractTextBridgeCalls(src)
    assert.equal(calls.length, 0, q)
    assert.equal(text, src, q)
  }
})

test("extractTextBridgeCalls：引号里未闭合的 <tool_call> 字面量也不当成调用", () => {
  const src = "const s = '<tool_call>{\"name\":\"Bash\",\"arguments\":{\"command\":\"ls\"}}"
  const { calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
})

test("extractTextBridgeCalls：不在引号里的 <tool_call> 块仍正常还原（对照组）", () => {
  const src = '看这个：\n<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { name: "Bash", arguments: { command: "ls" } })
  assert.equal(text, "看这个：")
})

test("extractTextBridgeCalls：正文里测试代码字符串含多个 <tool_call> 字面量时一个都不触发（2027-01-02 实拍）", () => {
  const src = [
    'test("a", () => {',
    "  const src = '<tool_call>{\"name\":\"Bash\",\"arguments\":{\"command\":\"ls\"}}</tool_call>'",
    "})",
    'test("b", () => {',
    "  const src = '<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"/tmp/a.txt\"}}</tool_call>'",
    "})",
  ].join("\n")
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  assert.equal(text, src)
})

// 2027-01-02 实拍：模型在 command 里写含 <tool_call>/</tool_call> 字面量的测试脚本，
// 闭合标签用 indexOf 找会被字符串里的字面量提前截断，整块解析失败。
const SCRIPT_WITH_TAGS =
  "cat > /tmp/check.mjs <<'EOF'\n" +
  "const cases = {\n" +
  '  \'A\': \'<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>\',\n' +
  '  \'B\': \'<tool_call name="Bash">{"command":"ls"}</tool_call>\',\n' +
  "}\n" +
  "EOF\n" +
  "node /tmp/check.mjs"

test("extractTextBridgeCalls：JSON 字符串里含 </tool_call> 字面量的闭合块也能还原（2027-01-02 实拍）", () => {
  const src =
    '<tool_call>{"name":"Bash","arguments":{"command":' +
    JSON.stringify(SCRIPT_WITH_TAGS) +
    ',"description":"验证"}}</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(calls[0].arguments.command, SCRIPT_WITH_TAGS)
  assert.equal(calls[0].arguments.description, "验证")
  assert.equal(text, "")
})

test("extractTextBridgeCalls：未闭合块里 JSON 字符串含 </tool_call> 字面量也能还原", () => {
  const src =
    '<tool_call>{"name":"Bash","arguments":{"command":' + JSON.stringify(SCRIPT_WITH_TAGS) + "}"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.command, SCRIPT_WITH_TAGS)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：无 name 块里 JSON 字符串含 </tool_call> 字面量按 schema 推断还原", () => {
  const src = '<tool_call>{"command":' + JSON.stringify(SCRIPT_WITH_TAGS) + "}</tool_call>"
  const { text, calls } = extractTextBridgeCalls(src, [TOOL_BASH, TOOL_READ])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "Bash")
  assert.equal(calls[0].arguments.command, SCRIPT_WITH_TAGS)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：含 </tool_call> 字面量的块后正文保留", () => {
  const src =
    "前文\n" +
    '<tool_call>{"name":"Bash","arguments":{"command":' +
    JSON.stringify(SCRIPT_WITH_TAGS) +
    "}}</tool_call>\n后文"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.command, SCRIPT_WITH_TAGS)
  assert.equal(text, "前文\n\n后文")
})

test("extractTextBridgeCalls：引号里的 <tool_call> 字面量 + 后面含 </tool_call> 字面量的真块仍能还原", () => {
  const src =
    "const s = '<tool_call>{\"name\":\"Bash\",\"arguments\":{\"command\":\"ls\"}}</tool_call>'\n" +
    '<tool_call>{"name":"Bash","arguments":{"command":' +
    JSON.stringify(SCRIPT_WITH_TAGS) +
    "}}</tool_call>"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.command, SCRIPT_WITH_TAGS)
  assert.match(text, /^const s = /)
})

test("extractTextBridgeCalls：JSON 后跟杂字再 </tool_call> 的块不解析（原样保留）", () => {
  const src = '<tool_call>{"name":"Bash","arguments":{"command":"x"}} extra</tool_call>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  assert.equal(text, '<tool_call>{"name":"Bash","arguments":{"command":"x"}} extra')
})

test("extractTextBridgeCalls：合法块尾部重复的 </tool_call> 残留被剥掉（2027-01-02 循环反馈）", () => {
  const src = '<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>' + "</tool_call>".repeat(5)
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 1)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：只有 </tool_call> 重复（没有块）→ text 空、calls 空", () => {
  const src = "</tool_call>".repeat(5)
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  assert.equal(text, "")
})

test("extractTextBridgeCalls：正文里的 </tool_call> 残留剥掉，其余正文保留", () => {
  const src = "先这样。</tool_call>\n</tool_call>后面还有字"
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(calls.length, 0)
  assert.equal(text, "先这样。\n后面还有字")
})

test("prepareTextBridgeRequest：历史 assistant content 里的 </tool_call> 残留被清洗，user 内容不动", () => {
  const json = {
    model: MODEL,
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "好的。</tool_call></tool_call>" },
      { role: "user", content: "继续 </tool_call>" },
    ],
  }
  const out = prepareTextBridgeRequest(json)
  assert.equal(out.messages[1].content, "hi")
  assert.equal(out.messages[2].content, "好的。")
  assert.equal(out.messages[3].content, `继续 </tool_call>\n\n${OBSERVATION_ROLE_PROMPT}`)
})

test("restoreTextBridgeResponse：流式 SSE 里未闭合 <tool_call> 块也能还原成 tool_calls 帧", async () => {
  const chunk = (delta, finish = null) =>
    JSON.stringify({
      id: "x",
      object: "chat.completion.chunk",
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })
  const full =
    '<tool_call>{"name":"Bash","arguments":{"command":"gh pr checks 44 --watch --interval 10","description":"等待 PR 44 的 CI 检查完成","timeout":600000}'
  let src = ""
  for (let i = 0; i < full.length; i += 8) src += `data: ${chunk({ content: full.slice(i, i + 8) })}\n\n`
  src += `data: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const res = new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = await restoreTextBridgeResponse(res, { wantsStream: true })
  const text = await out.text()
  let finish = null
  const callsFound = []
  let content = ""
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue
    const p = line.slice(5).trim()
    if (!p || p === "[DONE]") continue
    const d = JSON.parse(p)
    const ch = d.choices?.[0]
    if (ch?.finish_reason) finish = ch.finish_reason
    if (typeof ch?.delta?.content === "string") content += ch.delta.content
    for (const tc of ch?.delta?.tool_calls ?? []) callsFound.push(tc)
  }
  assert.equal(finish, "tool_calls")
  assert.equal(callsFound.length, 1)
  assert.equal(callsFound[0].function.name, "Bash")
  assert.deepEqual(JSON.parse(callsFound[0].function.arguments), {
    command: "gh pr checks 44 --watch --interval 10",
    description: "等待 PR 44 的 CI 检查完成",
    timeout: 600000,
  })
  assert.equal(content, "")
})

test("extractTextBridgeCalls：DSML invoke 块还原成 calls", () => {
  const src =
    '<|DSML| invoke name="read">\n<|DSML| parameter name="path" string="true">/tmp/a.txt</|DSML| parameter>\n</|DSML| invoke>'
  const { text, calls } = extractTextBridgeCalls(src)
  assert.equal(text, "")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.deepEqual(calls[0].arguments, { path: "/tmp/a.txt" })
})

test("restoreTextBridgeCompletion：<tool_call> 文本还原成标准 tool_calls，正文清空", () => {
  const json = {
    id: "chatcmpl-x",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>',
        },
      },
    ],
  }
  const out = restoreTextBridgeCompletion(json)
  assert.notEqual(out, json)
  assert.equal(out.choices[0].finish_reason, "tool_calls")
  const msg = out.choices[0].message
  assert.equal(msg.content, null)
  assert.equal(msg.tool_calls.length, 1)
  assert.equal(msg.tool_calls[0].function.name, "read")
  assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), { path: "/tmp/a.txt" })
})

test("restoreTextBridgeCompletion：arguments 是 {name, arguments} 外壳时还原成正确参数（2027-01-02 实拍）", () => {
  const json = {
    id: "chatcmpl-x",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content:
            '<tool_call>{"name":"Bash","arguments":{"arguments":{"command":"gh pr view 44 --json body","description":"读取 PR 正文"},"name":"Bash"}}</tool_call>',
        },
      },
    ],
  }
  const out = restoreTextBridgeCompletion(json)
  assert.equal(out.choices[0].finish_reason, "tool_calls")
  const msg = out.choices[0].message
  assert.equal(msg.tool_calls.length, 1)
  assert.equal(msg.tool_calls[0].function.name, "Bash")
  assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), {
    command: "gh pr view 44 --json body",
    description: "读取 PR 正文",
  })
})

test("restoreTextBridgeCompletion：普通文本不改写（返回同一对象）", () => {
  const json = {
    id: "chatcmpl-x",
    object: "chat.completion",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "你好" } }],
  }
  assert.equal(restoreTextBridgeCompletion(json), json)
})

test("restoreTextBridgeResponse：流式 SSE 把 <tool_call> 正文还原成 tool_calls 帧", async () => {
  const chunk = (delta, finish = null) =>
    JSON.stringify({
      id: "x",
      object: "chat.completion.chunk",
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })
  const full = '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 8) src += `data: ${chunk({ content: full.slice(i, i + 8) })}\n\n`
  src += `data: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const res = new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = await restoreTextBridgeResponse(res, { wantsStream: true })
  const text = await out.text()
  let finish = null
  const callsFound = []
  let content = ""
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue
    const p = line.slice(5).trim()
    if (!p || p === "[DONE]") continue
    const d = JSON.parse(p)
    const ch = d.choices?.[0]
    if (ch?.finish_reason) finish = ch.finish_reason
    if (typeof ch?.delta?.content === "string") content += ch.delta.content
    for (const tc of ch?.delta?.tool_calls ?? []) callsFound.push(tc)
  }
  assert.equal(finish, "tool_calls")
  assert.equal(callsFound.length, 1)
  assert.equal(callsFound[0].function.name, "read")
  assert.deepEqual(JSON.parse(callsFound[0].function.arguments), { path: "/tmp/a.txt" })
  assert.ok(!content.includes("<tool_call>"))
})

test("restoreTextBridgeResponse：流式 SSE 无 name 块按 tools 推断还原成 tool_calls 帧", async () => {
  const chunk = (delta, finish = null) =>
    JSON.stringify({
      id: "x",
      object: "chat.completion.chunk",
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })
  const full = '<tool_call>{"command":"ls","description":"列目录"}</tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 8) src += `data: ${chunk({ content: full.slice(i, i + 8) })}\n\n`
  src += `data: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const res = new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = await restoreTextBridgeResponse(res, { wantsStream: true, tools: [TOOL_BASH, TOOL_READ] })
  const text = await out.text()
  let finish = null
  const callsFound = []
  let content = ""
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue
    const p = line.slice(5).trim()
    if (!p || p === "[DONE]") continue
    const d = JSON.parse(p)
    const ch = d.choices?.[0]
    if (ch?.finish_reason) finish = ch.finish_reason
    if (typeof ch?.delta?.content === "string") content += ch.delta.content
    for (const tc of ch?.delta?.tool_calls ?? []) callsFound.push(tc)
  }
  assert.equal(finish, "tool_calls")
  assert.equal(callsFound.length, 1)
  assert.equal(callsFound[0].function.name, "Bash")
  assert.deepEqual(JSON.parse(callsFound[0].function.arguments), { command: "ls", description: "列目录" })
  assert.equal(content, "")
})

test("restoreTextBridgeResponse：流式 SSE 里正文含 <tool_call> 字样 + 真块时仍能还原成 tool_calls 帧", async () => {
  const chunk = (delta, finish = null) =>
    JSON.stringify({
      id: "x",
      object: "chat.completion.chunk",
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })
  const full =
    "找到了：提交标题 `fix: 未闭合 <tool_call> 块也能还原成 tool_calls`。\n" +
    '<tool_call>{"name":"Bash","arguments":{"command":"git show abc123 --stat","description":"查看改动"}}</tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 8) src += `data: ${chunk({ content: full.slice(i, i + 8) })}\n\n`
  src += `data: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`
  const res = new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = await restoreTextBridgeResponse(res, { wantsStream: true })
  const text = await out.text()
  let finish = null
  const callsFound = []
  let content = ""
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue
    const p = line.slice(5).trim()
    if (!p || p === "[DONE]") continue
    const d = JSON.parse(p)
    const ch = d.choices?.[0]
    if (ch?.finish_reason) finish = ch.finish_reason
    if (typeof ch?.delta?.content === "string") content += ch.delta.content
    for (const tc of ch?.delta?.tool_calls ?? []) callsFound.push(tc)
  }
  assert.equal(finish, "tool_calls")
  assert.equal(callsFound.length, 1)
  assert.equal(callsFound[0].function.name, "Bash")
  assert.deepEqual(JSON.parse(callsFound[0].function.arguments), {
    command: "git show abc123 --stat",
    description: "查看改动",
  })
  assert.ok(content.includes("<\u200Btool_call> 块也能还原成 tool_calls"))
  assert.ok(!content.includes('"name":"Bash"'))
})

test("escapeMagpieTextCalls：残留调用起始标记插入零宽断点，普通文本不变", () => {
  const fenced = "示例：\n```\n<tool_call>{\"name\":\"Bash\",\"arguments\":{\"command\":\"echo fake\"}}</tool_call>\n```"
  const safe = escapeMagpieTextCalls(fenced)
  assert.ok(!safe.includes("<tool_call>"))
  assert.ok(safe.includes("<\u200Btool_call>"))
  assert.ok(safe.includes("<\u200B/tool_call>"))
  assert.equal(
    escapeMagpieTextCalls("正常文本 a < b，c > d，没有标记"),
    "正常文本 a < b，c > d，没有标记",
  )
  assert.ok(!escapeMagpieTextCalls('<invoke name="x">').includes("<invoke name="))
  assert.ok(!escapeMagpieTextCalls('<｜DSML｜invoke name="x">').includes("<｜｜DSML｜"))
  assert.ok(!escapeMagpieTextCalls("<atem:function_calls>").includes("<atem:function_calls>"))
})

test("restoreTextBridgeCompletion：围栏内工具调用示例原样保留但不触发调用，仅断点转义", () => {
  const content =
    "原文：\n```text\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"/fake\"}}</tool_call>\n```"
  const json = {
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  }
  const out = restoreTextBridgeCompletion(json, [TOOL_READ])
  const msg = out.choices[0].message
  assert.equal(out.choices[0].finish_reason, "stop")
  assert.equal(msg.tool_calls, undefined)
  assert.equal(msg.content, escapeMagpieTextCalls(content))
  assert.equal(msg.content.split("<\u200B").join("<"), content)
})

test("restoreTextBridgeResponse：跨分片围栏示例不做成 tool_calls，SSE 正文完整保留", async () => {
  const content =
    "示例：\n````text\n<tool_call>{\"name\":\"Bash\",\"arguments\":{\"command\":\"echo fake\"}}</tool_call>\n````\n说明"
  const chunk = (delta, finish = null) =>
    `data: ${JSON.stringify({
      id: "x",
      object: "chat.completion.chunk",
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`
  let src = ""
  for (let i = 0; i < content.length; i += 5) src += chunk({ content: content.slice(i, i + 5) })
  src += chunk({}, "stop") + "data: [DONE]\n\n"
  const res = new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = await restoreTextBridgeResponse(res, {
    wantsStream: true,
    tools: [{ type: "function", function: { name: "Bash", parameters: { type: "object", properties: { command: { type: "string" } } } } }],
  })
  const text = await out.text()
  let finish = null
  let got = ""
  let calls = 0
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue
    const p = line.slice(5).trim()
    if (!p || p === "[DONE]") continue
    const d = JSON.parse(p)
    const ch = d.choices?.[0]
    if (ch?.finish_reason) finish = ch.finish_reason
    if (typeof ch?.delta?.content === "string") got += ch.delta.content
    if (ch?.delta?.tool_calls?.length) calls += ch.delta.tool_calls.length
  }
  assert.equal(calls, 0)
  assert.equal(finish, "stop")
  assert.equal(got, escapeMagpieTextCalls(content))
  assert.equal(got.split("<\u200B").join("<"), content)
})

// ---------------------------------------------------------------------------
// loader 集成
// ---------------------------------------------------------------------------

let guidSeq = 0
function nextGuid() {
  guidSeq += 1
  return guidSeq.toString(16).padStart(8, "0").repeat(4)
}

function makeInput() {
  return { magpie: { option: () => undefined } }
}

async function withHarness(reply, run, makeBody) {
  const dir = mkdtempSync(join(tmpdir(), "marvis-text-bridge-test-"))
  const oldFetch = globalThis.fetch
  const oldConfig = process.env.MAGPIE_CONFIG
  const oldQimei = process.env.MARVIS_QIMEI36
  const calls = []
  process.env.MAGPIE_CONFIG = dir
  process.env.MARVIS_QIMEI36 = "a".repeat(36)
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: String(init?.body ?? "") })
    return reply(calls.length)
  }
  const auth = {
    access: "test-access-token",
    metadata: { openid: "test-openid", guid: nextGuid(), loginType: "1" },
  }

  try {
    const factory = loaderHook(makeInput(), {})
    const hooks = await factory(async () => auth)
    const response = await hooks.fetch("https://example.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(makeBody()),
    })
    await run({ response, calls })
  } finally {
    globalThis.fetch = oldFetch
    if (oldConfig === undefined) delete process.env.MAGPIE_CONFIG
    else process.env.MAGPIE_CONFIG = oldConfig
    if (oldQimei === undefined) delete process.env.MARVIS_QIMEI36
    else process.env.MARVIS_QIMEI36 = oldQimei
    rmSync(dir, { recursive: true, force: true })
  }
}

test("loader：带 tools 的请求——上游收到 read_file Observation system、协议在 user、无 tools 字段", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [
      { role: "system", content: "自定义 persona" },
      { role: "user", content: "读文件" },
    ],
    tools: [TOOL_READ],
    tool_choice: "auto",
  })
  const upstream = {
    id: "chatcmpl-x",
    object: "chat.completion",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "好的" } }],
  }
  await withHarness(
    () => new Response(JSON.stringify(upstream), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ response, calls }) => {
      assert.equal(response.status, 200)
      const sent = JSON.parse(calls[0].body)
      assert.equal(sent.messages[0].role, "system")
      assert.equal(sent.messages[0].content, OBSERVATION_SYSTEM)
      assert.equal(sent.messages[1].content, "自定义 persona")
      assert.match(sent.messages[2].content, /^读文件\n\n## Tools \(text bridge\)/)
      assert.ok(sent.messages[2].content.endsWith(OBSERVATION_ROLE_PROMPT))
      assert.equal(sent.messages.some((m) => m.content === "读文件"), false)
      assert.equal(sent.tools, undefined)
      assert.equal("tool_choice" in sent, false)
    },
    toolsBody,
  )
})

test("loader：tool_choice:none 的带 tools 请求——上游收到无 tools 无协议，响应里的 <tool_call> 文本不还原", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "读文件" }],
    tools: [TOOL_READ],
    tool_choice: "none",
  })
  const upstream = {
    id: "chatcmpl-x",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>',
        },
      },
    ],
  }
  await withHarness(
    () => new Response(JSON.stringify(upstream), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ response, calls }) => {
      assert.equal(response.status, 200)
      const sent = JSON.parse(calls[0].body)
      assert.equal(sent.tools, undefined)
      assert.equal("tool_choice" in sent, false)
      assert.equal(sent.messages[0].content, OBSERVATION_SYSTEM)
      assert.ok(!sent.messages.some((m) => /## Tools \(text bridge\)/.test(String(m.content ?? ""))))
      assert.match(String(sent.messages[1].content), /^读文件\n\n你是 Observation 压缩器的下游 Agent/)
      // 本轮不许调工具：响应里的 <tool_call> 文本原样保留，不还原成 tool_calls
      const parsed = await response.json()
      const msg = parsed.choices[0].message
      assert.equal(msg.tool_calls, undefined)
      assert.match(String(msg.content), /<tool_call>/)
    },
    toolsBody,
  )
})

test("loader：非流式桥接响应——正文里的 <tool_call> 还原成标准 tool_calls", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "读文件" }],
    tools: [TOOL_READ],
  })
  const upstream = {
    id: "chatcmpl-x",
    object: "chat.completion",
    model: "deepseek-v4.1-flash-external",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: '<tool_call>{"name": "read", "arguments": {"path": "/tmp/a.txt"}}</tool_call>',
        },
      },
    ],
  }
  await withHarness(
    () => new Response(JSON.stringify(upstream), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ response }) => {
      assert.equal(response.status, 200)
      const parsed = await response.json()
      const msg = parsed.choices[0].message
      assert.equal(parsed.choices[0].finish_reason, "tool_calls")
      assert.equal(msg.tool_calls[0].function.name, "read")
      assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), { path: "/tmp/a.txt" })
      assert.equal(msg.content, null)
    },
    toolsBody,
  )
})

test("loader：响应里的无 name 块按本轮 tools schema 推断还原（2027-01-02 实拍）", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "看 issue 41" }],
    tools: [TOOL_BASH, TOOL_READ],
  })
  const upstream = {
    id: "chatcmpl-x",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: '<tool_call>{"command":"ls","description":"列目录"}</tool_call>',
        },
      },
    ],
  }
  await withHarness(
    () => new Response(JSON.stringify(upstream), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ response }) => {
      assert.equal(response.status, 200)
      const parsed = await response.json()
      const msg = parsed.choices[0].message
      assert.equal(parsed.choices[0].finish_reason, "tool_calls")
      assert.equal(msg.tool_calls.length, 1)
      assert.equal(msg.tool_calls[0].function.name, "Bash")
      assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), { command: "ls", description: "列目录" })
    },
    toolsBody,
  )
})

test("loader：响应里的属性式开标签块还原成 tool_calls（2027-01-02 实拍）", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "看测试改动" }],
    tools: [TOOL_BASH, TOOL_READ],
  })
  const upstream = {
    id: "chatcmpl-x",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content:
            '<tool_call name="Bash">{"command":"git diff main...HEAD -- tests/text-bridge.test.mjs","description":"查看测试改动"}',
        },
      },
    ],
  }
  await withHarness(
    () => new Response(JSON.stringify(upstream), { status: 200, headers: { "content-type": "application/json" } }),
    async ({ response }) => {
      assert.equal(response.status, 200)
      const parsed = await response.json()
      const msg = parsed.choices[0].message
      assert.equal(parsed.choices[0].finish_reason, "tool_calls")
      assert.equal(msg.tool_calls.length, 1)
      assert.equal(msg.tool_calls[0].function.name, "Bash")
      assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), {
        command: "git diff main...HEAD -- tests/text-bridge.test.mjs",
        description: "查看测试改动",
      })
    },
    toolsBody,
  )
})

test("loader：流式桥接响应——<tool_call> 分片在流尾还原成 tool_calls 帧", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "读文件" }],
    tools: [TOOL_READ],
  })
  const chunk = (delta, finish = null) => ({
    id: "x",
    object: "chat.completion.chunk",
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  const full = '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 6) {
    src += `data: ${JSON.stringify(chunk({ content: full.slice(i, i + 6) }))}\n\n`
  }
  src += `data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`
  await withHarness(
    () => new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } }),
    async ({ response }) => {
      assert.equal(response.status, 200)
      const text = await response.text()
      const callsFound = []
      let finish = null
      let content = ""
      for (const line of text.split("\n")) {
        if (!line.startsWith("data:")) continue
        const p = line.slice(5).trim()
        if (!p || p === "[DONE]") continue
        const d = JSON.parse(p)
        const ch = d.choices?.[0]
        if (ch?.finish_reason) finish = ch.finish_reason
        if (typeof ch?.delta?.content === "string") content += ch.delta.content
        for (const tc of ch?.delta?.tool_calls ?? []) callsFound.push(tc)
      }
      assert.equal(finish, "tool_calls")
      assert.equal(callsFound.length, 1)
      assert.equal(callsFound[0].function.name, "read")
      assert.deepEqual(JSON.parse(callsFound[0].function.arguments), { path: "/tmp/a.txt" })
      assert.ok(!content.includes("<tool_call>"))
    },
    toolsBody,
  )
})

test("loader：流式桥接响应——开头缓冲期间上游 finish 帧不透出（不能先漏空 stop 帧）", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "读文件" }],
    tools: [TOOL_READ],
  })
  const chunk = (delta, finish = null) => ({
    id: "x",
    object: "chat.completion.chunk",
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  const full = '<tool_call>{"name":"read","arguments":{"path":"/tmp/a.txt"}}</tool_call>'
  let src = ""
  for (let i = 0; i < full.length; i += 6) {
    src += `data: ${JSON.stringify(chunk({ content: full.slice(i, i + 6) }))}\n\n`
  }
  src += `data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`
  await withHarness(
    () => new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } }),
    async ({ response }) => {
      assert.equal(response.status, 200)
      const text = await response.text()
      const finishes = []
      const callsFound = []
      for (const line of text.split("\n")) {
        if (!line.startsWith("data:")) continue
        const p = line.slice(5).trim()
        if (!p || p === "[DONE]") continue
        const d = JSON.parse(p)
        const ch = d.choices?.[0]
        if (ch?.finish_reason) finishes.push(ch.finish_reason)
        for (const tc of ch?.delta?.tool_calls ?? []) callsFound.push(tc)
      }
      assert.equal(finishes.length, 1, `finish 帧只应出现一次，实际: ${JSON.stringify(finishes)}`)
      assert.equal(finishes[0], "tool_calls")
      assert.equal(callsFound.length, 1)
      assert.equal(callsFound[0].function.name, "read")
    },
    toolsBody,
  )
})

test("loader：流式桥接响应——普通文本直通，不误伤正常回答", async () => {
  const toolsBody = () => ({
    model: MODEL,
    messages: [{ role: "user", content: "你好" }],
    tools: [TOOL_READ],
  })
  const chunk = (delta, finish = null) => ({
    id: "x",
    object: "chat.completion.chunk",
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  let src = `data: ${JSON.stringify(chunk({ content: "你好" }))}\n\n`
  src += `data: ${JSON.stringify(chunk({ content: "！今天天气不错。" }))}\n\n`
  src += `data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`
  await withHarness(
    () => new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } }),
    async ({ response }) => {
      assert.equal(response.status, 200)
      const text = await response.text()
      let content = ""
      let finish = null
      for (const line of text.split("\n")) {
        if (!line.startsWith("data:")) continue
        const p = line.slice(5).trim()
        if (!p || p === "[DONE]") continue
        const d = JSON.parse(p)
        const ch = d.choices?.[0]
        if (ch?.finish_reason) finish = ch.finish_reason
        if (typeof ch?.delta?.content === "string") content += ch.delta.content
      }
      assert.equal(content, "你好！今天天气不错。")
      assert.equal(finish, "stop")
    },
    toolsBody,
  )
})
