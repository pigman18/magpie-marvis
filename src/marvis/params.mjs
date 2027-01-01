// OpenAI 请求体参数形状归一 —— 上游只认 OpenAI 的子集，校验严格。
//
// 实测依据（magpie 发往插件的真实请求体，2027-01-01 网关调试日志）：
//   · 每个请求体都带 `stream_options`，插件此前原样转发上游；
//   · zhuweiyou/magpie-marvis 的 params.mjs 实测：上游见到 `stream_options` 直接回 403 4100404（风控），
//     必须去掉；`role: "developer"` 上游回 400 3000101 invalid parameter；
//     `max_completion_tokens` 与 `reasoningEffort` 上游不认，归一成 `max_tokens` / `reasoning_effort`。
// 下面只做这四件事，不改其它字段；没有改动时返回原对象（调用方按引用判断「没改」）。

/**
 * @param {any} body JSON.parse 后的请求体
 * @returns {any}
 */
export function normalizeParams(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body
  let out = body
  let changed = false

  if (Array.isArray(out.messages)) {
    let messagesChanged = false
    const messages = out.messages.map((message) => {
      if (!message || typeof message !== "object" || message.role !== "developer") return message
      messagesChanged = true
      return { ...message, role: "system" }
    })
    if (messagesChanged) {
      out = { ...out, messages }
      changed = true
    }
  }

  if (Object.prototype.hasOwnProperty.call(out, "max_completion_tokens")) {
    const next = { ...out }
    if (next.max_tokens == null && next.max_completion_tokens != null) {
      next.max_tokens = next.max_completion_tokens
    }
    delete next.max_completion_tokens
    out = next
    changed = true
  }

  if (Object.prototype.hasOwnProperty.call(out, "reasoningEffort")) {
    const next = { ...out }
    if (next.reasoning_effort == null && next.reasoningEffort != null) {
      next.reasoning_effort = next.reasoningEffort
    }
    delete next.reasoningEffort
    out = next
    changed = true
  }

  if (Object.prototype.hasOwnProperty.call(out, "stream_options")) {
    const next = { ...out }
    delete next.stream_options
    out = next
    changed = true
  }

  return changed ? out : body
}
