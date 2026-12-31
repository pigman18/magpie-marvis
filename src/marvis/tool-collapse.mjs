// 工具数量折叠 —— Marvis 上游一次最多接受 2 个工具定义
//
// 实测（2026-12-31，本机 QQ 账号，deepseek-v4-flash-official）：
//   · 1 个 / 2 个工具 → 200
//   · 3 个及以上的任意工具（哪怕三个最简单的占位空 schema）→ 403 + 4100406 非法请求
//   · 工具定义大小不相关：2 个共 13KB 工具仍 200，3 个共 2.6KB 工具也 403
//   · 去掉 system、只留 messages，只要 tools ≥ 3 仍然 4100406；不带 tools 就 200
// 之前把 4100406 只归因于「system 角色」：那只覆盖部分账号（issue #10），
// Claude Code 这类客户端每次都带几十个工具，走内部路由会稳定撞上这一条。
//
// 修法：>2 个工具时，对**上游**只暴露一个分发工具 `marvis_call_tool`：
//   参数 { name: 原始工具名, arguments: 原始参数对象 }
//   请求历史里的 assistant.tool_calls 同步改写成 dispatcher 调用（tool 结果消息按 id 对应，不用改）；
//   上游响应（非流式 JSON 或流式 SSE）里的 dispatcher tool_call 再还原成真实工具名与参数。
// 这样宿主/模型侧看到的仍是原来的工具与 tool_call，不需要改配置或减少工具。

export const MAX_UPSTREAM_TOOLS = 2
export const DISPATCHER_NAME = "marvis_call_tool"

function isFunctionTool(tool) {
  return (
    tool &&
    typeof tool === "object" &&
    tool.type === "function" &&
    tool.function &&
    typeof tool.function === "object" &&
    typeof tool.function.name === "string" &&
    tool.function.name.length > 0
  )
}

/**
 * 把一条 assistant.tool_calls 里的调用包成 dispatcher 调用。
 * 已经是 dispatcher 调用的保持原样。
 */
function wrapToolCall(call, dispatcher) {
  if (!call || typeof call !== "object") return call
  const fn = call.function
  if (!fn || typeof fn !== "object" || typeof fn.name !== "string" || !fn.name) return call
  if (fn.name === dispatcher) return call
  let args
  if (typeof fn.arguments === "string") {
    try {
      args = JSON.parse(fn.arguments)
    } catch {
      args = {}
    }
  } else if (fn.arguments && typeof fn.arguments === "object") {
    args = fn.arguments
  } else {
    args = {}
  }
  return {
    ...call,
    type: call.type || "function",
    function: {
      ...fn,
      name: dispatcher,
      arguments: JSON.stringify({ name: fn.name, arguments: args }),
    },
  }
}

function wrapMessageToolCalls(message, dispatcher) {
  if (!message || typeof message !== "object" || message.role !== "assistant") return message
  if (!Array.isArray(message.tool_calls) || message.tool_calls.length === 0) return message
  const tool_calls = message.tool_calls.map((call) => wrapToolCall(call, dispatcher))
  return { ...message, tool_calls }
}

/**
 * 请求体工具折叠。
 *
 * @param {any} json 已解析的 OpenAI chat 请求体
 * @returns {{ json: any, mapping: null | { dispatcher: string, stream: boolean, toolNames: Set<string> } }}
 *   json 有改动时是新对象；不需要折叠时返回原对象与 null mapping
 */
export function collapseTools(json) {
  if (!json || typeof json !== "object" || !Array.isArray(json.tools)) {
    return { json, mapping: null }
  }
  if (json.tools.length <= MAX_UPSTREAM_TOOLS) return { json, mapping: null }
  const fnTools = json.tools.filter(isFunctionTool)
  if (fnTools.length <= MAX_UPSTREAM_TOOLS) return { json, mapping: null }

  const toolNames = new Set(fnTools.map((tool) => tool.function.name))
  let dispatcher = DISPATCHER_NAME
  while (toolNames.has(dispatcher)) dispatcher = `${dispatcher}_`

  // 指定了 tool_choice=function 时只暴露那一个目标工具，模型无法选别的；
  // 上游 tool_choice 指向的分发工具仍存在，不会因引用不存在的函数被拒。
  let forced = null
  const toolChoice = json.tool_choice
  if (
    toolChoice &&
    typeof toolChoice === "object" &&
    toolChoice.type === "function" &&
    toolChoice.function &&
    typeof toolChoice.function.name === "string" &&
    toolNames.has(toolChoice.function.name)
  ) {
    forced = toolChoice.function.name
  }

  const catalog = fnTools.map((tool) => tool.function)
  const exposed = forced ? catalog.filter((fn) => fn.name === forced) : catalog
  const intro = forced
    ? `You must call the tool "${forced}" through this dispatcher. Set name to "${forced}" and put its arguments in "arguments". Available tool (JSON schema):\n`
    : "This dispatcher exposes the client's tools (the upstream accepts at most two tool definitions per request). " +
      "To call a tool, set name to the exact tool name and arguments to an object matching that tool's parameter schema.\n" +
      "Available tools (JSON schemas):\n"

  const dispatcherTool = {
    type: "function",
    function: {
      name: dispatcher,
      description: intro + JSON.stringify(exposed),
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            enum: exposed.map((fn) => fn.name),
            description: "Exact tool name to call",
          },
          arguments: {
            type: "object",
            description: "Arguments object for the selected tool, matching its JSON schema",
          },
        },
        required: ["name", "arguments"],
      },
    },
  }

  const messages = Array.isArray(json.messages)
    ? json.messages.map((message) => wrapMessageToolCalls(message, dispatcher))
    : json.messages

  const out = { ...json, tools: [dispatcherTool], messages }
  if (forced) out.tool_choice = { type: "function", function: { name: dispatcher } }

  return {
    json: out,
    mapping: { dispatcher, stream: Boolean(json.stream), toolNames },
  }
}

/**
 * 把上游回来的 dispatcher tool_call 还原成真实工具名和参数。
 * 不是 dispatcher 调用 / wrapper 解析不了的，原样返回（让宿主看到真实错误或正常调用）。
 */
export function unwrapToolCall(call, mapping) {
  if (!call || typeof call !== "object" || !mapping) return call
  const fn = call.function
  if (!fn || typeof fn !== "object" || fn.name !== mapping.dispatcher) return call
  let parsed
  try {
    parsed = JSON.parse(typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}))
  } catch {
    return call
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return call
  if (typeof parsed.name !== "string" || !parsed.name) return call

  let args
  if (typeof parsed.arguments === "string") {
    args = parsed.arguments
  } else if (parsed.arguments !== undefined) {
    args = JSON.stringify(parsed.arguments)
  } else {
    // 容错：模型把参数平铺在 wrapper 对象里（{name:"Bash",command:"..."}）
    const rest = { ...parsed }
    delete rest.name
    args = Object.keys(rest).length ? JSON.stringify(rest) : "{}"
  }
  return {
    ...call,
    function: { ...fn, name: parsed.name, arguments: args },
  }
}

/**
 * 改写非流式 JSON 响应里的 tool_calls。没有改写返回原文本。
 *
 * @param {string} text
 * @param {{ dispatcher: string }} mapping
 * @returns {string}
 */
export function rewriteJsonResponseText(text, mapping) {
  let obj
  try {
    obj = JSON.parse(text)
  } catch {
    return text
  }
  let changed = false
  if (Array.isArray(obj?.choices)) {
    for (const choice of obj.choices) {
      const calls = choice?.message?.tool_calls
      if (!Array.isArray(calls)) continue
      const next = calls.map((call) => {
        const rewritten = unwrapToolCall(call, mapping)
        if (rewritten !== call) changed = true
        return rewritten
      })
      if (next.some((call, i) => call !== calls[i])) choice.message.tool_calls = next
    }
  }
  return changed ? JSON.stringify(obj) : text
}

function makeSseRewriter(mapping, emit) {
  /** @type {Map<string, { choiceIndex: number, toolIndex: number, id?: string, type?: string, name: string, arguments: string }>} */
  const pending = new Map()
  let meta = { id: "chatcmpl-rewritten", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "" }
  let doneSeen = false

  const rememberMeta = (obj) => {
    for (const key of ["id", "object", "created", "model", "system_fingerprint", "venusMarker"]) {
      if (obj[key] !== undefined) meta[key] = obj[key]
    }
  }

  const emitChunk = (chunk) => {
    for (const key of ["id", "object", "created", "model", "system_fingerprint", "venusMarker"]) {
      if (meta[key] !== undefined && chunk[key] === undefined) chunk[key] = meta[key]
    }
    emit(`data: ${JSON.stringify(chunk)}\n\n`)
  }

  const flushChoice = (choiceIndex) => {
    for (const tc of pending.values()) {
      if (tc.choiceIndex !== choiceIndex) continue
      const call = { id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } }
      const rewritten = unwrapToolCall(call, mapping)
      const outCall = { index: tc.toolIndex, type: "function", function: rewritten.function }
      if (tc.id) outCall.id = tc.id
      emitChunk({
        choices: [{ index: choiceIndex, delta: { tool_calls: [outCall] }, finish_reason: null }],
      })
      pending.delete(`${choiceIndex}:${tc.toolIndex}`)
    }
  }

  const flushAll = () => {
    const indices = new Set()
    for (const tc of pending.values()) indices.add(tc.choiceIndex)
    for (const choiceIndex of indices) flushChoice(choiceIndex)
  }

  const handleData = (payload) => {
    const trimmed = payload.trim()
    if (trimmed === "[DONE]") {
      flushAll()
      doneSeen = true
      emit("data: [DONE]\n\n")
      return
    }
    let obj
    try {
      obj = JSON.parse(trimmed)
    } catch {
      emit(`data: ${payload}\n\n`)
      return
    }
    rememberMeta(obj)
    if (!Array.isArray(obj.choices) || obj.choices.length === 0) {
      emit(`data: ${JSON.stringify(obj)}\n\n`)
      return
    }

    let emittedAny = false
    const finishChoices = []
    for (const choice of obj.choices) {
      const choiceIndex = Number.isInteger(choice.index) ? choice.index : 0
      const delta = choice.delta
      const reason = choice.finish_reason ?? null
      const toolCalls = Array.isArray(delta?.tool_calls) ? delta.tool_calls : null

      if (toolCalls && toolCalls.length) {
        for (const raw of toolCalls) {
          if (!raw || typeof raw !== "object") continue
          const toolIndex = Number.isInteger(raw.index) ? raw.index : 0
          const key = `${choiceIndex}:${toolIndex}`
          let tc = pending.get(key)
          if (!tc) {
            tc = { choiceIndex, toolIndex, id: undefined, type: "function", name: "", arguments: "" }
            pending.set(key, tc)
          }
          if (raw.id) tc.id = raw.id
          if (raw.type) tc.type = raw.type
          const fn = raw.function
          if (fn && typeof fn === "object") {
            if (typeof fn.name === "string" && fn.name) {
              // 有的实现把 name 一次性给出，有的拆片；按片拼接（标准上游不会重复整名）
              tc.name += fn.name
            }
            if (typeof fn.arguments === "string") tc.arguments += fn.arguments
            else if (fn.arguments !== undefined) tc.arguments += JSON.stringify(fn.arguments)
          }
        }
      }

      const restDelta = delta && typeof delta === "object" ? { ...delta } : undefined
      if (restDelta && toolCalls) delete restDelta.tool_calls
      const hasRest = restDelta && Object.keys(restDelta).length > 0
      if (hasRest) {
        emitChunk({
          choices: [{ index: choiceIndex, delta: restDelta, finish_reason: null }],
          ...(obj.usage !== undefined && reason === null ? { usage: obj.usage } : {}),
        })
        emittedAny = true
      }
      if (reason !== null) {
        flushChoice(choiceIndex)
        finishChoices.push({ index: choiceIndex, finish_reason: reason })
      }
    }

    if (finishChoices.length) {
      const final = { ...obj }
      // 保留 usage / 原始统计与 marker；choices 换成只剩 finish_reason 的空 delta
      final.choices = finishChoices.map((c) => ({ index: c.index, delta: {}, finish_reason: c.finish_reason }))
      emit(`data: ${JSON.stringify(final)}\n\n`)
      emittedAny = true
    }
    if (!emittedAny && !toolCallsPresent(obj)) {
      emit(`data: ${JSON.stringify(obj)}\n\n`)
    }
  }

  const toolCallsPresent = (obj) =>
    Array.isArray(obj.choices) && obj.choices.some((c) => Array.isArray(c.delta?.tool_calls) && c.delta.tool_calls.length > 0)

  return {
    line(line) {
      if (line.startsWith("data:")) {
        handleData(line.slice(5).trimStart())
      } else if (line.trim()) {
        emit(`${line}\n`)
      }
    },
    end() {
      flushAll()
      if (!doneSeen) emit("data: [DONE]\n\n")
    },
  }
}

/**
 * 包装上游 200 响应：工具折叠生效时还原响应里的 dispatcher tool_call。
 * 非流式改写 JSON；流式边读边把非工具增量透传，工具调用缓冲到结束时还原再发。
 *
 * @param {Response} response
 * @param {null | { dispatcher: string, stream: boolean }} mapping
 * @returns {Promise<Response>}
 */
export async function rewriteResponse(response, mapping) {
  if (!mapping || !response || !response.ok || !response.body) return response
  const contentType = response.headers.get("content-type") ?? ""
  if (!mapping.stream || /application\/json/i.test(contentType)) {
    const text = await response.text()
    const out = rewriteJsonResponseText(text, mapping)
    if (out === text) return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers })
    const headers = new Headers(response.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    return new Response(out, { status: response.status, statusText: response.statusText, headers })
  }

  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  headers.set("content-type", "text/event-stream; charset=utf-8")

  const stream = new ReadableStream({
    async start(controller) {
      const emit = (text) => controller.enqueue(encoder.encode(text))
      const rewriter = makeSseRewriter(mapping, emit)
      const reader = response.body.getReader()
      let buffer = ""
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let idx
          while ((idx = buffer.indexOf("\n")) >= 0) {
            let line = buffer.slice(0, idx)
            buffer = buffer.slice(idx + 1)
            if (line.endsWith("\r")) line = line.slice(0, -1)
            rewriter.line(line)
          }
        }
        buffer += decoder.decode()
        if (buffer) {
          if (buffer.endsWith("\r")) buffer = buffer.slice(0, -1)
          rewriter.line(buffer)
        }
        rewriter.end()
        controller.close()
      } catch (err) {
        try {
          controller.error(err)
        } catch {
          /* 已关闭 */
        }
      }
    },
  })
  return new Response(stream, { status: response.status, statusText: response.statusText, headers })
}