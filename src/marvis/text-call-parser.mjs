// Generic text tool-call parser.
//
// Design and grammar coverage are adapted from:
//   - inboost-dev/agent-tool-parser (MIT):
//     https://github.com/inboost-dev/agent-tool-parser
//     parser.py / streaming.py / cleaners.py / python_calls.py
//   - yetone/magpie internal/gateway/textcalls.go (MIT):
//     https://github.com/yetone/magpie
//     streaming hold-back, whole-reply recovery, whitelist/argument guardrails,
//     namespaced invoke / DSML / GLM / half-Hermes parameter forms.
//
// Pipeline (first dialect with a valid call wins, like agent-tool-parser):
//   deepseek native tokens -> invoke/DSML/Anthropic tool_use -> Hermes/GLM/param
//   <tool_call> -> direct tags -> Qwen-Agent -> ChatGLM -> Mistral -> Llama
//   python_tag -> JSON fallback -> Python call syntax -> ReAct.
//
// Guardrails:
//   - when tools are supplied, only calls whose name resolves to an offered tool
//     are returned (case-insensitive resolution to the offered spelling);
//   - malformed / disallowed blocks are left in the text instead of deleted;
//   - markers inside string literals (immediately after ' " `) are ignored;
//   - JSON is repaired conservatively (quotes/escapes/single quotes/trailing
//     commas/Python literals/truncated tails) before giving up.

import { jsonrepair } from "jsonrepair"
import { normalizeMessage } from "@inhuman.tools/tool-call-normalize"

const CODE_PARAM_KEYS = new Set([
  "old_str", "new_str", "content", "old", "new", "code", "text", "replacement", "patch", "diff",
])

const WRAPPER_ARG_KEYS = ["arguments", "parameters", "params", "args", "action_input", "tool_input", "input"]

const GENERIC_TOOL_ALIASES = {
  readfile: "read_file",
  writefile: "write_file",
  strreplace: "str_replace",
  tool_search: "search",
  tool_bash: "bash",
  tool_read_file: "read_file",
  tool_write_file: "write_file",
  tool_str_replace: "str_replace",
  grep: "search",
  grep_search: "search",
  view: "read_file",
  view_file: "read_file",
  edit: "str_replace",
  edit_file: "str_replace",
  sh: "bash",
  shell: "bash",
  terminal: "bash",
}

const PARAM_ALIASES = {
  cmd: "command",
  file: "path",
  filepath: "path",
  file_path: "path",
  target_file: "path",
  filename: "path",
  query: "pattern",
  old: "old_str",
  new: "new_str",
}

const PYTHON_BUILTINS_IGNORE = new Set([
  "print", "len", "range", "str", "int", "float", "list", "dict", "set", "tuple",
  "isinstance", "type", "enumerate", "zip", "sum", "min", "max", "open", "help",
  "id", "input", "eval", "exec", "bool", "compile",
])

const PYTHON_KEYWORDS = new Set([
  "def", "class", "return", "yield", "raise", "if", "elif", "else", "while", "for",
  "try", "except", "with", "async", "lambda",
])

const PYTHON_PREFIXES = [
  "действие:", "вызов функции:", "вызов инструмента:", "вызов:", "инструмент:", "функция:",
  "动作:", "调用:", "工具:", "函数:", "동작:", "호출:", "도구:", "함수:",
  "action:", "call:", "tool:", "function:",
]

const TOOL_TAGS = [
  "tool_invoke", "invoke", "tool_use", "ant_tool_use", "function_use", "tool_invoke",
  "function_call", "function_calls", "call", "invocation", "func", "action",
]

const DSML_PREFIX_RE = String.raw`(?:[|｜][\s|｜]*DSML[\s|｜]*\s*|[A-Za-z_][\w-]*:)`
const INVOKE_TAG_RE = new RegExp(
  String.raw`<\s*(?:` +
    DSML_PREFIX_RE +
    String.raw`)?(?:tool\s+)?(${TOOL_TAGS.join("|")})\b([^<>]*)>`,
  "gi",
)
const PARAM_TAG_RE = new RegExp(
  String.raw`<\s*` + DSML_PREFIX_RE + String.raw`?(parameter|param|arg|argument)\b([^<>]*)>`,
  "gi",
)

export function stripOrphanCloseTags(text) {
  const src = String(text ?? "")
  if (!/<\/tool_call\s*>/i.test(src)) return src
  let out = ""
  let pos = 0
  const re = /<\/tool_call\s*>/gi
  let m
  while ((m = re.exec(src))) {
    const before = src[m.index - 1]
    const after = src[m.index + m[0].length]
    const quoted = before === "'" || before === '"' || before === "`" || after === "'" || after === '"' || after === "`"
    if (quoted || isProtectedProsePos(src, m.index)) continue
    const lineStart = Math.max(src.lastIndexOf("\n", m.index - 1) + 1, src.lastIndexOf("\r", m.index - 1) + 1)
    const open = /<tool_call\b/i.exec(src.slice(lineStart, m.index))
    if (open && isProtectedProsePos(src, lineStart + open.index)) continue
    out += src.slice(pos, m.index)
    pos = m.index + m[0].length
  }
  out += src.slice(pos)
  return out
}

// issue #41: model sometimes appends a semantically hallucinated closing tag
// (e.g. </result_removed>) right after a successfully parsed tool block. Only
// eat a tag that sits immediately after the block (whitespace only) and has no
// matching open tag anywhere in the reply, so normal XML in prose is kept.
const ORPHAN_CLOSE_TAIL_RE = /^(?:[ \t]*\r?\n){0,2}[ \t]*<\/([a-z][a-z0-9_]*)[ \t]*>/i

function skipOrphanCloseTag(text, pos) {
  for (;;) {
    const m = ORPHAN_CLOSE_TAIL_RE.exec(text.slice(pos))
    if (!m) return pos
    const name = m[1]
    const opens = (text.match(new RegExp("<" + name + "(?=[\\s>/])", "g")) ?? []).length
    const closes = (text.match(new RegExp("</" + name + "[ \\t]*>", "gi")) ?? []).length
    if (closes <= opens) return pos
    pos += m[0].length
  }
}

// Markdown fenced code blocks (``` / ~~~) in an assistant reply are almost
// always prose examples, not executable tool calls. Mask them behind opaque
// placeholders during tag/JSON extraction so quoted examples in untrusted
// content cannot trigger tool execution; restore them verbatim afterwards.
// Pure-JSON tool calls in a single fenced block are still accepted explicitly
// in the JSON fallback path.
function maskFencedBlocks(text) {
  let blocks = []
  let lineStart = 0
  let open = null
  while (lineStart <= text.length) {
    let lineEnd = text.indexOf("\n", lineStart)
    if (lineEnd < 0) lineEnd = text.length
    const line = text.slice(lineStart, lineEnd)
    if (!open) {
      const m = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)
      if (m) open = { char: m[1][0], len: m[1].length, start: lineStart, kind: "fence" }
    } else {
      const m = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line)
      if (m && m[1][0] === open.char && m[1].length >= open.len) {
        const end = lineEnd < text.length ? lineEnd + 1 : lineEnd
        blocks.push({ start: open.start, end, text: text.slice(open.start, end), kind: "fence" })
        open = null
      }
    }
    if (lineEnd >= text.length) break
    lineStart = lineEnd + 1
  }
  if (open) {
    blocks.push({ start: open.start, end: text.length, text: text.slice(open.start), kind: "fence" })
  }
  // Markdown indented code blocks (four spaces or a tab) are quoted text too;
  // a model quoting an example this way must not trigger execution.
  let runStart = -1
  let runEnd = -1
  const flushIndented = () => {
    if (runStart >= 0) {
      blocks.push({ start: runStart, end: runEnd, text: text.slice(runStart, runEnd), kind: "indented" })
      runStart = -1
      runEnd = -1
    }
  }
  lineStart = 0
  while (lineStart <= text.length) {
    let lineEnd = text.indexOf("\n", lineStart)
    if (lineEnd < 0) lineEnd = text.length
    const line = text.slice(lineStart, lineEnd)
    const insideFence = blocks.some((b) => b.kind === "fence" && lineStart >= b.start && lineStart < b.end)
    if (insideFence) {
      flushIndented()
    } else {
      const indented = /^(?: {4}|\t)/.test(line)
      const blank = /^[ \t]*\r?$/.test(line)
      if (indented && line.trim() !== "") {
        if (runStart < 0) runStart = lineStart
        runEnd = lineEnd < text.length ? lineEnd + 1 : lineEnd
      } else if (!blank) {
        flushIndented()
      }
    }
    if (lineEnd >= text.length) break
    lineStart = lineEnd + 1
  }
  flushIndented()
  // HTML <pre>/<code> (and raw-text elements) also quote examples as text.
  const htmlRe = /<(pre|code|textarea|script|style)\b[^>]*>/gi
  let hm
  while ((hm = htmlRe.exec(text))) {
    if (isProtectedProsePos(text, hm.index)) continue
    if (blocks.some((b) => hm.index >= b.start && hm.index < b.end)) continue
    const tag = hm[1].toLowerCase()
    const closeRe = new RegExp(`</${tag}\\s*>`, "gi")
    closeRe.lastIndex = hm.index + hm[0].length
    const cm = closeRe.exec(text)
    const end = cm ? cm.index + cm[0].length : text.length
    blocks.push({ start: hm.index, end, kind: "html" })
  }
  if (blocks.length === 0) return { masked: text, blocks: [] }
  blocks.sort((a, b) => a.start - b.start)
  const merged = []
  for (const b of blocks) {
    const last = merged[merged.length - 1]
    if (last && b.start < last.end) {
      last.end = Math.max(last.end, b.end)
      if (last.kind !== b.kind) last.kind = "mixed"
    } else {
      merged.push({ start: b.start, end: b.end, kind: b.kind })
    }
  }
  blocks = merged.map((b) => ({ ...b, text: text.slice(b.start, b.end) }))
  let masked = ""
  let pos = 0
  blocks.forEach((b, i) => {
    b.token = `\uE000FENCE${i}\uE001`
    masked += text.slice(pos, b.start) + b.token
    pos = b.end
  })
  masked += text.slice(pos)
  return { masked, blocks }
}

function restoreFencedBlocks(text, blocks) {
  if (!blocks.length) return text
  let out = text
  for (const b of blocks) out = out.split(b.token).join(b.text)
  return out
}

function fencedBlockBody(blockText) {
  const lines = blockText.split(/\r?\n/)
  if (lines.length && /^[ \t]{0,3}(`{3,}|~{3,})/.test(lines[0])) lines.shift()
  if (lines.length && /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*\r?$/.test(lines[lines.length - 1])) lines.pop()
  return lines.join("\n")
}

function insideInlineCode(text, pos) {
  const lineStart = Math.max(text.lastIndexOf("\n", pos - 1) + 1, text.lastIndexOf("\r", pos - 1) + 1)
  let inCode = false
  for (let i = lineStart; i < pos; i += 1) {
    if (text[i] !== "`") continue
    let j = i
    while (j < pos && text[j] === "`") j += 1
    inCode = !inCode
    i = j - 1
  }
  return inCode
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function afterQuote(text, pos) {
  const ch = text[pos - 1]
  return ch === "'" || ch === '"' || ch === "`"
}

function isEscapedBackslash(text, pos) {
  let n = 0
  for (let i = pos - 1; i >= 0 && text[i] === "\\"; i -= 1) n += 1
  return n % 2 === 1
}

// Markdown blockquote ("<tool_call>...", quoted history) and list item lines
// ("- <tool_call>...", enumerated examples) are prose quoting a tag, not an
// executable call. Real calls are written as bare blocks at line start.
function isMarkdownQuotedLinePrefix(text, pos) {
  const lineStart = Math.max(text.lastIndexOf("\n", pos - 1) + 1, text.lastIndexOf("\r", pos - 1) + 1)
  const line = text.slice(lineStart, pos)
  return /^[ \t]{0,3}>/.test(line) || /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/.test(line)
}

function isProtectedProsePos(text, pos) {
  return (
    afterQuote(text, pos) ||
    insideInlineCode(text, pos) ||
    isEscapedBackslash(text, pos) ||
    isMarkdownQuotedLinePrefix(text, pos)
  )
}

function htmlUnescape(s) {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#([0-9]+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
}

function cleanParamVal(val, isCode = false) {
  let s = String(val ?? "")
  let hasCdata = false
  const cd = /<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)/.exec(s)
  if (cd) {
    s = cd[1]
    hasCdata = true
  }
  if (!hasCdata && s.includes("&")) s = htmlUnescape(s)
  if (isCode) {
    s = s.replace(/^\r?\n/, "").replace(/\r?\n$/, "")
  } else {
    s = s.trim()
  }
  return s
}

function attrValue(attrs, name) {
  const re = new RegExp(
    `\\b${escapeRe(name)}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+))`,
    "i",
  )
  const m = re.exec(attrs || "")
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : ""
}

// ---------------------------------------------------------------------------
// JSON cleaning / repair (ported from agent-tool-parser cleaners.py)
// ---------------------------------------------------------------------------

function normalizeTruncatedJsonPrefix(s) {
  const trimmed = s.replace(/^\s+/, "")
  const prefix = s.slice(0, s.length - trimmed.length)
  if (/^(?:tool|name|action)":/.test(trimmed)) return prefix + '{"' + trimmed
  if (/^"(?:tool|name|action)":/.test(trimmed)) return prefix + "{" + trimmed
  let m = /^\{\s*"(?::|\s*:)\s*/.exec(trimmed)
  if (m) return prefix + '{"tool": ' + trimmed.slice(m[0].length)
  m = /^\s*"(?::|\s*:)\s*/.exec(trimmed)
  if (m) return prefix + '{"tool": ' + trimmed.slice(m[0].length)
  m = /^\s*:\s*/.exec(trimmed)
  if (m) return prefix + '{"tool": ' + trimmed.slice(m[0].length)
  return s
}

// jsonrepair intentionally drops unknown backslash escapes (e.g. Windows
// paths like C:\Users\demo -> C:Usersdemo). Pre-escape illegal escapes inside
// strings so literal backslashes survive repair.
function escapeIllegalJsonStringEscapes(src) {
  let out = ""
  let quote = null
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i]
    if (!quote) {
      if (c === '"' || c === "'") quote = c
      out += c
      continue
    }
    if (c === quote) {
      quote = null
      out += c
      continue
    }
    if (c !== "\\") {
      out += c
      continue
    }
    const next = src[i + 1]
    if (next === undefined) {
      out += "\\\\"
      continue
    }
    if ('"\\/bfnrt'.includes(next) || next === quote) {
      out += "\\" + next
      i += 1
      continue
    }
    if (next === "u") {
      const hex = src.slice(i + 2, i + 6)
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += "\\u" + hex
        i += 5
        continue
      }
      out += "\\\\"
      continue
    }
    out += "\\\\" + next
    i += 1
  }
  return out
}

// Missing colon after an object key: `"arguments"{"command":...}`.
// Only insert when the string is in key position (after `{` or `,`) and the
// next non-space char is `{` or `[`; valid JSON never needs this rewrite.
function insertMissingKeyColons(src) {
  let out = ""
  let lastSig = ""
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (ch === '"') {
      let j = i + 1
      let esc = false
      while (j < src.length) {
        const c = src[j]
        if (esc) esc = false
        else if (c === "\\") esc = true
        else if (c === '"') break
        j += 1
      }
      if (j >= src.length) {
        out += src.slice(i)
        break
      }
      let k = j + 1
      while (k < src.length && /\s/.test(src[k])) k += 1
      const next = src[k]
      out += src.slice(i, j + 1)
      if ((lastSig === "{" || lastSig === ",") && (next === "{" || next === "[")) out += ":"
      lastSig = '"'
      i = j + 1
      continue
    }
    out += ch
    if (!/\s/.test(ch)) lastSig = ch
    i += 1
  }
  return out
}

function isValidStructuralClosingQuote(chars, idx, isKey, inObject) {
  let j = idx + 1
  const n = chars.length
  while (j < n && /\s/.test(chars[j])) j += 1
  if (j >= n) return true
  const next = chars[j]
  if (isKey) return next === ":"
  // Inside an object, `]` cannot close the value string; inside an array, `}`
  // cannot. This keeps `grep -o '"jobId":"[^"]*"'` in a command intact.
  if (next === "}") return inObject
  if (next === "]") return !inObject
  if (next === ",") {
    if (!inObject) return true
    let k = j + 1
    while (k < n && /\s/.test(chars[k])) k += 1
    if (k >= n) return true
    if (chars[k] === "}" || chars[k] === "]") return true
    if (chars[k] === '"') {
      let q = k + 1
      let esc = false
      while (q < n) {
        if (esc) esc = false
        else if (chars[q] === "\\") esc = true
        else if (chars[q] === '"') break
        q += 1
      }
      if (q < n) {
        let c = q + 1
        while (c < n && /\s/.test(chars[c])) c += 1
        if (chars[c] === ":") return true
      }
    }
    return false
  }
  return false
}

// Fallback for models that emit unescaped quotes inside JSON string values
// (e.g. shell commands with `grep -o '"id":"..."'`). Only runs after
// JSON.parse and jsonrepair have both failed.
function repairStrayQuotes(src) {
  try {
    JSON.parse(src)
    return src
  } catch { /* repair */ }
  const chars = [...src]
  let out = ""
  let inString = false
  let isKey = false
  let expectKey = false
  const stack = []
  for (let i = 0; i < chars.length; i += 1) {
    const c = chars[i]
    if (!inString) {
      if (c === "{") { stack.push("{"); expectKey = true; out += c }
      else if (c === "[") { stack.push("["); expectKey = false; out += c }
      else if (c === "}") { if (stack[stack.length - 1] === "{") stack.pop(); expectKey = false; out += c }
      else if (c === "]") { if (stack[stack.length - 1] === "[") stack.pop(); expectKey = false; out += c }
      else if (c === ":") { expectKey = false; out += c }
      else if (c === ",") { if (stack[stack.length - 1] === "{") expectKey = true; out += c }
      else if (c === '"') {
        inString = true
        isKey = Boolean(stack.length && stack[stack.length - 1] === "{" && expectKey)
        out += c
      } else out += c
      continue
    }
    if (c === "\\") {
      out += "\\"
      if (i + 1 < chars.length) {
        i += 1
        out += chars[i]
      }
      continue
    }
    if (c === '"') {
      const inObject = stack[stack.length - 1] === "{"
      if (isValidStructuralClosingQuote(chars, i, isKey, inObject)) {
        inString = false
        if (isKey) expectKey = false
        out += '"'
      } else {
        out += '\\"'
      }
      continue
    }
    out += c
  }
  return out
}

export function safeJsonLoads(raw, fallback = undefined) {
  if (typeof raw !== "string") return fallback
  const s = raw.trim()
  if (!s) return fallback
  try {
    return JSON.parse(s)
  } catch { /* repair with jsonrepair below */ }
  const escaped = escapeIllegalJsonStringEscapes(s)
  const candidates = [escaped]
  if (escaped !== s) candidates.push(s)
  const normalized = normalizeTruncatedJsonPrefix(escaped)
  if (!candidates.includes(normalized)) candidates.push(normalized)
  for (const candidate of candidates) {
    try {
      return JSON.parse(jsonrepair(candidate))
    } catch { /* try next */ }
  }
  // Structural fallback: missing key colon + stray unescaped quotes, then
  // illegal escape/truncation cleanup.
  const structurally = escapeIllegalJsonStringEscapes(
    repairStrayQuotes(insertMissingKeyColons(s)),
  )
  for (const candidate of [
    structurally,
    normalizeTruncatedJsonPrefix(structurally),
    completeTruncatedJson(structurally),
  ]) {
    try {
      return JSON.parse(candidate)
    } catch { /* try next */ }
  }
  return fallback
}

/** Complete truncated JSON by closing an open string and bracket stack. */
export function completeTruncatedJson(src) {
  let s = String(src ?? "")
  const stack = []
  let inStr = false
  let quote = '"'
  let esc = false
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (inStr) {
      if (esc) { esc = false; continue }
      if (ch === "\\") { esc = true; continue }
      if (ch === quote) inStr = false
      continue
    }
    if (ch === '"' || ch === "'") { inStr = true; quote = ch; continue }
    if (ch === "{" || ch === "[") stack.push(ch)
    else if (ch === "}" || ch === "]") {
      if (stack.length) stack.pop()
    }
  }
  let out = s
  if (inStr) {
    if (esc) out += "\\"
    out += quote
  }
  const trimmed = out.replace(/\s+$/, "")
  if (trimmed.endsWith(":")) out = trimmed + '""'
  else if (trimmed.endsWith(",")) out = trimmed.slice(0, -1)
  for (let i = stack.length - 1; i >= 0; i -= 1) out += stack[i] === "{" ? "}" : "]"
  return out
}

/**
 * Find a closing </tool_call> outside JSON string literals. Needed when the
 * model emits a truncated JSON object followed by the closing tag (e.g. missing
 * one outer `}` before </tool_call>): the tag must not be fed into jsonrepair.
 */
function findClosingToolCallTag(text) {
  let inStr = false
  let esc = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === "\\") esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      continue
    }
    if (ch === "<") {
      const m = /^<\/tool_call\s*>/i.exec(text.slice(i))
      if (m) return { index: i, length: m[0].length }
    }
  }
  return null
}

/** From text[start] === "{" scan to the matching close; -1 if truncated. */
function scanJsonObjectEnd(text, start) {
  let depth = 0
  let inStr = false
  let quote = '"'
  let esc = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inStr) {
      if (esc) { esc = false; continue }
      if (ch === "\\") { esc = true; continue }
      if (ch === quote) inStr = false
      continue
    }
    if (ch === '"' || ch === "'") { inStr = true; quote = ch; continue }
    if (ch === "{") depth += 1
    else if (ch === "}") {
      depth -= 1
      if (depth === 0) return i + 1
    }
  }
  return -1
}

export function extractJsonObjects(text) {
  const src = normalizeTruncatedJsonPrefix(String(text ?? ""))
  const results = []
  let pos = 0
  while (pos < src.length) {
    const start = src.indexOf("{", pos)
    if (start < 0) break
    const end = scanJsonObjectEnd(src, start)
    if (end > 0) {
      results.push(src.slice(start, end))
      pos = end
      continue
    }
    // Truncated tail: complete and keep as the final candidate.
    const tail = completeTruncatedJson(src.slice(start))
    if (tail) results.push(tail)
    break
  }
  return results
}

// ---------------------------------------------------------------------------
// Tool registry / name & argument normalization
// ---------------------------------------------------------------------------

function toolFunction(tool) {
  if (!isPlainObject(tool)) return null
  if (isPlainObject(tool.function)) return tool.function
  if (typeof tool.name === "string") return tool
  return null
}

function toolSchemaOf(tool) {
  const fn = toolFunction(tool)
  if (fn && isPlainObject(fn.parameters)) return fn.parameters
  if (fn && isPlainObject(fn.input_schema)) return fn.input_schema
  if (isPlainObject(tool) && isPlainObject(tool.parameters)) return tool.parameters
  if (isPlainObject(tool) && isPlainObject(tool.input_schema)) return tool.input_schema
  return null
}

export function buildToolRegistry(tools) {
  const byName = new Map()
  const byLower = new Map()
  const schemas = new Map()
  if (Array.isArray(tools)) {
    for (const tool of tools) {
      const fn = toolFunction(tool)
      const name = typeof fn?.name === "string" ? fn.name.trim() : ""
      if (!name) continue
      byName.set(name, name)
      if (!byLower.has(name.toLowerCase())) byLower.set(name.toLowerCase(), name)
      const schema = toolSchemaOf(tool)
      if (schema) schemas.set(name, schema)
    }
  }
  return {
    byName,
    byLower,
    schemas,
    allowed: byName.size > 0 ? new Set(byName.keys()) : null,
  }
}

function resolveToolName(raw, reg) {
  let name = String(raw ?? "").trim()
  if (!name) return null
  if (!reg.allowed) return name
  if (reg.byName.has(name)) return name
  const lower = reg.byLower.get(name.toLowerCase())
  if (lower) return lower
  for (const pre of ["functions.", "functions:", "default_api:", "tools.", "tool:"]) {
    if (name.startsWith(pre) && name.length > pre.length) {
      const got = resolveToolName(name.slice(pre.length), reg)
      if (got) return got
    }
  }
  const dot = name.indexOf(".")
  if (dot > 0) {
    const head = name.slice(0, dot)
    const tail = name.slice(dot + 1)
    if (reg.byName.has(head) && (head === tail || !reg.byName.has(head + "."))) return reg.byName.get(head)
  }
  const alias = GENERIC_TOOL_ALIASES[name.toLowerCase()]
  if (alias && reg.byName.has(alias) && !reg.byName.has(name)) return alias
  return null
}

function parseArgsValue(value) {
  if (typeof value === "string") {
    const parsed = safeJsonLoads(value, undefined)
    if (parsed !== undefined) return parsed
    return value
  }
  return value
}

const SHELL_META_KEYS = new Set(["name", "tool", "tool_name", "function"])

function unwrapArgumentShell(value, schema) {
  const props = isPlainObject(schema?.properties) ? schema.properties : null
  let cur = value
  for (let depth = 0; depth < 6; depth += 1) {
    if (!isPlainObject(cur)) break
    const keys = Object.keys(cur)
    if (keys.length === 0) break

    // Schema-aware multi-key wrapper unwrap (agent-tool-parser normalize_args
    // direction): any wrapper key (arguments/parameters/params/args/input/...)
    // not declared by this tool's schema is unpacked; remaining outer fields
    // are merged underneath the inner object (inner wins on conflicts).
    // Example: {"name":"Bash","arguments":{"arguments":{...},"description":"x"}}
    // -> inner command + outer description; residual shell metadata ("name")
    // is dropped unless the schema really declares that parameter.
    const mergedInner = {}
    const remaining = {}
    let changed = false
    for (const [k, v] of Object.entries(cur)) {
      if (WRAPPER_ARG_KEYS.includes(k) && !(props && k in props)) {
        const inner = parseArgsValue(v)
        if (isPlainObject(inner)) {
          // Keep the first inner object's fields unless a later wrapper adds new ones.
          for (const [ik, iv] of Object.entries(inner)) {
            if (!(ik in mergedInner)) mergedInner[ik] = iv
          }
          changed = true
          continue
        }
      }
      remaining[k] = v
    }
    if (!changed) break

    const cleaned = {}
    for (const [k, v] of Object.entries(remaining)) {
      if (SHELL_META_KEYS.has(k) && !(props && k in props)) continue
      cleaned[k] = v
    }
    cur = { ...cleaned, ...mergedInner }
  }
  return cur
}

function normalizeArgsObject(name, rawArgs, schema) {
  let args = parseArgsValue(rawArgs)
  if (!isPlainObject(args)) {
    if (args === undefined || args === null) args = {}
    else args = { input: args }
  }
  args = unwrapArgumentShell(args, schema)
  if (!isPlainObject(args)) args = { input: args }

  const props = isPlainObject(schema?.properties) ? schema.properties : null
  const out = {}
  for (const [k, v] of Object.entries(args)) {
    let key = k
    if (props) {
      const low = k.toLowerCase()
      const alias = PARAM_ALIASES[low]
      if (alias && !(k in props) && alias in props) key = alias
    }
    out[key] = v
  }

  // Positional arg0.. mappings (only when the schema/tool expects the target).
  const positional = [
    { names: ["bash", "sh", "shell", "terminal"], key: "arg0", target: "command" },
    { names: ["search", "grep"], key: "arg0", target: "pattern" },
    { names: ["read_file", "view", "view_file"], key: "arg0", target: "path" },
    { names: ["write_file"], key: "arg0", target: "path" },
    { names: ["write_file"], key: "arg1", target: "content" },
  ]
  for (const map of positional) {
    if (map.key in out && map.names.includes(name.toLowerCase()) && !(map.target in out)) {
      if (!props || map.target in props) {
        out[map.target] = out[map.key]
        delete out[map.key]
      }
    }
  }

  if (props) {
    for (const key of ["offset", "limit", "line_number", "line", "timeout"]) {
      const type = props[key]?.type
      if ((type === "integer" || type === "number") && typeof out[key] === "string" && /^-?\d+$/.test(out[key].trim())) {
        out[key] = Number(out[key].trim())
      }
    }
  }
  return out
}

function inferToolName(args, reg) {
  if (!reg.allowed || !isPlainObject(args)) return null
  const keys = Object.keys(args)
  if (keys.length === 0) return null
  const matches = []
  for (const name of reg.allowed) {
    const schema = reg.schemas.get(name)
    if (!isPlainObject(schema)) continue
    const props = isPlainObject(schema.properties) ? schema.properties : {}
    const required = Array.isArray(schema.required) ? schema.required : []
    if (!keys.every((k) => k in props)) continue
    if (!required.every((r) => r in args)) continue
    matches.push(name)
  }
  return matches.length === 1 ? matches[0] : null
}

function makeCall(nameRaw, argsRaw, reg, { hintName = null, allowInfer = true } = {}) {
  let name = resolveToolName(hintName || nameRaw, reg)
  if (!name && allowInfer && !hintName && !nameRaw) {
    name = inferToolName(parseArgsValue(argsRaw), reg)
    if (!name) return null
    if (reg.allowed && !reg.allowed.has(name)) return null
  }
  if (!name) return null
  if (reg.allowed && !reg.allowed.has(name)) return null
  const schema = reg.schemas.get(name)
  const args = normalizeArgsObject(name, argsRaw, schema)
  return { name, arguments: args }
}

function extractCallFromValue(value, reg, { hintName = null, allowInfer = true, depth = 0 } = {}) {
  if (depth > 16 || value === null || value === undefined) return []
  if (Array.isArray(value)) {
    const calls = []
    for (const item of value) {
      calls.push(...extractCallFromValue(item, reg, { hintName, allowInfer, depth: depth + 1 }))
    }
    return calls
  }
  if (!isPlainObject(value)) return []

  if (Array.isArray(value.tool_calls) && value.tool_calls.length > 0) {
    return value.tool_calls.flatMap((item) =>
      extractCallFromValue(item, reg, { hintName: null, allowInfer, depth: depth + 1 }),
    )
  }
  if (isPlainObject(value.function_call)) {
    return extractCallFromValue(value.function_call, reg, { hintName, allowInfer, depth: depth + 1 })
  }
  if (isPlainObject(value.function)) {
    const sub = extractCallFromValue(value.function, reg, { hintName, allowInfer, depth: depth + 1 })
    if (sub.length) return sub
  }

  let nameRaw = hintName
  if (!nameRaw) {
    for (const k of ["name", "tool", "tool_name", "action"]) {
      if (typeof value[k] === "string" && value[k].trim()) { nameRaw = value[k].trim(); break }
    }
    if (!nameRaw && typeof value.function === "string" && value.function.trim()) nameRaw = value.function.trim()
  }

  let argsVal
  let argsKey = null
  for (const k of WRAPPER_ARG_KEYS) {
    if (k in value) { argsVal = value[k]; argsKey = k; break }
  }

  // A bare nameless parameter object, e.g. {"command":"ls"} inside <tool_call>.
  if (!nameRaw) {
    if (allowInfer && argsVal === undefined) {
      const inferred = inferToolName(unwrapArgumentShell(value, null), reg)
      if (inferred) return [makeCall(inferred, value, reg, { hintName: inferred })]
    }
    return []
  }

  const resolved = resolveToolName(nameRaw, reg)
  if (!resolved) return []

  let args
  if (argsVal !== undefined) {
    const parsed = parseArgsValue(argsVal)
    args = parsed
  } else {
    args = {}
  }
  if (!isPlainObject(args)) {
    args = args === undefined || args === null ? {} : { input: args }
  }
  const extraMeta = new Set([
    "name", "tool", "tool_name", "action", "function", "type", "id",
    "arguments", "parameters", "params", "args", "action_input", "tool_input", "input",
  ])
  for (const [k, v] of Object.entries(value)) {
    if (!extraMeta.has(k)) args[k] = v
  }
  const call = makeCall(resolved, args, reg, { hintName: resolved })
  return call ? [call] : []
}

// ---------------------------------------------------------------------------
// XML-ish helpers
// ---------------------------------------------------------------------------

function parseParameterOpen(attrs) {
  let rest = String(attrs ?? "").trim()
  if (rest.startsWith("=")) rest = rest.slice(1).trim()
  const name = attrValue(attrs, "name") || attrValue(attrs, "key") || attrValue(attrs, "tool_name")
  if (name) return { name: name.trim(), rawAttrs: attrs }
  // <parameter=foo> form (Qwen)
  const m = /^=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/.exec(String(attrs ?? ""))
  if (m) return { name: (m[1] ?? m[2] ?? m[3]).trim(), rawAttrs: attrs }
  const m2 = /^([A-Za-z_][\w.-]*)\s*$/.exec(rest)
  if (m2) return { name: m2[1], rawAttrs: attrs }
  return { name: "", rawAttrs: attrs }
}

function findParamClose(body, from) {
  const re = new RegExp(
    String.raw`<\/\s*` +
      String.raw`(?:[|｜][\s|｜]*DSML[\s|｜]*\s*|[A-Za-z_][\w-]*:)?(?:parameter|param|arg|argument|invoke|tool_invoke|tool_call|tool_calls|function_calls|tool_use)\b[^<>]*>`,
    "gi",
  )
  re.lastIndex = from
  const m = re.exec(body)
  return m ? { start: m.index, end: m.index + m[0].length, raw: m[0] } : null
}

function extractXmlParameters(body) {
  const params = []
  const opens = []
  PARAM_TAG_RE.lastIndex = 0
  let m
  while ((m = PARAM_TAG_RE.exec(body))) {
    const parsed = parseParameterOpen(m[2])
    if (!parsed.name) continue
    opens.push({ start: m.index, contentStart: m.index + m[0].length, name: parsed.name.toLowerCase(), attrs: m[2], raw: m[0] })
  }
  for (let i = 0; i < opens.length; i += 1) {
    const open = opens[i]
    const close = findParamClose(body, open.contentStart)
    const nextOpen = i + 1 < opens.length ? opens[i + 1].start : body.length
    let end = body.length
    if (close && close.start < nextOpen) end = close.start
    else if (nextOpen < body.length) end = nextOpen
    let val = body.slice(open.contentStart, end)
    const isString = /\bstring\s*=\s*["']?true["']?/i.test(open.attrs || "")
    const isCode = CODE_PARAM_KEYS.has(open.name)
    val = cleanParamVal(val, isCode)
    let parsedVal = val
    if (!isString && !isCode && (val.startsWith("{") || val.startsWith("["))) {
      const p = safeJsonLoads(val, undefined)
      if (p !== undefined) parsedVal = p
    } else if (!isString && !isCode) {
      const trimmed = val.trim()
      if (trimmed === "true" || trimmed === "false" || trimmed === "null" || /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
        const p = safeJsonLoads(trimmed, undefined)
        if (p !== undefined) parsedVal = p
      }
    }
    params.push([open.name, parsedVal])
  }
  return params
}

function extractChildTags(body) {
  const args = {}
  const re = /<([A-Za-z_][\w.-]*)>([\s\S]*?)<\/\1\s*>/g
  let m
  const skip = new Set(["name", "tool_name", "function_name", "tool", "function", "arguments", "parameters"])
  while ((m = re.exec(body))) {
    const tag = m[1].toLowerCase()
    if (skip.has(tag)) continue
    const isCode = CODE_PARAM_KEYS.has(tag)
    const val = cleanParamVal(m[2], isCode)
    let parsed = val
    if (!isCode && (val.startsWith("{") || val.startsWith("["))) {
      const p = safeJsonLoads(val, undefined)
      if (p !== undefined) parsed = p
    }
    args[tag] = parsed
  }
  return args
}

function parseInvokeBody(body, name, reg) {
  const params = extractXmlParameters(body)
  let args = {}
  if (params.length > 0) {
    for (const [k, v] of params) args[k] = v
  } else {
    // Anthropic: <name>read</name><input>{...}</input> / <arguments>...</arguments>
    let childName = ""
    const nameTag = /<(?:name|tool_name|function_name)>\s*([^<>\s]+)/i.exec(body)
    if (nameTag) childName = nameTag[1]
    const wrapMatch = /<(arguments|parameters|input)\b[^>]*>([\s\S]*?)(?:<\/\1\s*>|$)/i.exec(body)
    if (wrapMatch) {
      const inner = wrapMatch[2].trim()
      if (inner.startsWith("{") || inner.startsWith("[")) {
        const p = safeJsonLoads(inner, undefined)
        if (isPlainObject(p)) args = p
      }
      if (Object.keys(args).length === 0) {
        // Maybe direct child tags inside input/arguments block.
        const parsed = extractChildTags(inner)
        if (Object.keys(parsed).length) args = parsed
        else if (inner && wrapMatch[1].toLowerCase() === "input") args = { input: cleanParamVal(inner, false) }
      }
    } else {
      const child = extractChildTags(body)
      if (Object.keys(child).length) args = child
    }
    if (Object.keys(args).length === 0) {
      const jsonCand = extractJsonObjects(body)
      for (const cand of jsonCand) {
        const p = safeJsonLoads(cand, undefined)
        if (isPlainObject(p)) {
          const extracted = extractCallFromValue(p, reg, { allowInfer: false })
          if (extracted.length) {
            return { call: extracted[0], childName }
          }
        }
      }
      const m = /\{[\s\S]*\}/.exec(body)
      if (m) {
        const p = safeJsonLoads(m[0], undefined)
        if (isPlainObject(p)) {
          if (!name) {
            const n = p.name || p.tool || p.tool_name || p.action
            if (typeof n === "string") name = n
          }
          const innerArgs = p.arguments ?? p.parameters ?? p.input
          if (isPlainObject(innerArgs)) args = innerArgs
          else {
            args = { ...p }
            delete args.name; delete args.tool; delete args.tool_name; delete args.action
          }
        }
      }
    }
    if (!name && childName) name = childName
  }
  if (!name) return { call: null, childName: "" }
  const call = makeCall(name, args, reg, { hintName: name })
  return { call, childName: "" }
}

function extractInvokeStyle(text, calls, reg) {
  let out = ""
  let pos = 0
  let changed = false
  let searchFrom = 0
  while (searchFrom < text.length) {
    INVOKE_TAG_RE.lastIndex = searchFrom
    const m = INVOKE_TAG_RE.exec(text)
    if (!m) break
    const open = m.index
    const tag = m[1].toLowerCase()
    const fullTag = m[0]
    // Skip <tool_call> handled by the Hermes/GLM extractor, and quoted mentions.
    if (tag === "tool_call" || tag === "tool_calls" || tag === "function_calls") {
      // function_calls is a wrapper; we only strip its tags after extracting invokes.
      searchFrom = open + 1
      continue
    }
    if (isProtectedProsePos(text, open)) {
      searchFrom = open + 1
      continue
    }
    const attrs = m[2] || ""
    // Use the captured tag (invoke / tool_use / ...), not the leading
    // DSML/namespace prefix, when locating the matching close tag.
    const tagName = tag
    const isNamespaced = /^[^<]*[A-Za-z_][\w-]*:/.test(fullTag.replace(/^<\s*/, ""))
    const closeRe = new RegExp(
      String.raw`<\/\s*(?:[|｜][\s|｜]*DSML[\s|｜]*\s*|[A-Za-z_][\w-]*:)?(?:tool\s+)?` + escapeRe(tagName) + String.raw`\b[^<>]*>`,
      "gi",
    )
    closeRe.lastIndex = open + fullTag.length
    const closeM = closeRe.exec(text)
    const nextOpenRe = new RegExp(
      String.raw`<\s*(?:` +
        DSML_PREFIX_RE +
        String.raw`)?(?:tool\s+)?(?:${TOOL_TAGS.join("|")}|tool_call|tool_calls)\b[^<>]*>`,
      "gi",
    )
    nextOpenRe.lastIndex = open + fullTag.length
    const nextOpen = nextOpenRe.exec(text)
    let end = text.length
    let closed = false
    if (closeM && (!nextOpen || closeM.index < nextOpen.index)) {
      end = closeM.index + closeM[0].length
      closed = true
    } else if (nextOpen) {
      end = nextOpen.index
    }
    // A namespaced invoke (e.g. <atem:invoke>) that is cut short is not a call.
    if (isNamespaced && !closed) {
      // Drop its tags but not prose; advance past open tag.
      out += text.slice(pos, open)
      pos = open + fullTag.length
      searchFrom = pos
      changed = true
      continue
    }
    const bodyEnd = closeM && closed ? closeM.index : end
    const body = text.slice(open + fullTag.length, bodyEnd)
    let name = attrValue(attrs, "name") || attrValue(attrs, "tool") || attrValue(attrs, "tool_name") || attrValue(attrs, "function")
    if (!name) {
      const childName = /<(?:name|tool_name|function_name)>\s*([^<>\s]+)/i.exec(body)
      if (childName) name = childName[1]
      else {
        const fnEq = /<[|｜]*(?:dsml[|｜]*)?(?:function|tool|invoke|action|func)\s*=\s*["']?([^<>\s"']+)/i.exec(body)
        if (fnEq) name = fnEq[1]
      }
    }
    const parsed = parseInvokeBody(body, name, reg)
    let call = parsed.call
    if (!call && parsed.childName) call = makeCall(parsed.childName, {}, reg, { hintName: parsed.childName })
    if (call) {
      out += text.slice(pos, open)
      calls.push(call)
      pos = skipOrphanCloseTag(text, end)
      searchFrom = pos
      changed = true
    } else {
      searchFrom = open + 1
    }
  }
  if (!changed) return text
  return out + text.slice(pos)
}

// ---------------------------------------------------------------------------
// <tool_call> (Hermes / GLM / half-Hermes parameter / attribute / unclosed)
// ---------------------------------------------------------------------------

function parseToolCallBody(content, attrsName, reg, opts = {}) {
  const lead = content.replace(/^\s+/, "")
  const leadLen = content.length - lead.length
  if (!lead) return null
  // markdown fenced JSON inside the block
  let body = lead
  let fence = 0
  const f = /^```(?:json)?\s*/i.exec(body)
  if (f) {
    fence = f[0].length
    body = body.slice(fence)
  }
  const trimQuotes = (s) => s

  // 1) DeepSeek half-Hermes: {"name":"x"} <parameter name="k">v</parameter>
  const headParam = /^\{\s*"name"\s*:\s*"([^"]+)"\s*\}?\s*>?\s*/.exec(body)
  if (headParam) {
    const rest = body.slice(headParam[0].length)
    if (/^<(?:\s*[|｜])?(?:parameter|param|arg|argument)/i.test(rest.trim())) {
      const params = extractXmlParameters(rest)
      if (params.length > 0) {
        const args = {}
        for (const [k, v] of params) args[k] = v
        const call = makeCall(attrsName || headParam[1], args, reg, { hintName: attrsName || headParam[1] })
        if (call) {
          // Consume through </tool_call> / next block / the last parameter close,
          // leaving any trailing prose intact.
          const close = /<\/tool_call\s*>/i.exec(rest)
          let relEnd
          if (close) {
            relEnd = close.index + close[0].length
          } else {
            const nextOpen = rest.search(/<tool_call\b/i)
            const limit = nextOpen >= 0 ? nextOpen : rest.length
            const closeParamRe = /<\/\s*(?:(?:[|｜][\s|｜]*DSML[\s|｜]*\s*)|(?:[A-Za-z_][\w-]*:))?(?:parameter|param|arg|argument)\b[^<>]*>/gi
            let lastEnd = -1
            let pmEnd
            while ((pmEnd = closeParamRe.exec(rest)) && pmEnd.index < limit) {
              lastEnd = pmEnd.index + pmEnd[0].length
            }
            relEnd = lastEnd >= 0 ? lastEnd : limit
          }
          return { call, consumed: leadLen + fence + headParam[0].length + relEnd }
        }
      }
    }
  }

  // 2) Hermes / OpenAI-style JSON object
  if (body.startsWith("{")) {
    const end = scanJsonObjectEnd(body, 0)
    let truncated = end < 0
    let closingTag = truncated ? findClosingToolCallTag(body) : null
    let candidateRaw = truncated
      ? closingTag
        ? body.slice(0, closingTag.index)
        : body
      : body.slice(0, end)
    let truncatedEnd = truncated ? (closingTag ? closingTag.index + closingTag.length : body.length) : end
    let parsed = safeJsonLoads(candidateRaw, undefined)
    if (parsed === undefined && truncated) {
      parsed = safeJsonLoads(completeTruncatedJson(candidateRaw), undefined)
    }
    if (parsed === undefined) {
      // The quote-insensitive scanner can stop at a stray quote inside a
      // malformed command string. Retry the whole payload (minus a trailing
      // real closing tag) before giving up.
      const closeIdx = body.search(/<\/tool_call\s*>/i)
      const retryRaw = closeIdx >= 0 ? body.slice(0, closeIdx) : body
      if (retryRaw !== candidateRaw) {
        const retry = safeJsonLoads(retryRaw, undefined)
        if (isPlainObject(retry)) {
          parsed = retry
          candidateRaw = retryRaw
          truncated = true
          if (closeIdx >= 0) {
            const m = /^<\/tool_call\s*>/i.exec(body.slice(closeIdx))
            closingTag = { index: closeIdx, length: m ? m[0].length : 0 }
            truncatedEnd = closeIdx + (m ? m[0].length : 0)
          } else {
            closingTag = null
            truncatedEnd = body.length
          }
        }
      }
    }
    if (isPlainObject(parsed)) {
      let afterLen = end > 0 ? end : candidateRaw.length
      // Check for parameter tags following a name-only JSON head.
      const tail = body.slice(afterLen)
      const tailTrim = tail.replace(/^\s+/, "")
      if (tailTrim.startsWith("<parameter") || tailTrim.startsWith("<param") || tailTrim.startsWith("<arg")) {
        const params = extractXmlParameters(tail)
        if (params.length > 0 && !parsed.arguments && !parsed.parameters && !parsed.input) {
          const args = {}
          for (const [k, v] of params) args[k] = v
          const call = makeCall(attrsName || parsed.name || parsed.tool || parsed.action, args, reg)
          if (call) {
            const closeM = /<\/tool_call\s*>/i.exec(tail)
            const n = afterLen + (closeM ? closeM.index + closeM[0].length : tail.length)
            return { call, consumed: leadLen + fence + n, unclosed: !closeM }
          }
        }
      }

      let calls
      if (attrsName && !parsed.name && !parsed.tool && !parsed.tool_name && !parsed.action && !parsed.function) {
        const call = makeCall(attrsName, parsed, reg, { hintName: attrsName })
        calls = call ? [call] : []
      } else {
        calls = extractCallFromValue(parsed, reg, { hintName: attrsName || null })
      }

      // For a closed tag, require only whitespace/junk braces/quotes before </tool_call>.
      let junkLen = afterLen
      if (!truncated) {
        // allow trailing braces/brackets/quotes/> (GLM/Hermes junk like }}</tool_call>)
        let q = afterLen
        while (q < body.length && /[\s}\]"'>]/.test(body[q])) q += 1
        const next = body.slice(q)
        const closeAtStart = /^<\/tool_call\s*>/i.test(next)
        if (closeAtStart) {
          const closeLen = /^<\/tool_call\s*>/i.exec(next)[0].length
          if (calls.length > 0) {
            return {
              calls,
              consumed: leadLen + fence + q + closeLen,
              closed: true,
            }
          }
          return { invalid: true }
        }
        // If extra non-junk text appears before a closing tag, invalid (test: JSON + " extra" + </tool_call>)
        const laterClose = /<\/tool_call\s*>/i.exec(body.slice(afterLen))
        if (laterClose && body.slice(afterLen, afterLen + laterClose.index).trim() !== "") {
          // But if the extra is prose after an unclosed JSON, the existing behavior
          // keeps the JSON call and leaves the prose. Only treat as invalid when
          // a closing tag exists AND the unmatched junk is non-whitespace.
          return { invalid: true }
        }
        junkLen = q
        if (calls.length > 0) {
          // unclosed complete JSON; consume through the object (+ harmless junk)
          return { calls, consumed: leadLen + fence + junkLen, closed: false }
        }
      } else if (calls.length > 0) {
        // Truncated JSON: consume through the optional closing tag (but don't
        // swallow prose that follows it).
        return { calls, consumed: leadLen + fence + truncatedEnd, closed: Boolean(closingTag) }
      }
    }
  }

  // 2b) Hybrid attr-name + child arguments wrapper:
  // <tool_call name="Write"><arguments>{"file_path":...}</arguments></tool_call>
  if (attrsName) {
    const wrapped = /^\s*<(arguments|parameters|params|input)\b[^>]*>([\s\S]*?)<\/\1\s*>/i.exec(body)
    if (wrapped) {
      const rest = body.slice(wrapped[0].length)
      const restLead = /^\s*/.exec(rest)[0].length
      const closeM = /^<\/tool_call\s*>/i.exec(rest.slice(restLead))
      const nextBlock = /^<tool_call\b/i.test(rest.slice(restLead))
      if (closeM || rest.slice(restLead).trim() === "" || nextBlock) {
        const inner = wrapped[2].trim()
        let parsed = inner ? safeJsonLoads(inner, undefined) : {}
        if (typeof parsed === "string") parsed = safeJsonLoads(parsed, undefined)
        if (isPlainObject(parsed)) {
          const looksLikeCall = ["name", "tool", "tool_name", "function"].some((k) => k in parsed)
          const extracted = looksLikeCall ? extractCallFromValue(parsed, reg, { hintName: attrsName }) : []
          const call =
            extracted.length > 0
              ? extracted[0]
              : makeCall(attrsName, parsed, reg, { hintName: attrsName })
          if (call) {
            const consumedExtra = wrapped[0].length + restLead + (closeM ? closeM[0].length : 0)
            return {
              call,
              consumed: leadLen + fence + consumedExtra,
              closed: Boolean(closeM),
            }
          }
        }
      }
    }
  }

  // 3) GLM: <tool_call>name<arg_key>k</arg_key><arg_value>v</arg_value>...</tool_call>
  const glmName = /^\s*([^\s<>{}"]+)\s*/.exec(body)
  if (glmName && !body.trimStart().startsWith("<")) {
    let n = glmName[0].length
    const args = {}
    let pairs = 0
    const pairRe = /^\s*<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/i
    while (true) {
      const pm = pairRe.exec(body.slice(n))
      if (!pm) break
      const key = pm[1].trim()
      const rawVal = pm[2]
      let val = rawVal
      const parsed = safeJsonLoads(rawVal.trim(), undefined)
      if (parsed !== undefined) val = parsed
      args[key] = val
      n += pm[0].length
      pairs += 1
    }
    if (pairs > 0) {
      const rest = body.slice(n)
      const trimmedRest = rest.replace(/^\s+/, "")
      const close = /^<\/tool_call\s*>/i.exec(trimmedRest)
      if (close || trimmedRest === "" || /^<tool_call\b/i.test(trimmedRest)) {
        const consumedExtra = close ? rest.length - trimmedRest.length + close[0].length : rest.length
        const name = attrsName || glmName[1]
        const call = makeCall(name, args, reg, { hintName: name })
        if (call) {
          return { call, consumed: leadLen + fence + n + consumedExtra, closed: Boolean(close) }
        }
      }
    }
  }

  // 4) Bare parameter tags (no name JSON/attr): infer name from schema if possible.
  if (/^\s*<(?:[|｜][\s|｜]*DSML[\s|｜]*\s*)?(?:parameter|param|arg|argument)\b/i.test(body)) {
    const params = extractXmlParameters(body)
    if (params.length > 0) {
      const args = {}
      for (const [k, v] of params) args[k] = v
      const inferred = attrsName || inferToolName(args, reg)
      if (inferred) {
        const call = makeCall(inferred, args, reg, { hintName: inferred })
        if (call) {
          const closeM = /<\/tool_call\s*>/i.exec(body)
          return { call, consumed: leadLen + (closeM ? closeM.index + closeM[0].length : body.length), closed: Boolean(closeM) }
        }
      }
    }
  }
  return null
}

function findNextToolCallOpen(text, from) {
  const re = /<tool_call\b[^<>]*>/gi
  re.lastIndex = from
  let m
  while ((m = re.exec(text))) {
    if (isProtectedProsePos(text, m.index)) continue
    return { index: m.index, match: m[0], attrs: m[0].replace(/^<tool_call\b/i, "").replace(/>$/, "") }
  }
  return null
}

function parseTagAttributePairs(attrs) {
  const out = []
  const re = /([A-Za-z_][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))/g
  let m
  while ((m = re.exec(attrs))) out.push([m[1], m[2] ?? m[3] ?? m[4] ?? ""])
  return out
}

function extractAttributePayloadCall(attrs, attrsName, reg, bodyRest) {
  if (!attrs) return null
  const closeM = /^\s*<\/tool_call\s*>/i.exec(bodyRest)
  const restTrim = bodyRest.replace(/^\s+/, "")
  if (!closeM && restTrim !== "" && !/^<tool_call\b/i.test(restTrim)) return null
  const pairs = parseTagAttributePairs(attrs)
  const meta = new Set(["name", "tool", "tool_name", "function", "type", "id"])
  const args = {}
  let hasArg = false
  for (const [key, raw] of pairs) {
    if (meta.has(key.toLowerCase())) continue
    hasArg = true
    if (WRAPPER_ARG_KEYS.includes(key)) {
      let parsed = safeJsonLoads(raw, undefined)
      if (typeof parsed === "string") parsed = safeJsonLoads(parsed, undefined)
      if (isPlainObject(parsed)) {
        Object.assign(args, parsed)
        continue
      }
    }
    args[key] = raw
  }
  if (!hasArg) return null
  if (!attrsName) return null
  const call = makeCall(attrsName, args, reg, { hintName: attrsName })
  if (!call) return null
  const consumed = closeM ? closeM[0].length : 0
  return { call, consumed }
}

function extractToolCallBlocks(text, calls, reg) {
  let out = ""
  let pos = 0
  let search = 0
  while (search < text.length) {
    const found = findNextToolCallOpen(text, search)
    if (!found) break
    const open = found.index
    const contentStart = open + found.match.length
    const attrsName = attrValue(found.attrs, "name") || attrValue(found.attrs, "tool") || attrValue(found.attrs, "tool_name") || ""
    const bodyRest = text.slice(contentStart)
    const attrCall = extractAttributePayloadCall(found.attrs, attrsName, reg, bodyRest)
    if (attrCall) {
      out += text.slice(pos, open)
      calls.push(attrCall.call)
      pos = skipOrphanCloseTag(text, contentStart + attrCall.consumed)
      search = pos
      continue
    }
    const parsed = parseToolCallBody(bodyRest, attrsName, reg)
    if (!parsed || parsed.invalid) {
      search = open + 1
      continue
    }
    const consumed = parsed.consumed
    const newCalls = parsed.calls ?? (parsed.call ? [parsed.call] : [])
    if (newCalls.length === 0) {
      search = open + 1
      continue
    }
    out += text.slice(pos, open)
    calls.push(...newCalls)
    pos = skipOrphanCloseTag(text, contentStart + consumed)
    search = pos
  }
  if (pos === 0) return text
  return out + text.slice(pos)
}

// ---------------------------------------------------------------------------
// Other dialects
// ---------------------------------------------------------------------------

function extractNativeDeepSeek(text, calls, reg) {
  if (!/<[|｜][^<>]*(?:tool[▁_\s]*calls?[▁_\s]*begin|tool[▁_\s]*sep)/i.test(text)) return text
  return text.replace(
    /<[|｜][^<>]*?tool[▁_\s]*calls?[▁_\s]*begin[|｜]?[^<>]*>([\s\S]*?)(?:<[|｜][^<>]*?tool[▁_\s]*calls?[▁_\s]*end[|｜]?[^<>]*>)?(?=<[|｜][^<>]*?eot[^<>]*>|$)/gi,
    (whole, block) => {
      const beginRe = /<[|｜][^<>]*?tool[▁_\s]*call[▁_\s]*begin[|｜]?[^<>]*>|(?<!tool[▁_\s]*)function=/gi
      // Split block on per-call begin markers.
      const parts = block.split(/<[|｜][^<>]*?tool[▁_\s]*call[▁_\s]*begin[|｜]?[^<>]*>/i)
      let added = false
      for (const src of parts) {
        if (!src.trim()) continue
        let body = src
        let name = ""
        const fn = /(?:function|name|tool|action)\s*[:=]\s*['"]?([\w.:-]+)['"]?/i.exec(body)
        if (fn) name = fn[1]
        const sep = /<[|｜][^<>]*?tool[▁_\s]*sep[|｜]?[^<>]*>/i.exec(body)
        if (sep) body = body.slice(sep.index + sep[0].length)
        else if (fn) body = body.slice(fn.index + fn[0].length)
        const jsonCands = extractJsonObjects(body)
        const data = jsonCands.length ? safeJsonLoads(jsonCands[0], undefined) : safeJsonLoads(body, undefined)
        let args = {}
        let parsedName = name
        if (isPlainObject(data)) {
          if (!parsedName) {
            for (const k of ["name", "tool", "tool_name", "action"]) {
              if (typeof data[k] === "string") { parsedName = data[k]; break }
            }
          }
          const extracted = extractCallFromValue(data, reg, { hintName: parsedName || null, allowInfer: true })
          if (extracted.length) {
            calls.push(...extracted)
            added = true
          }
          continue
        } else if (parsedName) {
          const call = makeCall(parsedName, args, reg, { hintName: parsedName })
          if (call) { calls.push(call); added = true }
        }
      }
      return added ? "" : whole
    },
  )
}

function extractDirectTagFormat(text, calls, reg) {
  if (/<tool_name>/i.test(text) || /<function_name>/i.test(text)) {
    const m = /<(?:tool_name|function_name|tool)>([^<>\s]+)<\/(?:tool_name|function_name|tool)>/i.exec(text)
    if (m && !/<\s*invoke\b/i.test(text)) {
      if (afterQuote(text, m.index) || insideQuotedLine(text, m.index)) return text
      const name = m[1]
      const args = {}
      const re = /<([^\s>/|｜]+)>([\s\S]*?)<\/\1>/g
      let tm
      while ((tm = re.exec(text))) {
        const tag = tm[1].toLowerCase()
        if (["tool_name", "function_name", "tool"].includes(tag)) continue
        const val = cleanParamVal(tm[2], CODE_PARAM_KEYS.has(tag))
        let parsed = val
        if (val.startsWith("{") || val.startsWith("[")) {
          const p = safeJsonLoads(val, undefined)
          if (p !== undefined) parsed = p
        }
        args[tag] = parsed
      }
      const call = makeCall(name, args, reg, { hintName: name })
      if (call) {
        calls.push(call)
        // Remove the contiguous tag block starting at <tool_name>.
        const tagBlock = /^(?:<([A-Za-z_][\w.-]*)>[\s\S]*?<\/\1>\s*)+/.exec(text.slice(m.index))
        const end = tagBlock ? m.index + tagBlock[0].length : m.index + m[0].length
        return text.slice(0, m.index) + text.slice(end)
      }
    }
  }
  return text
}

function extractQwenAgent(text, calls, reg) {
  if (!text.includes("action_name")) return text
  const re = /(?:<[|｜]*action_start[|｜]*>\s*)?<[|｜]*action_name[|｜]*>\s*([\w.:-]+)\s*<[|｜]*action_args[|｜]*>\s*([\s\S]*?)(?:<[|｜]*action_end[|｜]*>|$)/gi
  return text.replace(re, (whole, rawName, argsStr, offset) => {
    if (afterQuote(text, offset) || insideQuotedLine(text, offset)) return whole
    const name = resolveToolName(rawName, reg)
    if (!name) return whole
    const parsed = safeJsonLoads(argsStr.trim(), undefined)
    let args
    if (isPlainObject(parsed)) args = parsed
    else if (parsed !== undefined) args = { input: parsed }
    else args = { input: argsStr.trim() }
    const call = makeCall(name, args, reg, { hintName: name })
    if (!call) return whole
    calls.push(call)
    return ""
  })
}

function extractChatGlm(text, calls, reg) {
  if (!/FUNCTION/i.test(text)) return text
  const re = /(?:✿|\b)FUNCTION(?:✿|\b)\s*:?\s*([\w.:-]+)\s*(?:✿|\b)ARGS(?:✿|\b)\s*:?\s*([\s\S]*?)(?=(?:✿FUNCTION|<\/tool_call>|$))/gi
  return text.replace(re, (whole, rawName, argsStr, offset) => {
    if (afterQuote(text, offset) || insideQuotedLine(text, offset)) return whole
    const name = resolveToolName(rawName, reg)
    if (!name) return whole
    const parsed = safeJsonLoads(argsStr.trim(), undefined)
    const args = isPlainObject(parsed) ? parsed : parsed !== undefined ? { input: parsed } : { input: argsStr.trim() }
    const call = makeCall(name, args, reg, { hintName: name })
    if (!call) return whole
    calls.push(call)
    return ""
  })
}

function extractMistral(text, calls, reg) {
  if (!/\[TOOL_CALLS?\]/i.test(text)) return text
  let out = text
  const markerRe = /\[TOOL_CALLS?\]/gi
  let m
  while ((m = markerRe.exec(out))) {
    const start = m.index
    if (afterQuote(out, start) || insideQuotedLine(out, start)) continue
    let p = start + m[0].length
    while (p < out.length && /\s/.test(out[p])) p += 1
    if (out[p] !== "[" && out[p] !== "{") continue
    let end
    if (out[p] === "{") {
      const e = scanJsonObjectEnd(out, p)
      if (e < 0) continue
      end = e
    } else {
      let depth = 0
      let inStr = false
      let esc = false
      let e = -1
      for (let i = p; i < out.length; i += 1) {
        const c = out[i]
        if (inStr) {
          if (esc) { esc = false; continue }
          if (c === "\\") { esc = true; continue }
          if (c === '"') inStr = false
          continue
        }
        if (c === '"') inStr = true
        else if (c === "[") depth += 1
        else if (c === "]") {
          depth -= 1
          if (depth === 0) { e = i + 1; break }
        }
      }
      if (e < 0) continue
      end = e
    }
    const parsed = safeJsonLoads(out.slice(p, end), undefined)
    if (parsed === undefined) continue
    const extracted = extractCallFromValue(parsed, reg, { allowInfer: false })
    if (extracted.length === 0) continue
    calls.push(...extracted)
    out = out.slice(0, start) + out.slice(end)
    markerRe.lastIndex = start
  }
  return out
}

function extractLlamaPythonTag(text, calls, reg) {
  if (!/python_tag/i.test(text)) return text
  const re = /<[|｜]*python_tag[|｜]*>([\s\S]*?)(?=<[|｜]*python_tag[|｜]*>|<[|｜]*eom_id[|｜]*>|<[|｜]*eot_id[|｜]*>|$)/gi
  return text.replace(re, (whole, body, offset) => {
    if (afterQuote(text, offset) || insideQuotedLine(text, offset)) return whole
    const src = body.trim()
    if (!src) return whole
    let extracted = []
    const parsed = safeJsonLoads(src, undefined)
    if (parsed !== undefined) extracted = extractCallFromValue(parsed, reg, { allowInfer: false })
    if (extracted.length === 0) {
      const py = parsePythonCalls(src, reg)
      extracted = py.calls
    }
    if (extracted.length === 0) return whole
    calls.push(...extracted)
    return ""
  })
}

function extractJsonFallback(text, calls, reg, { remove = true } = {}) {
  let out = text
  let found = false
  // Markdown JSON fences first.
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi
  let fm
  while ((fm = fenceRe.exec(out))) {
    if (afterQuote(out, fm.index) || insideQuotedLine(out, fm.index)) continue
    const blob = fm[1].trim()
    const parsed = safeJsonLoads(blob, undefined)
    if (parsed === undefined) continue
    const extracted = extractCallFromValue(parsed, reg, { allowInfer: true })
    if (extracted.length === 0) continue
    calls.push(...extracted)
    out = out.slice(0, fm.index) + out.slice(fm.index + fm[0].length)
    fenceRe.lastIndex = fm.index
    found = true
  }
  if (found) return remove ? out : text

  const trimmed = out.trim()
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    const parsed = safeJsonLoads(trimmed, undefined)
    if (parsed !== undefined) {
      const extracted = extractCallFromValue(parsed, reg, { allowInfer: true })
      if (extracted.length > 0) {
        calls.push(...extracted)
        return remove ? "" : text
      }
    }
  }

  // Scan balanced objects; only accept explicit tool-call shapes / schema-inferred calls.
  let pos = 0
  while (pos < out.length) {
    const start = out.indexOf("{", pos)
    if (start < 0) break
    if (afterQuote(out, start) || insideQuotedLine(out, start)) { pos = start + 1; continue }
    const end = scanJsonObjectEnd(out, start)
    if (end < 0) {
      const comp = completeTruncatedJson(out.slice(start))
      const parsed = safeJsonLoads(comp, undefined)
      const extracted = parsed !== undefined ? extractCallFromValue(parsed, reg, { allowInfer: true }) : []
      if (extracted.length > 0 && isExplicitCallShape(parsed)) {
        calls.push(...extracted)
        return remove ? out.slice(0, start).trim() : text
      }
      break
    }
    const candidate = out.slice(start, end)
    const parsed = safeJsonLoads(candidate, undefined)
    if (parsed !== undefined && isExplicitCallShape(parsed)) {
      const extracted = extractCallFromValue(parsed, reg, { allowInfer: true })
      if (extracted.length > 0) {
        calls.push(...extracted)
        out = out.slice(0, start) + out.slice(end)
        pos = start
        found = true
        continue
      }
    }
    pos = end
  }
  return found && remove ? out : text
}

function insideQuotedLine(text, idx) {
  const lineStart = Math.max(text.lastIndexOf("\n", idx - 1) + 1, text.lastIndexOf("\r", idx - 1) + 1)
  let quote = null
  let esc = false
  for (let i = lineStart; i < idx; i += 1) {
    const c = text[i]
    if (quote) {
      if (esc) { esc = false; continue }
      if (c === "\\") { esc = true; continue }
      if (c === quote) quote = null
      continue
    }
    // A single quote in prose ("it's") is not a string literal opener.
    if (c === "'" && i > lineStart && /[A-Za-z0-9]/.test(text[i - 1])) continue
    if (c === '"' || c === "'" || c === "`") quote = c
  }
  return quote !== null
}

function isExplicitCallShape(parsed) {
  const items = Array.isArray(parsed) ? parsed : [parsed]
  return items.some((item) => {
    if (!isPlainObject(item)) return false
    if (Array.isArray(item.tool_calls) || isPlainObject(item.function_call)) return true
    if (isPlainObject(item.function) && typeof item.function.name === "string") return true
    if (typeof item.name === "string" && ["arguments", "parameters", "params", "args", "action_input", "tool_input", "input"].some((k) => k in item)) return true
    if (typeof item.tool === "string" || typeof item.tool_name === "string" || typeof item.action === "string") return true
    return false
  })
}

// ---------------------------------------------------------------------------
// Python call syntax (tokenizer/parser; no eval)
// ---------------------------------------------------------------------------

function findMatchingParen(text, openIdx) {
  let depth = 0
  let inTripleD = false
  let inTripleS = false
  let inD = false
  let inS = false
  let esc = false
  for (let i = openIdx; i < text.length; i += 1) {
    const c = text[i]
    if (esc) { esc = false; continue }
    if (c === "\\" && (inTripleD || inTripleS || inD || inS)) { esc = true; continue }
    if (!inS && !inD) {
      if (!inTripleS && text.startsWith('"""', i)) { inTripleD = !inTripleD; i += 2; continue }
      if (!inTripleD && text.startsWith("'''", i)) { inTripleS = !inTripleS; i += 2; continue }
    }
    if (!inTripleD && !inTripleS) {
      if (c === '"' && !inS) { inD = !inD; continue }
      if (c === "'" && !inD) { inS = !inS; continue }
    }
    if (!inTripleD && !inTripleS && !inD && !inS) {
      if (c === "(") depth += 1
      else if (c === ")") {
        depth -= 1
        if (depth === 0) return i
      }
    }
  }
  return -1
}

function splitTopLevelArgs(raw) {
  const out = []
  let cur = ""
  let inD = false
  let inS = false
  let inTripleD = false
  let inTripleS = false
  let esc = false
  let paren = 0
  let bracket = 0
  let brace = 0
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw[i]
    if (esc) { cur += c; esc = false; continue }
    if (c === "\\" && (inD || inS || inTripleD || inTripleS)) { cur += c; esc = true; continue }
    if (!inS && !inD) {
      if (!inTripleS && raw.startsWith('"""', i)) { inTripleD = !inTripleD; cur += '"""'; i += 2; continue }
      if (!inTripleD && raw.startsWith("'''", i)) { inTripleS = !inTripleS; cur += "'''"; i += 2; continue }
    }
    if (!inTripleD && !inTripleS) {
      if (c === '"' && !inS) { inD = !inD; cur += c; continue }
      if (c === "'" && !inD) { inS = !inS; cur += c; continue }
    }
    if (!inTripleD && !inTripleS && !inD && !inS) {
      if (c === "(") paren += 1
      else if (c === ")") paren = Math.max(0, paren - 1)
      else if (c === "[") bracket += 1
      else if (c === "]") bracket = Math.max(0, bracket - 1)
      else if (c === "{") brace += 1
      else if (c === "}") brace = Math.max(0, brace - 1)
      else if (c === "," && paren === 0 && bracket === 0 && brace === 0) {
        if (cur.trim()) out.push(cur.trim())
        cur = ""
        continue
      }
    }
    cur += c
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

function unescapePyString(s) {
  return s.replace(/\\([nrt\\'"])/g, (_, c) => ({ n: "\n", r: "\r", t: "\t", "\\": "\\", '"': '"', "'": "'" })[c])
}

function parsePythonArgValue(raw) {
  const s = raw.trim()
  if (!s) return ""
  if ((s.startsWith('"""') && s.endsWith('"""')) || (s.startsWith("'''") && s.endsWith("'''"))) {
    return unescapePyString(s.slice(3, -3))
  }
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return unescapePyString(s.slice(1, -1))
  }
  const json = safeJsonLoads(s, undefined)
  if (json !== undefined) return json
  if (s === "True") return true
  if (s === "False") return false
  if (s === "None") return null
  return s
}

function parsePythonKwargs(rawArgs) {
  const args = {}
  let pos = 0
  for (const tok of splitTopLevelArgs(rawArgs)) {
    let eq = -1
    let inD = false
    let inS = false
    let esc = false
    let depth = 0
    for (let i = 0; i < tok.length; i += 1) {
      const c = tok[i]
      if (esc) { esc = false; continue }
      if (c === "\\" && (inD || inS)) { esc = true; continue }
      if ((c === '"' || c === "'") && !esc) {
        if (!inD && !inS) { inD = c === '"'; inS = c === "'" }
        else if ((c === '"' && inD) || (c === "'" && inS)) { inD = false; inS = false }
        continue
      }
      if (!inD && !inS) {
        if (c === "(" || c === "[" || c === "{") depth += 1
        else if (c === ")" || c === "]" || c === "}") depth = Math.max(0, depth - 1)
        else if (c === "=" && depth === 0) { eq = i; break }
      }
    }
    if (eq >= 0) {
      args[tok.slice(0, eq).trim()] = parsePythonArgValue(tok.slice(eq + 1))
    } else {
      args[`arg${pos}`] = parsePythonArgValue(tok)
      pos += 1
    }
  }
  return args
}

function normalizePythonFuncName(raw) {
  let s = raw.trim()
  if (s.startsWith("call:")) s = s.slice(5).trim()
  if (s.includes(".")) {
    const parts = s.split(".")
    if (parts.length >= 2 && ["call", "run", "execute", "invoke"].includes(parts[1])) return parts[0]
    if (parts.length >= 2 && ["tool", "tools", "action", "functions"].includes(parts[0])) return parts[1]
    return parts[parts.length - 1]
  }
  return s
}

function parsePythonCalls(text, reg) {
  const calls = []
  const ranges = []
  const builtinsOk = !reg.allowed
  let i = 0
  while (i < text.length) {
    if (text[i] !== "(") { i += 1; continue }
    const openParen = i
    let p = openParen
    while (p > 0 && /\s/.test(text[p - 1])) p -= 1
    const nameEnd = p
    while (p > 0 && /[A-Za-z0-9_.]/.test(text[p - 1])) p -= 1
    const nameStart = p
    if (nameEnd <= nameStart) { i += 1; continue }
    const ident = text.slice(nameStart, nameEnd)
    let lineStart = nameStart
    while (lineStart > 0 && text[lineStart - 1] !== "\n" && text[lineStart - 1] !== "\r") lineStart -= 1
    const before = text.slice(lineStart, nameStart).trim()
    let prefixOk = before === "" || before.endsWith("`")
    const beforeLower = before.toLowerCase()
    if (!prefixOk) prefixOk = PYTHON_PREFIXES.some((pref) => beforeLower.endsWith(pref))
    if (!prefixOk) { i += 1; continue }
    const func = normalizePythonFuncName(ident)
    if (PYTHON_KEYWORDS.has(func)) { i += 1; continue }
    if (!builtinsOk && PYTHON_BUILTINS_IGNORE.has(func) && !reg.byName.has(func)) { i += 1; continue }
    const resolved = resolveToolName(func, reg)
    if (!resolved) { i += 1; continue }
    const close = findMatchingParen(text, openParen)
    if (close < 0) { i += 1; continue }
    const args = parsePythonKwargs(text.slice(openParen + 1, close))
    const call = makeCall(resolved, args, reg, { hintName: resolved })
    if (call) {
      calls.push(call)
      ranges.push([lineStart, close + 1])
      i = close + 1
      continue
    }
    i += 1
  }
  let out = text
  for (let r = ranges.length - 1; r >= 0; r -= 1) {
    const [s, e] = ranges[r]
    out = out.slice(0, s) + out.slice(e)
  }
  return { calls, text: out }
}

function extractPythonFallback(text, calls, reg) {
  // Prefer markdown python fences; otherwise scan bare calls only when there is a plausible call.
  let out = text
  let found = false
  const fenceRe = /```(?:python|py)?\s*([\s\S]*?)```/gi
  let fm
  while ((fm = fenceRe.exec(out))) {
    const res = parsePythonCalls(fm[1], reg)
    if (res.calls.length === 0) continue
    calls.push(...res.calls)
    out = out.slice(0, fm.index) + res.text + out.slice(fm.index + fm[0].length)
    fenceRe.lastIndex = fm.index
    found = true
  }
  if (found) return out
  const res = parsePythonCalls(out, reg)
  if (res.calls.length > 0) {
    calls.push(...res.calls)
    return res.text
  }
  return text
}

function extractReact(text, calls, reg) {
  if (!/Action\s*:/i.test(text)) return text
  const re = /Action:\s*([\w.:-]+)\s*\n\s*Action\s+Input:\s*([\s\S]*?)(?=(?:\n\s*Action\s*:|\n\s*Thought\s*:|$))/gi
  return text.replace(re, (whole, rawName, actionInputRaw, offset) => {
    if (afterQuote(text, offset) || insideQuotedLine(text, offset)) return whole
    const name = resolveToolName(rawName, reg)
    if (!name) return whole
    let input = actionInputRaw.trim()
    const fence = /^```(?:[\w-]+)?\s*([\s\S]*?)\s*```$/.exec(input)
    if (fence) input = fence[1].trim()
    let args = {}
    const parsed = safeJsonLoads(input, undefined)
    if (isPlainObject(parsed)) args = parsed
    else if (name.toLowerCase() === "bash") args = { command: input }
    else if (["read_file", "view_file", "cat"].includes(name.toLowerCase())) args = { path: input }
    else args = { input }
    const call = makeCall(name, args, reg, { hintName: name })
    if (!call) return whole
    calls.push(call)
    return ""
  })
}

const LOOSE_PARAM_RE = /<parameter\b([^<>]*)>([\s\S]*?)<\/parameter\s*>/gi

// issue #54 form 2: bare <parameter name="arguments">…</parameter>
// <parameter name="name">Read</parameter> without a tool_call / invoke / DSML
// wrapper. Consecutive parameter elements form one call; requires a known tool
// name (or an explicit arguments/args/input/parameters key when no tool list
// is available) to avoid eating ordinary XML examples in prose.
function extractBareParameterCalls(text, calls, reg) {
  if (!/<parameter\b/i.test(text)) return text
  const matches = []
  LOOSE_PARAM_RE.lastIndex = 0
  let m
  while ((m = LOOSE_PARAM_RE.exec(text))) {
    matches.push({ start: m.index, end: m.index + m[0].length, attrs: m[1], value: m[2] })
  }
  if (matches.length === 0) return text
  const groups = []
  for (const item of matches) {
    const last = groups[groups.length - 1]
    if (last && /^\s*$/.test(text.slice(last.end, item.start))) {
      last.end = item.end
      last.parts.push(item)
    } else {
      groups.push({ start: item.start, end: item.end, parts: [item] })
    }
  }
  let out = ""
  let last = 0
  let changed = false
  for (const group of groups) {
    const parts = group.parts.map((p) => ({
      name: (attrValue(p.attrs, "name") || attrValue(p.attrs, "key") || "").trim().toLowerCase(),
      attrs: p.attrs,
      value: p.value,
    }))
    const namePart = parts.find((p) => p.name === "name")
    if (!namePart) continue
    const rawName = cleanParamVal(namePart.value, false).trim()
    if (!rawName) continue
    const resolved = resolveToolName(rawName, reg)
    if (!resolved) continue
    const hasWrapper = parts.some((p) => WRAPPER_ARG_KEYS.includes(p.name))
    if (!reg.allowed && !hasWrapper) continue
    const args = {}
    for (const p of parts) {
      if (!p.name || p.name === "name") continue
      const isString = /\bstring\s*=\s*["']?true["']?/i.test(p.attrs || "")
      const isCode = CODE_PARAM_KEYS.has(p.name)
      let val = cleanParamVal(p.value, isCode)
      if (WRAPPER_ARG_KEYS.includes(p.name)) {
        let parsed = safeJsonLoads(val, undefined)
        if (typeof parsed === "string") parsed = safeJsonLoads(parsed, undefined)
        if (isPlainObject(parsed)) {
          Object.assign(args, parsed)
          continue
        }
      }
      if (!isString && !isCode) {
        const trimmed = val.trim()
        if (
          trimmed.startsWith("{") ||
          trimmed.startsWith("[") ||
          trimmed === "true" ||
          trimmed === "false" ||
          trimmed === "null" ||
          /^-?\d+(?:\.\d+)?$/.test(trimmed)
        ) {
          const parsed = safeJsonLoads(trimmed, undefined)
          if (parsed !== undefined) val = parsed
        }
      }
      args[p.name] = val
    }
    const call = makeCall(resolved, args, reg, { hintName: resolved })
    if (!call) continue
    calls.push(call)
    out += text.slice(last, group.start)
    last = group.end
    changed = true
  }
  if (!changed) return text
  return out + text.slice(last)
}

function stripLeftoverTags(text) {
  let out = text
  // DSML tags and known wrappers are noise once calls have been lifted out.
  out = out.replace(/<\s*\/?\s*[|｜][\s|｜]*DSML[\s|｜]*[^>]*>/gi, (m, offset, whole) =>
    isProtectedProsePos(whole, offset) || insideQuotedLine(whole, offset) ? m : "",
  )
  out = out.replace(
    /<\/?\s*(?:[A-Za-z_][\w-]*:function_calls|function_calls|(?:[A-Za-z_][\w-]*:)?minimax:tool_calls?|[A-Za-z_][\w-]*:(?:tool_calls?|invoke|tool_use))\b[^<>]*>/gi,
    (m, offset, whole) => (isProtectedProsePos(whole, offset) || insideQuotedLine(whole, offset) ? m : ""),
  )
  out = out.replace(
    /<[|｜][^<>]*(?:tool[▁_\s]*(?:calls?[▁_\s]*)?(?:begin|end|sep)|eot[▁_\s]*id|eom[▁_\s]*id)[|｜]?[^<>]*>/gi,
    (m, offset, whole) => (isProtectedProsePos(whole, offset) || insideQuotedLine(whole, offset) ? m : ""),
  )
  out = stripOrphanCloseTags(out)
  return out
}

// ---------------------------------------------------------------------------
// @inhuman.tools/tool-call-normalize integration
// ---------------------------------------------------------------------------
// Use the maintained library for clean, closed Hermes <tool_call> JSON replies
// when tools are supplied. DSML/GLM/Anthropic invoke/attribute/unclosed/quoted
// edge cases stay on the local adapter pipeline below (the library does not
// cover them and does not guard quoted literals), but the actual Hermes JSON
// parsing, string-argument unwrapping and JSON repair come from the library.

function isLibrarySafeHermes(text) {
  if (!/<tool_call\s*>/i.test(text)) return false
  if (
    /DSML|<invoke\b|<tool_use\b|<function_calls\b|<minimax:tool_call\b|<arg_key>|<arg_value>|<parameter\b|<\|python_tag\|>|\[TOOL_CALLS?\]|✿FUNCTION|action_name|<tool_name>|<function=|Action:\s*[\w-]+\s*\n\s*Action\s+Input:/i.test(
      text,
    )
  ) {
    return false
  }
  const openRe = /<tool_call\b[^<>]*>/gi
  let m
  let opens = 0
  while ((m = openRe.exec(text))) {
    if (isProtectedProsePos(text, m.index) || insideQuotedLine(text, m.index)) return false
    if (!/^<tool_call\s*>$/i.test(m[0])) return false
    opens += 1
  }
  const closes = (text.match(/<\/tool_call\s*>/gi) ?? []).length
  if (opens === 0 || opens !== closes) return false
  // Let the local extractor handle hallucinated closing tags after a block.
  for (const m of text.matchAll(/<\/tool_call\s*>/gi)) {
    const end = m.index + m[0].length
    if (skipOrphanCloseTag(text, end) !== end) return false
  }
  return true
}

function extractWithLibrary(text, registry) {
  if (registry.byName.size === 0) return null
  if (!isLibrarySafeHermes(text)) return null
  // The library feeds body JSON straight to jsonrepair, which silently drops
  // illegal backslashes (e.g. `E:\docs`, regex `\s`). Let the local path handle
  // those so literal backslashes are preserved.
  if (escapeIllegalJsonStringEscapes(text) !== text) return null
  const libTools = [...registry.byName.values()].map((name) => {
    const schema = registry.schemas.get(name)
    return schema ? { name, parameters: schema } : { name }
  })
  let normalized
  try {
    normalized = normalizeMessage(
      { role: "assistant", content: text },
      { tools: libTools, mode: "repair", idStyle: "stable", requireKnownTool: false },
    )
  } catch {
    return null
  }
  if (!normalized || !Array.isArray(normalized.tool_calls) || normalized.tool_calls.length === 0) return null
  const calls = []
  for (const item of normalized.tool_calls) {
    const rawName = item?.function?.name
    const parsedArgs = safeJsonLoads(item?.function?.arguments ?? "{}", null)
    if (!isPlainObject(parsedArgs)) return null
    const resolved = resolveToolName(rawName, registry)
    if (!resolved) return null
    const schema = registry.schemas.get(resolved)
    const required = Array.isArray(schema?.required) ? schema.required : []
    if (!required.every((key) => key in parsedArgs)) return null
    const call = makeCall(resolved, parsedArgs, registry, { hintName: resolved })
    if (!call) return null
    calls.push(call)
  }
  return { text: normalized.content ?? "", calls }
}

/**
 * Extract all tool calls written as text.
 * @param {string} input
 * @param {Array|object|string[]|null} tools OpenAI tools array (or null for no whitelist)
 * @returns {{ text: string, calls: { name: string, arguments: Record<string, unknown> }[] }}
 */
export function extractTextToolCalls(input, tools = null, options = {}) {
  const registry = buildToolRegistry(tools)
  const original = String(input ?? "")
  const fence = maskFencedBlocks(original)
  const hasFences = fence.blocks.length > 0

  if (options.useLibrary !== false && !hasFences) {
    const viaLibrary = extractWithLibrary(original, registry)
    if (viaLibrary) {
      return { text: stripLeftoverTags(viaLibrary.text).trim(), calls: viaLibrary.calls }
    }
  }

  const calls = []
  let text = fence.masked
  let changed = false

  const run = (fn) => {
    const next = fn(text)
    if (next !== text) {
      text = next
      changed = true
    }
  }

  // 1. Native DeepSeek template tokens
  run((t) => extractNativeDeepSeek(t, calls, registry))

  // 2. Invoke / DSML / Anthropic tool_use / namespaced invoke
  run((t) => extractInvokeStyle(t, calls, registry))

  // 3. Hermes / GLM / half-Hermes parameter <tool_call> forms
  run((t) => extractToolCallBlocks(t, calls, registry))

  // 4. Direct tag form
  if (calls.length === 0) run((t) => extractDirectTagFormat(t, calls, registry))

  // 5. Qwen-Agent / ChatGLM / Mistral / Llama python_tag
  run((t) => extractQwenAgent(t, calls, registry))
  run((t) => extractChatGlm(t, calls, registry))
  run((t) => extractMistral(t, calls, registry))
  run((t) => extractLlamaPythonTag(t, calls, registry))

  // 5b. Bare <parameter> groups without tool_call / invoke / DSML wrappers
  run((t) => extractBareParameterCalls(t, calls, registry))

  // 6. JSON fallback only when no explicit dialect matched. If the reply
  // contains a <tool_call> block that was rejected (e.g. non-JSON junk before
  // its close tag), don't salvage an inner JSON object out of that block.
  if (calls.length === 0 && !/<tool_call\b/i.test(text)) {
    // Fenced blocks were masked for tag extraction; accept only a pure-JSON
    // tool-call body inside a fence (markdown JSON examples / explanations
    // containing tags stay inert).
    if (hasFences) {
      for (const block of fence.blocks) {
        if (block.kind !== "fence") continue
        const body = fencedBlockBody(block.text).trim()
        if (!body.startsWith("{") && !body.startsWith("[")) continue
        const parsed = safeJsonLoads(body, undefined)
        if (parsed === undefined) continue
        const extracted = extractCallFromValue(parsed, registry, { allowInfer: true })
        if (extracted.length === 0) continue
        calls.push(...extracted)
        text = text.split(block.token).join("")
        changed = true
        break
      }
    }
    if (calls.length === 0) run((t) => extractJsonFallback(t, calls, registry))
  }

  // 7. Python call syntax fallback.
  if (calls.length === 0 && !/<tool_call\b/i.test(text)) {
    run((t) => extractPythonFallback(t, calls, registry))
  }

  // 8. ReAct fallback.
  if (calls.length === 0) run((t) => extractReact(t, calls, registry))

  // 9. Optional shell fallback (off by default).
  if (calls.length === 0 && options.allowShellFallback) {
    const lines = text.split(/\r?\n/)
    const kept = []
    let added = false
    for (const line of lines) {
      const trimmed = line.trim()
      if (/^(?:\$|#)\s+/.test(trimmed) || /^(?:python|git|pytest)\s+/.test(trimmed)) {
        const cmd = trimmed.replace(/^(?:\$|#)\s+/, "")
        const call = makeCall("bash", { command: cmd }, registry, { hintName: "bash" })
        if (call) { calls.push(call); added = true; continue }
      }
      kept.push(line)
    }
    if (added) { text = kept.join("\n"); changed = true }
  }

  // Always strip orphan close tags / leftover DSML wrapper noise (same as bridge semantics).
  // Restore fenced blocks after stripping so code examples stay byte-identical.
  const strippedMasked = stripLeftoverTags(text)
  const restored = restoreFencedBlocks(strippedMasked, fence.blocks)
  if (restored !== original) changed = true
  text = restored.trim()

  return { text, calls }
}

export const parseTextToolCalls = extractTextToolCalls

// ---------------------------------------------------------------------------
// Streaming parser (agent-tool-parser event model + magpie hold-back)
// ---------------------------------------------------------------------------

const STREAM_MARKERS = [
  "<tool_call", "<tool_calls", "<invoke", "<function_calls", "<tool_use", "<ant_tool_use",
  "<minimax:tool_call", "<|DSML|", "<｜DSML｜", "<|dsml|", "<|action_name|>", "<|action_start|>",
  "<|python_tag|>", "[TOOL_CALLS]", "[TOOL_CALL]", "✿FUNCTION✿", "✿ARGS✿", "<tool_name>", "<function_name>",
  "<parameter", "Action:",
]

function makeStreamSkipChecker(text, raw, baseOffset) {
  const source = raw ?? text
  const base = baseOffset ?? 0
  let fenceBlocks = null
  return (idx) => {
    const abs = base + idx
    if (isProtectedProsePos(source, abs)) return true
    if (!fenceBlocks) fenceBlocks = maskFencedBlocks(source).blocks
    for (const b of fenceBlocks) {
      if (abs >= b.start && abs < b.end) return true
    }
    return false
  }
}

function findStreamCallStart(text, raw = null, baseOffset = 0) {
  let best = -1
  const skip = makeStreamSkipChecker(text, raw, baseOffset)
  const lower = text.toLowerCase()
  for (const marker of STREAM_MARKERS) {
    const needle = marker.toLowerCase()
    let from = 0
    while (from < lower.length) {
      const idx = lower.indexOf(needle, from)
      if (idx < 0) break
      if (skip(idx)) { from = idx + 1; continue }
      if (marker === "Action:" && !/(?:^|\n)\s*$/.test(text.slice(0, idx))) { from = idx + 1; continue }
      if (best < 0 || idx < best) best = idx
      break
    }
  }
  // DSML / namespaced variants with flexible spacing.
  const dsmlRe = /<\s*[|｜][\s|｜]*DSML[\s|｜]*/gi
  let m
  while ((m = dsmlRe.exec(text))) {
    if (!skip(m.index) && (best < 0 || m.index < best)) best = m.index
  }
  const nsRe = /<\s*[A-Za-z_][\w-]*:(?:invoke|tool_use|function_calls)\b/gi
  while ((m = nsRe.exec(text))) {
    if (!skip(m.index) && (best < 0 || m.index < best)) best = m.index
  }
  return best
}

function streamTailHold(text) {
  let hold = 0
  const lower = text.toLowerCase()
  for (const marker of STREAM_MARKERS) {
    const needle = marker.toLowerCase()
    const max = Math.min(needle.length - 1, lower.length)
    for (let n = max; n > hold; n -= 1) {
      if (lower.endsWith(needle.slice(0, n))) { hold = n; break }
    }
  }
  // Partial DSML / namespaced invoke tags: hold from the last '<' if it can grow.
  const lastLt = text.lastIndexOf("<")
  if (lastLt >= 0) {
    const suffix = text.slice(lastLt)
    if (suffix.length <= 48 && !suffix.includes(">")) {
      const tailLen = text.length - lastLt
      if (/^<[|｜]?/.test(suffix) || /^<[A-Za-z_][\w-]*(?::[\w-]*)?$/.test(suffix)) {
        if (tailLen > hold) hold = tailLen
      }
    }
  }
  return hold
}

/**
 * Incremental parser. Emits text deltas immediately (holding back only a suffix
 * that may still grow into a call marker), then emits completed tool calls.
 * Events: { type: "text", text } | { type: "tool_call", call }.
 */
export class StreamingTextCallParser {
  constructor(tools = null, options = {}) {
    this.tools = tools
    this.options = options
    this.pending = ""
    this.held = ""
    this.raw = ""
    this.holding = false
    this.finished = false
  }

  reset() {
    this.pending = ""
    this.held = ""
    this.raw = ""
    this.holding = false
    this.finished = false
  }

  feed(chunk) {
    if (this.finished) return []
    const events = []
    const s = String(chunk ?? "")
    if (!s) return events
    this.raw += s
    if (this.holding) {
      this.held += s
      return events
    }
    this.pending += s
    const baseOffset = this.raw.length - this.pending.length
    const at = findStreamCallStart(this.pending, this.raw, baseOffset)
    if (at >= 0) {
      if (at > 0) events.push({ type: "text", text: this.pending.slice(0, at) })
      this.held = this.pending.slice(at)
      this.pending = ""
      this.holding = true
      return events
    }
    const hold = streamTailHold(this.pending)
    const emitLen = this.pending.length - hold
    if (emitLen > 0) {
      events.push({ type: "text", text: this.pending.slice(0, emitLen) })
      this.pending = this.pending.slice(emitLen)
    }
    return events
  }

  finish() {
    if (this.finished) return []
    this.finished = true
    const events = []
    if (this.holding) {
      const { text, calls } = extractTextToolCalls(this.held, this.tools, this.options)
      if (text) events.push({ type: "text", text })
      for (const call of calls) events.push({ type: "tool_call", call })
    } else {
      // A marker prefix held back at the very end is plain text after all.
      if (this.pending) events.push({ type: "text", text: this.pending })
    }
    this.reset()
    this.finished = true
    return events
  }
}

export function hasTextCallMarkers(text) {
  const s = String(text ?? "")
  if (!s) return false
  return (
    /<tool_call\b/i.test(s) ||
    /DSML/i.test(s) ||
    /<(?:invoke|tool_use|function_calls|minimax:tool_call)\b/i.test(s) ||
    /<\|python_tag\|>/i.test(s) ||
    /\[TOOL_CALLS?\]/i.test(s) ||
    /FUNCTION[✿\s]*:/i.test(s) ||
    /action_name/i.test(s) ||
    /<tool_name>/i.test(s) ||
    /Action:\s*[\w-]+\s*\n\s*Action\s+Input:/i.test(s)
  )
}
