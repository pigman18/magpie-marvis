// tests/tool-collapse.test.mjs —— 上游校验工具名白名单：折叠为官方 invoke_mcp_tool、响应还原
//
// 实测（2026-12-31 ~ 2027-01-01）：单个非官方工具名（foo/my_tool/read/marvis_call_tool）
// 即 403 + 4100406；官方抓包名 invoke_mcp_tool 才 200。这里全部离线 mock fetch，不碰真实上游。

import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.MARVIS_USKEY_MODE = "offline"
process.env.MARVIS_QIMEI36 = "0123456789abcdef0123456789abcdef0123"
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
const { DISPATCHER_NAME, unwrapToolCall } = await import("../src/marvis/tool-collapse.mjs")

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
    model: "deepseek-v4-flash-official",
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

test("多工具折叠：上游只收到 1 个分发工具，历史 tool_calls 改写，非流式响应还原", async () => {
  const s = stubFetch(() => {
    return new Response(
      JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1,
        model: "deepseek-v4-flash-official",
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_new",
                  type: "function",
                  function: {
                    name: DISPATCHER_NAME,
                    arguments: JSON.stringify({ tool_name: "Bash", arguments: { command: "echo hi" } }),
                  },
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  })
  try {
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(makeBody(false)).init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1, "一次请求完成，不需要 4100406 重试")
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.tools.length, 1, "上游只看到 1 个 tool")
    assert.equal(sent.tools[0].function.name, DISPATCHER_NAME)
    assert.match(sent.tools[0].function.description, /Bash/)
    assert.match(sent.tools[0].function.description, /Read/)
    assert.match(sent.tools[0].function.description, /Edit/)
    assert.deepEqual(sent.tools[0].function.parameters.properties.tool_name.enum, ["Bash", "Read", "Edit"])

    const histCall = sent.messages[2].tool_calls[0]
    assert.equal(histCall.id, "call_old", "tool_call id 不变，和 tool 结果仍能对应")
    assert.equal(histCall.function.name, DISPATCHER_NAME, "历史 tool_call 也要改成分发工具")
    assert.deepEqual(JSON.parse(histCall.function.arguments), {
      tool_name: "Bash",
      arguments: { command: "ls" },
    })
    assert.equal(sent.messages[3].role, "tool")
    assert.equal(sent.messages[3].tool_call_id, "call_old")

    const out = await res.json()
    const call = out.choices[0].message.tool_calls[0]
    assert.equal(call.id, "call_new")
    assert.equal(call.function.name, "Bash", "响应要还原成真实工具名")
    assert.deepEqual(JSON.parse(call.function.arguments), { command: "echo hi" })
  } finally {
    s.restore()
  }
})

test("多工具折叠：非流式响应没有 tool_call 时原样返回文本", async () => {
  const s = stubFetch(
    () =>
      new Response(
        JSON.stringify({
          id: "chatcmpl-2",
          object: "chat.completion",
          created: 1,
          model: "deepseek-v4-flash-official",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "plain text" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  )
  try {
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(makeBody(false)).init)
    assert.equal(res.status, 200)
    assert.equal(JSON.parse(s.calls[0].init.body).tools.length, 1)
    assert.equal((await res.json()).choices[0].message.content, "plain text")
  } finally {
    s.restore()
  }
})

test("多工具折叠：流式 SSE 按片段累计 dispatcher 参数并在结束前还原", async () => {
  const wrapperArgs = JSON.stringify({ tool_name: "Bash", arguments: { command: "echo hi" } })
  const chunks = [
    { delta: { role: "assistant" }, finish_reason: null },
    { delta: { reasoning_content: "think" }, finish_reason: null },
    {
      delta: {
        tool_calls: [
          { index: 0, id: "call_stream", type: "function", function: { name: DISPATCHER_NAME, arguments: "" } },
        ],
      },
      finish_reason: null,
    },
  ]
  // 参数分多片发送，模拟真实上游
  for (let i = 0; i < wrapperArgs.length; i += 7) {
    chunks.push({
      delta: {
        tool_calls: [{ index: 0, type: "function", function: { arguments: wrapperArgs.slice(i, i + 7) } }],
      },
      finish_reason: null,
    })
  }
  const sse = [
    ...chunks.map((c) =>
      `data: ${JSON.stringify({
        id: "chatcmpl-s",
        object: "chat.completion.chunk",
        created: 1,
        model: "deepseek-v4-flash-official",
        choices: [{ index: 0, ...c }],
      })}\n\n`,
    ),
    `data: ${JSON.stringify({
      id: "chatcmpl-s",
      object: "chat.completion.chunk",
      created: 1,
      model: "deepseek-v4-flash-official",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
    })}\n\n`,
    "data: [DONE]\n\n",
  ].join("")

  const s = stubFetch(() => new Response(sse, { status: 200, headers: { "content-type": "text/plain" } }))
  try {
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(makeBody(true)).init)
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type") ?? "", /event-stream/i)
    const text = await res.text()
    assert.doesNotMatch(text, new RegExp(DISPATCHER_NAME), "发给宿主的 SSE 里不能再出现分发工具名")
    assert.match(text, /"reasoning_content":"think"/, "非工具增量正常流式透传")
    assert.match(text, /data: \[DONE\]/, "以 [DONE] 结束")

    const events = text
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)))
    const toolDeltas = events.flatMap((e) => e.choices?.[0]?.delta?.tool_calls ?? [])
    assert.equal(toolDeltas.length, 1, "分散的参数片段合并为一个 tool_call")
    assert.equal(toolDeltas[0].id, "call_stream")
    assert.equal(toolDeltas[0].function.name, "Bash")
    assert.deepEqual(JSON.parse(toolDeltas[0].function.arguments), { command: "echo hi" })

    const finish = events.find((e) => e.choices?.[0]?.finish_reason === "tool_calls")
    assert.ok(finish, "finish_reason 要保留")
    assert.equal(finish.usage?.total_tokens, 13, "usage 要保留")
  } finally {
    s.restore()
  }
})

test("只有一个非官方工具名：也要折叠成 invoke_mcp_tool（单个非白名单名上游同样 4100406）", async () => {
  const s = stubFetch(
    () =>
      new Response(
        JSON.stringify({
          id: "chatcmpl-3",
          object: "chat.completion",
          created: 1,
          model: "deepseek-v4-flash-official",
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_2",
                    type: "function",
                    function: {
                      name: DISPATCHER_NAME,
                      arguments: JSON.stringify({ tool_name: "Bash", arguments: { command: "pwd" } }),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  )
  try {
    const body = makeBody(false)
    body.tools = body.tools.slice(0, 1)
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(body).init)
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.tools.length, 1)
    assert.equal(sent.tools[0].function.name, "invoke_mcp_tool", "上游只认官方白名单工具名")
    assert.equal(sent.messages[2].tool_calls[0].function.name, "invoke_mcp_tool")
    const out = await res.json()
    assert.equal(out.choices[0].message.tool_calls[0].function.name, "Bash")
  } finally {
    s.restore()
  }
})

test("工具本来就只是单个 invoke_mcp_tool：原样透传，不折叠", async () => {
  const native = {
    type: "function",
    function: {
      name: "invoke_mcp_tool",
      description: "official",
      parameters: { type: "object", properties: { tool_name: { type: "string" }, arguments: { type: "object" } } },
    },
  }
  const s = stubFetch(
    () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "c", type: "function", function: { name: "invoke_mcp_tool", arguments: '{"x":1}' } }],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  )
  try {
    const body = makeBody(false)
    body.tools = [native]
    body.messages = body.messages.filter((m) => !(m.role === "assistant" && m.tool_calls) && m.role !== "tool")
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(body).init)
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.deepEqual(sent.tools, [native])
    assert.equal((await res.json()).choices[0].message.tool_calls[0].function.arguments, '{"x":1}')
  } finally {
    s.restore()
  }
})

test("tool_choice 指定具体工具：折叠后只暴露目标工具并指到分发工具", async () => {
  const s = stubFetch(
    () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_read",
                    type: "function",
                    function: {
                      name: DISPATCHER_NAME,
                      arguments: JSON.stringify({ tool_name: "Read", arguments: { file_path: "a.txt" } }),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  )
  try {
    const body = makeBody(false, { tool_choice: { type: "function", function: { name: "Read" } } })
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(body).init)
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.tools.length, 1)
    assert.deepEqual(sent.tools[0].function.parameters.properties.tool_name.enum, ["Read"])
    assert.deepEqual(sent.tool_choice, { type: "function", function: { name: DISPATCHER_NAME } })
    const out = await res.json()
    assert.equal(out.choices[0].message.tool_calls[0].function.name, "Read")
    assert.deepEqual(JSON.parse(out.choices[0].message.tool_calls[0].function.arguments), { file_path: "a.txt" })
  } finally {
    s.restore()
  }
})

test("折叠后上游仍 4100406：提示里说明工具折叠与系统折叠状态", async () => {
  const s = stubFetch(
    () =>
      new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      }),
  )
  try {
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(makeBody(false)).init)
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 2, "工具折叠后先发一次；仍有 system 可折，再折 system 重试一次")
    const first = JSON.parse(s.calls[0].init.body)
    const second = JSON.parse(s.calls[1].init.body)
    assert.equal(first.tools.length, 1, "第一次请求就已折叠工具")
    assert.equal(first.messages[0].role, "system")
    assert.equal(second.messages[0].role, "user", "第二次重试时 system 折叠成 user")
    assert.equal(second.tools.length, 1, "重试请求仍保持工具折叠")
    const out = await res.json()
    assert.equal(out.error.code, "content_filtered")
    assert.match(out.error.message, /4100406/)
    assert.match(out.error.message, /官方白名单/)
    assert.match(out.error.message, /invoke_mcp_tool/)
    assert.match(out.error.message, /system \/ developer 折叠成 user/)
    assert.doesNotMatch(out.error.message, /身份指纹/)
  } finally {
    s.restore()
  }
})

test("非流式响应多 tool_calls 全部还原，保留 id 与顺序", async () => {
  const s = stubFetch(
    () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "c1",
                    type: "function",
                    function: {
                      name: DISPATCHER_NAME,
                      arguments: JSON.stringify({ tool_name: "Bash", arguments: { command: "echo 1" } }),
                    },
                  },
                  {
                    id: "c2",
                    type: "function",
                    function: {
                      name: DISPATCHER_NAME,
                      arguments: JSON.stringify({ tool_name: "Read", arguments: { file_path: "b.txt" } }),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  )
  try {
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(makeBody(false)).init)
    const out = await res.json()
    const calls = out.choices[0].message.tool_calls
    assert.deepEqual(calls.map((c) => c.id), ["c1", "c2"])
    assert.deepEqual(calls.map((c) => c.function.name), ["Bash", "Read"])
    assert.deepEqual(calls.map((c) => JSON.parse(c.function.arguments)), [
      { command: "echo 1" },
      { file_path: "b.txt" },
    ])
  } finally {
    s.restore()
  }
})

test("unwrapToolCall 容错：平铺参数 / args 别名 / 旧格式 name / 空 arguments", () => {
  const mapping = { dispatcher: "invoke_mcp_tool", stream: false, toolNames: new Set(["Bash", "Read"]) }
  const wrap = (obj) => ({ id: "c", type: "function", function: { name: "invoke_mcp_tool", arguments: JSON.stringify(obj) } })

  const flat = unwrapToolCall(wrap({ tool_name: "Bash", command: "ls" }), mapping)
  assert.equal(flat.function.name, "Bash")
  assert.deepEqual(JSON.parse(flat.function.arguments), { command: "ls" })

  const alias = unwrapToolCall(wrap({ tool_name: "Read", args: { file_path: "a.txt" } }), mapping)
  assert.equal(alias.function.name, "Read")
  assert.deepEqual(JSON.parse(alias.function.arguments), { file_path: "a.txt" })

  const legacy = unwrapToolCall(wrap({ name: "Read", arguments: { file_path: "b.txt" } }), mapping)
  assert.equal(legacy.function.name, "Read")
  assert.deepEqual(JSON.parse(legacy.function.arguments), { file_path: "b.txt" })

  const empty = unwrapToolCall(wrap({ tool_name: "Bash", arguments: null }), mapping)
  assert.equal(empty.function.name, "Bash")
  assert.equal(empty.function.arguments, "{}")
})

test("用户真实工具也叫 invoke_mcp_tool：带 tool_name 的自有参数不被误拆壳", () => {
  const mapping = { dispatcher: "invoke_mcp_tool", stream: false, toolNames: new Set(["invoke_mcp_tool", "Bash"]) }
  const call = {
    id: "c",
    type: "function",
    function: { name: "invoke_mcp_tool", arguments: JSON.stringify({ tool_name: "some-server", args: [1] }) },
  }
  const out = unwrapToolCall(call, mapping)
  assert.equal(out, call, "realName 不在原始工具集里，原样返回，交给宿主的同名工具处理")
  const packed = unwrapToolCall(
    {
      id: "c2",
      type: "function",
      function: { name: "invoke_mcp_tool", arguments: JSON.stringify({ tool_name: "invoke_mcp_tool", arguments: { tool_name: "x" } }) },
    },
    mapping,
  )
  assert.equal(packed.function.arguments, JSON.stringify({ tool_name: "x" }), "合法的工具集内调用正常拆壳")
})

test("tools 为空数组 / 全部非 function：原样透传", async () => {
  for (const tools of [[], [{ type: "web_search" }, { type: "code_interpreter" }]]) {
    const s = stubFetch(
      () =>
        new Response(
          JSON.stringify({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    )
    try {
      const body = makeBody(false)
      body.tools = tools
      body.messages = body.messages.filter((m) => !(m.role === "assistant" && m.tool_calls) && m.role !== "tool")
      const res = await (await loaderOf()).fetch(CHAT_URL, requestFor(body).init)
      assert.equal(res.status, 200)
      const sent = JSON.parse(s.calls[0].init.body)
      assert.deepEqual(sent.tools, tools)
    } finally {
      s.restore()
    }
  }
})
