// ④ auth.loader —— 接管所有出站请求
//
// 这里只做四件事：
//   1. 每次请求按本次请求上下文（conv / resp / scene / model / nonce / openid）**现签一个 uskey**
//   2. 换成这个账号的 Ual-Access-* 头（模型网关不认 Bearer，只认这套）
//   3. 把「模型不可用」翻成 404、「登录失效」翻成 401 + X-Magpie-Sign-In: expired
//   4. **把 Response 原样交回去** —— 绝不在 fetch 里读流（读了就是「只有第一段就结束」）
//
// ⚠ 实测：把 UAL 签名头（md5 body+ts+accessKey+nonce）加到模型网关上是**错的** ——
//   会从 403 风控变成 401 登录态过期。那套只用于 /v3/*。

import { BASE_V1, DEFAULT_MODEL, DISPLAY_BY_SLOT, IMAGE_SLOT, PROVIDER, canonicalModelId, isUnavailableModel, DEVICE_CREDENTIAL_OPTION_KEY } from "../context.mjs"
import { llmHeaders, newResponseId } from "../marvis/protocol.mjs"
import { parseServedMeta, hasServedMeta, formatServedMeta } from "../marvis/served.mjs"
import { modelRouteEnabled, routeModel } from "../marvis/model-route.mjs"
import { riskCooldownRemainingMs, recordRiskBlock, clearRiskCooldown } from "../marvis/cooldown.mjs"
import { normalizeTools } from "../marvis/tool-schema.mjs"
import { InvalidImageError, normalizeMessages } from "../marvis/images.mjs"
import { ImageError, generateImages } from "../marvis/image.mjs"

/**
 * 上游说「模型不行」的信号 —— 只收**模型级**的，映射成 404（搁置这个模型，不打死账号）。
 *
 * ⚠ `4130001` = `无效模型id`（请求体里的 model 不是注册表里的槽位）。
 * ⚠ `5104002` 是 **RPC 500**，这个业务码本身不等于模型失效 —— 不能加进来：
 *   把 5104002 全局映射成 404 会把正常模型的上游抖动误判成「模型不可用」，
 *   能用的模型和账号都会被标成失效。
 */
const MODEL_ISSUE =
  /model.*not (found|exist|allowed|available)|no such model|不支持.*模型|模型.*(不存在|未开通|不可用)|无效模型\s*id|4130001|4100402/i

/** 风控（设备/出口/账号累计判定）—— **fail-fast，绝不重试** */
const RISK_BLOCK = /4100404|风控拦截/

/** 登录态过期 */
const AUTH_EXPIRED = /4100403|登录态过期|未登录/

/**
 * Marvis 的内容过滤拦的是「**system 首行 + 词对 + 单个空格**」（issue #22 / #26）。
 *
 * 2026-11-15 首次定位 + 2026-11-16 复测（直打上游，只换 system prompt 第一句）：
 *
 *   `You are an AI agent powered by DeepSeek Harness.`      → 403 非法请求
 *   中文写法（由 DeepSeek Harness 驱动…）                    → 403 非法请求
 *   全小写同一句                                             → 403（大小写不敏感）
 *   句末加 ! 或 ,                                            → 403（句末符号无效）
 *   同一句放第 2 行 / 行内带前缀 / user 或 assistant 角色     → 200
 *   `DeepSeek-Harness` / `DeepSeek — Harness`               → 200（词间插字符放行）
 *
 * ⇒ 判据是「首行里的词对」，不是「整句模板」。只认英文整句会漏掉中文与本地化写法 ——
 *   它们照样 403，而且因为不命中模板，连 content_filtered 诊断都不会触发，
 *   用户看到的仍是宿主那句「API 密钥无效」。
 */
/**
 * 上游内容过滤拦截时的**统一**提示（本插件自己的 403 文案，不发给上游）。
 *
 * ⚠ 措辞必须同时成立三件事：
 *   ① 性质是内容过滤，不是密钥或登录（否则用户去重登，白折腾）；
 *   ② 说明**怎么自己解决** —— 首行是用户自己的事，插件只负责把它写进去；
 *   ③ 给出「还是被拦」时的上报动作（把首行带到群里）。
 * ⚠ 不要把「改哪一句」写死成唯一修法：不同客户端首句不同（issue #38 的 ZCode 提示词不可配置，
 *   用户侧根本没有可改的地方），写死一家会在别家命中时把人带偏。
 */
const CONTENT_FILTER_HINT =
  "上游内容过滤拦截：系统提示词首句被当成了身份指纹（不是密钥或登录问题）。" +
  "首行文本由插件内置维护（不读取用户自定义文本）；" +
  "可检查卡片上的「被上游拒绝时改写首行（403 时兜底重发）」或「每个请求都改写首行」开关。" +
  "还是被拦就把 system 首行原样带到 QQ 群 451129479。"

/**
 * 4100406（上游不接受 system 角色里的非空白文本，issue #10）重试仍失败时的诊断。
 * 与上面的「首行内容过滤」分开措辞：4100406 与首行写什么无关，换首行解决不了。
 */
const SYSTEM_REJECTED_HINT =
  "上游拒绝了 system 角色里的非空白内容（4100406 非法请求，不是密钥或登录问题）。" +
  "插件已把 system / developer 折叠成 user 角色重试一次，仍未通过；" +
  "还是失败可把 system 首行原样带到 QQ 群 451129479。"

// ── 首行兜底（插件选项 firstLine）────────────────────────────────────
//
// 为什么要有它：上游拦的是「system 首行里的身份词对」，而**哪句能过一直在变**。
// 0.4.9 起首行文本完全由插件内置维护，不再读取用户自定义文本；内容取自本机官方客户端
// main-auto / agent_chat 抓包日志的 system 首行 `# 角色定位`（2026-12-28 实测 200）。
// 整行替换：只换 system 消息的第一行，第二行起原样。
//
// 两个开关由 **magpie 渲染在供应商卡片里**（`auth.options`，见 context.mjs 的 PLUGIN_OPTIONS），
// 用户在编辑器里点 Off/On 即生效，插件用 `input.magpie.option("marvis", key)` 读，
// **不用重启**（magpie 每次调用都现读）：
//
//   first_line_fallback（默认开）被拦时换内置首行重试一次 → blocked
//   first_line_always  （默认关）每个请求都换内置首行      → always
//   两个都关                                              → off（一个字节都不改）

/** 插件内置首行：取自本机官方客户端 main-auto / agent_chat 抓包日志（15 条），实测 200 */
const FALLBACK_FIRST_LINE = "# 角色定位"


/**
 * 读一次「首行改写」配置。
 *
 * 开关从 magpie 现读（`input.magpie.option(provider, key)`，用户点一下就到，不用重启）；
 * 文本从插件选项的 JSON 读（`magpie.options.firstLine.text`）。任何形状不对的值都退回默认
 * （fallback 开 + 内置兜底句），绝不因为配置写错而让请求失败。
 *
 * @param {unknown} input   magpie 给插件的 input（`input.magpie.option` 在里面）
 * @param {unknown} options 插件选项（设置页那个 JSON）
 * @returns {{ mode: "off" | "blocked" | "always", text: string }}
 */
/**
 * 面板选项里填写的设备凭证 qimei36（36 位 hex）。环境变量 MARVIS_QIMEI36 优先，
 * 它存在时这里返回空，交给 qimei36Of() 按原有顺序处理；无效/留空同样返回空（自动读取客户端）。
 * @param {unknown} options 插件选项
 * @returns {string}
 */
function deviceCredentialOption(options) {
  if (String(process.env.MARVIS_QIMEI36 ?? "").trim()) return ""
  let opts = options
  if (typeof opts === "string") {
    try {
      opts = JSON.parse(opts)
    } catch {
      opts = {}
    }
  }
  const raw =
    typeof opts?.[DEVICE_CREDENTIAL_OPTION_KEY] === "string"
      ? opts[DEVICE_CREDENTIAL_OPTION_KEY]
      : typeof opts?.qimei36 === "string"
        ? opts.qimei36
        : ""
  const v = String(raw).trim().toLowerCase()
  return /^[0-9a-f]{36}$/.test(v) ? v : ""
}

function firstLineOption(input, _options) {
  // 首行文本由插件控制：忽略旧版本用户文本选项（提示词首行替换 / text / firstLine.text），
  // 固定使用抓包日志中的内置首行。只读取两个布尔开关。
  const switched = (key, fallback) => {
    try {
      const v = input?.magpie?.option?.(PROVIDER, key)
      return typeof v === "boolean" ? v : fallback
    } catch {
      return fallback
    }
  }
  const always = switched("first_line_always", false)
  const blocked = switched("first_line_fallback", true)
  const mode = always ? "always" : blocked ? "blocked" : "off"
  return { mode, text: FALLBACK_FIRST_LINE }
}

/**
 * 把 system 消息的**第一行**整行换掉（第二行起原样）。
 *
 * 只动第一条 system 消息 —— 再往后的 system 不是身份句的常见位置，改了反而多余。
 * 没有 system 消息时原样返回（调用方据此判断有没有改动）。
 *
 * @param {unknown} messages
 * @param {string} text
 * @returns {unknown}
 */
function withFirstLine(messages, text) {
  if (!Array.isArray(messages)) return messages
  let touched = false
  const out = messages.map((message) => {
    if (touched) return message
    if (!message || typeof message !== "object") return message
    if (message.role !== "system" || typeof message.content !== "string") return message
    touched = true
    const line = firstLineOf(message.content)
    return { ...message, content: text + message.content.slice(line.length) }
  })
  return touched ? out : messages
}

/**
 * 把 system 提示词的**第一行**换成 `text` —— 三种协议一次覆盖。
 *
 *   chat（/v1/chat/completions）        `messages[]` 里第一条 `role: "system"`
 *   responses（/v1/responses）          顶层 `instructions`（字符串）
 *   anthropic（/v1/messages）           顶层 `system`：字符串，或 `[{type:"text", text}]` 数据块
 *
 * 为什么三处都要看：magpie 会把客户的协议折成 provider 的 chat 上游，但**折法不止一种**
 * （issue #62：Claude Desktop 走 /v1/messages 时 always 选项等于空操作）。
 * 抓到哪处换哪处，其余字段一个字节不动；都没命中就把原对象原样返回（调用方靠引用判「有没有改」）。
 *
 * 来历：#62 由 @zhey80 定位（同一模型只改首行长度，比对 usage.jsonl 的 up_bytes 差值 = 多加的字符数，
 * 证明首行没被替换）。
 *
 * @param {object} json  请求体
 * @param {string} text  要写进去的第一行（整行替换，行内其余内容与后续行不动）
 * @returns {object} 改过的**新对象**，或原对象（没得改）
 */
function withFirstLineInBody(json, text) {
  if (!json || typeof json !== "object") return json
  let out = json
  let changed = false

  const messages = withFirstLine(out.messages, text)
  if (messages !== out.messages) {
    out = { ...out, messages }
    changed = true
  }

  if (typeof out.instructions === "string" && out.instructions.trim()) {
    const line = firstLineOf(out.instructions)
    const next = text + out.instructions.slice(line.length)
    if (next !== out.instructions) {
      out = { ...out, instructions: next }
      changed = true
    }
  }

  if (typeof out.system === "string" && out.system.trim()) {
    const line = firstLineOf(out.system)
    const next = text + out.system.slice(line.length)
    if (next !== out.system) {
      out = { ...out, system: next }
      changed = true
    }
  } else if (Array.isArray(out.system)) {
    let done = false
    const blocks = out.system.map((block) => {
      if (done || !block || typeof block !== "object") return block
      if (block.type !== "text" || typeof block.text !== "string") return block
      done = true
      const line = firstLineOf(block.text)
      return { ...block, text: text + block.text.slice(line.length) }
    })
    if (done) {
      out = { ...out, system: blocks }
      changed = true
    }
  }

  return changed ? out : json
}

/**
 * 请求体里**当前**那行 system 首行（三处协议都看）。
 *
 * 403 兜底重试要先问一句「是不是已经是用户那句了」—— 已经是就别再白打一次。
 *
 * @param {object} json
 * @returns {string}
 */
function firstLineInBody(json) {
  if (!json || typeof json !== "object") return ""
  const messages = Array.isArray(json.messages) ? json.messages : []
  for (const message of messages) {
    if (!message || message.role !== "system") continue
    const text = typeof message.content === "string" ? message.content : ""
    if (text.trim()) return firstLineOf(text).trim()
  }
  if (typeof json.instructions === "string" && json.instructions.trim()) {
    return firstLineOf(json.instructions).trim()
  }
  if (typeof json.system === "string" && json.system.trim()) return firstLineOf(json.system).trim()
  if (Array.isArray(json.system)) {
    for (const block of json.system) {
      if (!block || typeof block !== "object" || block.type !== "text") continue
      if (typeof block.text === "string" && block.text.trim()) return firstLineOf(block.text).trim()
    }
  }
  return ""
}


/**
 * 构造一个错误 Response。
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @param {Record<string, string>} [headers]
 */
/** 请求头构造失败（uskey 现签）—— 与「连不上上游」不是一类故障，别混成同一个 503 */
class HeaderUnavailable extends Error {}

function errorResponse(status, code, message, headers = {}) {
  return new Response(JSON.stringify({ error: { type: "upstream_error", code, message } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

/**
 * 把会被上游内容过滤拦下的身份句改写成能放行的形态。
 *
 * ⚠ 只改 system 消息**第一行**里的身份短语 —— 那是上游唯一会拦的位置；
 *   user / assistant 里的同一句上游本来就放行，改了反而是多余改动。
 * ⚠ 门禁不变：只把词间那一个空格换成连字符，其余字符一个都不碰；
 *   已经写成连字符 / 破折号的形态没有空格可换，仍然原样发出（0.2.30 的用例继续守着）。
 * ⚠ 返回**新数组**才表示改过 —— 调用方据此决定要不要重新序列化 body（并去掉 content-length）。
 *
 * @param {unknown} messages
 * @returns {unknown}
 */
function firstLineOf(text) {
  const cut = text.indexOf("\n")
  return cut < 0 ? text : text.slice(0, cut)
}

/**
 * 这次请求里的 system 首行 —— 403 兜底重试拿它跟用户自己那句比：一样就不再白试一次。
 *
 * @param {unknown} bodyString
 * @returns {string}
 */
function systemFirstLineOf(bodyString) {
  if (typeof bodyString !== "string") return ""
  let json = null
  try {
    json = JSON.parse(bodyString)
  } catch {
    return ""
  }
  return firstLineInBody(json)
}

/**
 * 消息内容里有没有非空白文本（字符串或 text 块数组）。
 * 4100406 只拦「非空白」的 system —— 纯空白的 system 上游本来就放行，不必折。
 *
 * @param {unknown} content
 * @returns {boolean}
 */
function hasNonBlankContent(content) {
  if (typeof content === "string") return content.trim().length > 0
  if (!Array.isArray(content)) return false
  return content.some(
    (block) =>
      block &&
      typeof block === "object" &&
      (block.type === "text" || block.type === "input_text") &&
      typeof block.text === "string" &&
      block.text.trim().length > 0,
  )
}

/** 把一段 system 文本并进一条消息的 content 前面（原文原样留在后面） */
function prependToContent(content, text) {
  if (Array.isArray(content)) return [{ type: "text", text }, ...content]
  if (typeof content === "string") return text + "\n\n" + content
  return text
}

/**
 * 把请求体里的 system / developer 折叠成 user 角色（issue #10 方案 2）。
 *
 * 4100406 的判据是「system 角色里有没有非空白文本」，与首行写什么无关；换首行必然
 * 还是 403。把 system 的内容折成 user 后上游 200（2026-12-29 issue #10 实测），
 * 代价是失去原生 system 的优先级保护。
 *
 * 做法：
 *   · messages[] 里 role 为 system / developer 的消息**原位**改成 role: "user"（不增删、不重排，
 *     保持 tool_calls 相邻结构不变；content 一字不改）
 *   · 顶层 instructions（/v1/responses）与顶层 system（/v1/messages，字符串或 text 块）
 *     折入**首条 user**（没有 messages 时折进 input）；随后删掉这两个顶层字段
 * 没有可折的东西时返回原对象（调用方按引用判断「没改」）。
 *
 * @param {object} json
 * @returns {object}
 */
function foldSystemToUser(json) {
  if (!json || typeof json !== "object") return json
  let out = json
  let changed = false

  if (Array.isArray(out.messages)) {
    let touched = false
    const messages = out.messages.map((message) => {
      if (!message || typeof message !== "object") return message
      if (message.role !== "system" && message.role !== "developer") return message
      if (!hasNonBlankContent(message.content)) return message
      touched = true
      return { ...message, role: "user" }
    })
    if (touched) {
      out = { ...out, messages }
      changed = true
    }
  }

  // 顶层 instructions（/v1/responses）+ 顶层 system（/v1/messages）→ 折入首条 user
  let topText = ""
  if (typeof out.instructions === "string" && out.instructions.trim()) topText += out.instructions
  if (typeof out.system === "string" && out.system.trim()) {
    topText += (topText ? "\n\n" : "") + out.system
  } else if (Array.isArray(out.system)) {
    const sysBlocks = out.system
      .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string" && b.text.trim())
      .map((b) => b.text)
    if (sysBlocks.length) topText += (topText ? "\n\n" : "") + sysBlocks.join("\n\n")
  }

  if (topText) {
    if (Array.isArray(out.messages)) {
      const idx = out.messages.findIndex((m) => m && typeof m === "object" && m.role === "user")
      if (idx >= 0) {
        const messages = [...out.messages]
        messages[idx] = { ...messages[idx], content: prependToContent(messages[idx].content, topText) }
        out = { ...out, messages }
      } else {
        out = { ...out, messages: [{ role: "user", content: topText }, ...out.messages] }
      }
    } else if (typeof out.input === "string") {
      out = { ...out, input: topText + "\n\n" + out.input }
    } else if (Array.isArray(out.input)) {
      const idx = out.input.findIndex((m) => m && typeof m === "object" && m.role === "user")
      if (idx >= 0) {
        const input = [...out.input]
        input[idx] = { ...input[idx], content: prependToContent(input[idx].content, topText) }
        out = { ...out, input }
      } else {
        out = { ...out, input: [{ role: "user", content: topText }, ...out.input] }
      }
    } else {
      // 既没有 messages 也没有 input：没地方可折，保持原样
      return changed ? out : json
    }
    const { instructions: _dropInstructions, system: _dropSystem, ...rest } = out
    out = rest
    changed = true
  }

  return changed ? out : json
}

// ⚠ 不要用 TABLE（`DISPLAY_BY_SLOT`）当准入集合。
//   TABLE 是**对外展示目录**，不是「上游可用集合」：`app-auto` / `file-auto` /
//   `computer-auto` / `browser-auto` 这类旧真实槽位不在 TABLE 里，上游却仍然 200。
//   拿 TABLE 做 allowlist 会把它们本地 404 掉（0.2.21 的事故）。
//   准入只查 `isUnavailableModel`（明确不可用名单，当前只有 `kimi-k2.5`），其余交给上游判。

/** 请求体里到底有没有指定模型（空 / null 的交回上游判） */
function hasModelId(value) {
  return value != null && String(value) !== ""
}

/**
 * 明确不可用的模型：**本地** 404，不出网、不 fallback。
 *
 * 只对 `isUnavailableModel` 命中名单的模型生效（当前只有 `kimi-k2.5`）。
 * TABLE 外的旧真实槽位不归这里管 —— 它们照常出网，可用性由上游响应决定。
 *
 * 为什么是 404 而不是 401/500（AGENTS 坑 6）：
 *   · 401 会被宿主当登录问题，failover 到**每一个账号**；
 *   · 500 会被当可重试的上游故障，同一个请求连打 8 次（kimi-k2.5 的 5104002 现场）；
 *   · 404 只搁置这个模型，文案把用户引导回模型列表里**真实模型名**的条目。
 */
function modelUnavailableResponse(id) {
  const example = DISPLAY_BY_SLOT[DEFAULT_MODEL] ?? DEFAULT_MODEL
  return errorResponse(
    404,
    "model_unavailable",
    `模型「${String(id).slice(0, 120)}」已被标记为持续不可用（上游稳定失败），` +
      `这次请求没有发往上游。请在模型列表里重新选择一个真实模型名条目（例如 ${example}）。`,
  )
}

/**
 * 处理 magpie 的图像生成请求（/v1/images/generations）。
 *
 * magpie 的 draw 把请求打到插件 baseURL + /images/generations，经插件的 fetch；
 * 这里转去 Marvis 的 A2A vedas.image（见 src/marvis/image.mjs）。
 * 响应是标准 OpenAI images 形状：{ created, data: [{ b64_json }] }。
 *
 * @param {{ openid: string, accessToken: string, guid?: string, loginType?: string }} creds
 * @param {RequestInit | undefined} init
 * @param {string} url
 */
async function handleImageRequest(creds, init, url) {
  if (/\/images\/edits\b/.test(url)) {
    return errorResponse(400, "unsupported_operation", "文生图暂不支持编辑（images/edits），请用 images/generations。")
  }
  const body = init?.body
  let json = null
  if (typeof body === "string") {
    try {
      json = JSON.parse(body)
    } catch {
      /* 下面统一报错 */
    }
  }
  if (!json || typeof json !== "object") {
    return errorResponse(400, "invalid_request", "图像生成请求体不是 JSON")
  }
  try {
    const images = await generateImages(creds, { prompt: json.prompt, size: json.size, n: json.n, signal: init?.signal })
    return new Response(
      JSON.stringify({ created: Math.floor(Date.now() / 1000), data: images.map((image) => ({ b64_json: image.base64 })) }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  } catch (err) {
    if (err instanceof ImageError) {
      // 登录失效要带 X-Magpie-Sign-In: expired —— 宿主据此只把这个账号标为失效，
      // 不把它当「整个 provider 挂了」去冷却其它还有额度的账号
      return errorResponse(err.status, err.code, err.message, err.signIn ? { "X-Magpie-Sign-In": err.signIn } : {})
    }
    if (err?.name === "AbortError") throw err
    return errorResponse(502, "image_failed", `文生图失败：${err?.message ?? err}`)
  }
}

/** 从账号凭据里取模型网关要的四件套 */
function credsOf(auth) {
  const meta = auth?.metadata ?? {}
  return {
    openid: String(meta.openid ?? auth?.uid ?? ""),
    accessToken: String(auth?.access ?? auth?.key ?? ""),
    guid: String(meta.guid ?? ""),
    loginType: String(meta.loginType ?? "1"),
  }
}

export function loaderHook(input, options = {}) {
  return async (getAuth) => {
    const initial = credsOf(await getAuth())
    if (!initial.accessToken || !initial.openid) {
      return {}
    }

    return {
      baseURL: BASE_V1,
      apiKey: "placeholder",
      fetch: async (target, init) => {
        // ⚠ 每次请求都现读开关：magpie 的 option() 本来就是现查的，改了立刻生效
        const firstLine = firstLineOption(input, options)
        const url = typeof target === "string" ? target : target instanceof URL ? target.href : target.url

        // 文生图：magpie 的 draw 把 /images/generations 打到插件 baseURL 上，经本 fetch。
        // 这条不走模型网关：转去 A2A vedas.image（src/marvis/image.mjs），返回 OpenAI images 形状。
        const isImageRequest = /\/images\/(?:generations|edits)\b/.test(url)

        // 非补全请求（/models 之类）原样放行 —— 上游没有这个端点，交给上层兜底。
        // 三种补全协议都要进来：/chat/completions、/messages（Anthropic）、/responses，
        // 否则那两种协议下「每个请求都改写首行」等于空操作（issue #62）。
        if (!isImageRequest && !/\/(?:chat\/completions|messages|responses)\b(?!\/)/.test(url)) {
          return fetch(target, init)
        }

        // ⚠ 每个请求都重新取账号（single 的 loader 语义）：token 可能在两次请求之间续期，
        //   闭包里缓存 creds 会把旧 token 一直用在后续请求上。
        let creds
        try {
          creds = credsOf(await getAuth())
        } catch {
          creds = { openid: "", accessToken: "", guid: "", loginType: "" }
        }
        if (!creds.openid || !creds.accessToken || !creds.guid) {
          return errorResponse(401, "sign_in_expired", "没有可用的 Marvis 登录态，请重新登录一次。", {
            "X-Magpie-Sign-In": "expired",
          })
        }
        /** 冷却期内本地 403（不出网）；入口与 403 兜底重试共用 */
        const cooldownLocalResponse = (ms) => {
          const waitMin = Math.max(1, Math.ceil(ms / 60_000))
          try {
            console.warn(`[marvis-cooldown] 设备处于 4100404 冷却中，剩余约 ${waitMin} 分钟，本次请求未发往上游`)
          } catch {
            /* 日志失败不影响拦截 */
          }
          return errorResponse(
            403,
            "risk_blocked",
            `设备处于 4100404 风控冷却中，还剩约 ${waitMin} 分钟；冷却期内所有账号都不会请求上游；` +
              "请等待冷却结束或先在本机官方客户端确认恢复。",
          )
        }
        /** 上游返回 4100404：记一次设备级冷却并统一返回 403 risk_blocked（主流程与兜底重试共用） */
        const riskBlockedResponse = (text) => {
          let cooldownNote = ""
          try {
            const info = recordRiskBlock(creds.guid, "")
            if (info.disabled) {
              cooldownNote = "" // 测试用禁用开关
            } else if (info.persisted === false) {
              cooldownNote = "（冷却状态未能写入临时目录，下一次请求不会自动拦截）"
            } else if (info.remainingMs > 0) {
              const waitMin = Math.max(1, Math.ceil(info.remainingMs / 60_000))
              cooldownNote = `设备已进入冷却（约 ${waitMin} 分钟），期间不会重试。`
            }
          } catch {
            /* 冷却状态写失败不影响返回 403 */
          }
          return errorResponse(
            403,
            "risk_blocked",
            "上游风控拦截（4100404）：这是 Marvis 按设备指纹 / 出口 / 账号累计判定的风控，"
              + "不是登录失效，也不是密钥错。插件已按当前协议形状（agent_chat / 本地或原生 uskey）出票；本次是 fail-fast，"
              + "不会自动重试——官方客户端遇到 4100404 也是直接终止，重试只会拖长冷却。"
              + "请先停用并等待冷却（数分钟到数小时，严重时 1–3 天），先在官方客户端确认恢复，"
              + "再只发一次 main-auto。换账号没用，换 IP、换 UA 也无效。"
              + `原始返回：${text.slice(0, 300)}`
              + cooldownNote,
          )
        }
        // 设备级 4100404 冷却（键优先用 guid，同一 guid 的所有账号共享）：
        // 冷却期内直接本地 403 risk_blocked，不发任何上游请求，也避免宿主轮换账号继续出网。
        // 放在 body 解析 / uskey / 路由 / 403 兜底重试之前，入口即拦。
        const cooldownMs = riskCooldownRemainingMs(creds.guid, "")
        if (cooldownMs > 0) return cooldownLocalResponse(cooldownMs)

        if (isImageRequest) return handleImageRequest(creds, init, url)
        /**
         * 发一次上游请求。**每次都重新签 uskey** —— 它是一次性的：
         * 403 兜底重试若复用上一次的 uskey，会直接撞风控（`risk_blocked`），
         * 看起来像另一个故障，排查时会被带偏。
         */
        const callUpstream = async (payload) => {
          let headers
          try {
            // uskey 必须与本次请求上下文（conv/resp/scene/model/nonce/openid）绑定。
            // 每次真正发请求都重新生成一套 identity；403 兜底重试也会走这里，所以不会复用旧票。
            let payloadModel = DEFAULT_MODEL
            let payloadMessages = []
            try {
              const payloadText =
                typeof payload === "string"
                  ? payload
                  : Buffer.isBuffer(payload)
                    ? payload.toString("utf8")
                    : String(payload ?? "")
              const parsed = JSON.parse(payloadText)
              payloadModel = canonicalModelId(parsed?.model) || DEFAULT_MODEL
              payloadMessages = Array.isArray(parsed?.messages) ? parsed.messages : []
            } catch {
              /* 不是 JSON 就用默认槽位，交给上游判 */
            }

            // 可选模型路由（默认关闭）：仅 MARVIS_MODEL_ROUTE=1 且 main-auto 时先问
            // /v3/marvis_model_route，把 model_level / experiment_id 透传到聊天请求头。
            // 失败/超时返回 null，不阻塞；未对真实上游验证。
            let responseId = ""
            let routeMeta = null
            if (modelRouteEnabled() && payloadModel === "main-auto") {
              responseId = newResponseId()
              routeMeta = await routeModel(creds, {
                model: payloadModel,
                messages: payloadMessages,
                agentTag: process.env.MARVIS_AGENT_TAG || "main",
                responseId,
              })
            }

            headers = await llmHeaders(creds, {
              // 槽位名写进 busInfo.model；请求体里的 model 与此一致
              model: payloadModel,
              ...(responseId ? { responseId } : {}),
              ...(routeMeta?.modelLevel ? { modelLevel: routeMeta.modelLevel } : {}),
              ...(routeMeta?.experimentId ? { experimentId: routeMeta.experimentId } : {}),
              qimei36: deviceCredentialOption(options),
            })
          } catch (err) {
            throw new HeaderUnavailable(err?.message ?? String(err))
          }
          // 保留调用方传的 stream / 业务体，只换鉴权头。
          // ⚠ 必须**按小写判重**：magpie 传进来的头是普通对象、键的大小写不固定
          //   （`user-agent` 与 `User-Agent` 同时存在时，Headers 会把两条**用逗号连起来**，
          //   于是上游收到 `magpie/0.1.4342, AsyncOpenAI/Python 2.32.0` —— 既不是官方 UA，
          //   也可能被当成伪造头触发 4100404 风控）。
          const oursLower = new Set(Object.keys(headers).map((k) => k.toLowerCase()))
          const merged = {}
          const incoming = init?.headers
          if (incoming && typeof incoming.forEach === "function" && !Array.isArray(incoming)) {
            // Headers 实例
            incoming.forEach((value, key) => {
              if (!oursLower.has(String(key).toLowerCase())) merged[key] = value
            })
          } else if (Array.isArray(incoming)) {
            for (const [key, value] of incoming) {
              if (!oursLower.has(String(key).toLowerCase())) merged[key] = value
            }
          } else {
            for (const [key, value] of Object.entries(incoming ?? {})) {
              if (!oursLower.has(String(key).toLowerCase())) merged[key] = value
            }
          }
          Object.assign(merged, headers)
          if (payload !== init?.body) {
            // body 变了，长度 / 压缩头必须去掉，让 fetch 重新算
            delete merged["content-length"]
            delete merged["Content-Length"]
            delete merged["content-encoding"]
            delete merged["Content-Encoding"]
          }
          const res = await fetch(url, { ...init, body: payload, headers: merged })
          // 上游成功（2xx）说明设备已恢复：清除该设备冷却与退避轮次
          if (res?.ok) {
            try {
              clearRiskCooldown(creds.guid, "")
            } catch {
              /* 冷却状态写失败不影响响应 */
            }
          }
          // 只读模型元信息响应头（不读业务流、不打印凭据头）；MARVIS_LOG_SERVED=0 可关闭日志
          try {
            const meta = parseServedMeta(res?.headers)
            if (hasServedMeta(meta) && process.env.MARVIS_LOG_SERVED !== "0") {
              console.warn(`[marvis-served] ${formatServedMeta(meta)}`)
            }
          } catch {
            /* 观测失败不影响响应 */
          }
          return res
        }

        /** 上游给流式响应时带的是 text/plain，但 body 是标准 SSE —— 归一化 content-type */
        const normalizeStreaming = (res) => {
          const ct = res.headers.get("content-type") ?? ""
          if (res.body && !/event-stream/i.test(ct)) {
            const headers = new Headers(res.headers)
            headers.set("content-type", "text/event-stream; charset=utf-8")
            return new Response(res.body, { status: res.status, headers })
          }
          return res
        }

        /**
         * 用改写后的请求体重试一次。
         * 成功返回规范化后的响应；失败返回 null（落回统一诊断，不把第二次的错误文本当结果）。
         * 例外：重试撞上 4100404 / 401 时按主流程同样分流——4100404 必须记冷却并返回
         * 403 risk_blocked，不能吞掉它再报成 content_filtered（否则冷却是漏的、宿主会继续换账号打）。
         */
        const retryWithJson = async (next) => {
          // 并发请求可能刚刚触发 4100404 冷却：重试前重新检查，命中就本地拦下
          const retryCooldownMs = riskCooldownRemainingMs(creds.guid, "")
          if (retryCooldownMs > 0) return cooldownLocalResponse(retryCooldownMs)
          try {
            const retry = await callUpstream(JSON.stringify(next))
            if (retry.ok) return normalizeStreaming(retry)
            let retryText = ""
            try {
              retryText = await retry.clone().text()
            } catch {
              /* 读不出来就按状态码判 */
            }
            if (RISK_BLOCK.test(retryText)) return riskBlockedResponse(retryText)
            if (AUTH_EXPIRED.test(retryText) || retry.status === 401) {
              return errorResponse(401, "sign_in_expired", "Marvis 登录态已过期，请重新登录。", {
                "X-Magpie-Sign-In": "expired",
              })
            }
            return null
          } catch {
            return null
          }
        }

        /** 403 兜底：把 system 首行换成兜底句，**重试一次**（非 4100406 的「首行内容过滤」路径） */
        const retryWithFallbackFirstLine = async (json) => {
          const next = withFirstLineInBody(json, firstLine.text)
          if (next === json) return null // 三处都找不到 system 文本，无从下手
          return retryWithJson(next)
        }

        /** 4100406 兜底：把 system / developer 折叠成 user 角色，**重试一次**（issue #10 方案 2） */
        const retryWithFoldedSystem = async (json) => {
          const next = foldSystemToUser(json)
          if (next === json) return null // 没有可折的 system，无从下手
          return retryWithJson(next)
        }

        // 把当前显示名（如 auto / HY-Vision-2.0-instruct）归一成上游槽位名；
        // 0.4.0 不再支持旧数字下标或旧显示名别名。
        let body = init?.body
        /** 改写前的原始请求体 —— 403 诊断要靠它判断上游拦的是哪句身份声明（body 可能已被改写） */
        const originalBody = typeof body === "string" ? body : ""
        /** @type {string | null} 命中「明确不可用」名单的模型 ID */
        let unavailableModel = null
        /** 请求体里的 system 首行 —— 403 兜底重试拿它比「是不是已经是用户那句」 */
        let systemFirstLine = ""
        /** 解析后的请求体 —— 403 兜底重试要用它重建 body */
        let requestJson = null
        if (typeof body === "string") {
          // 只做标记，不改 body —— 命中与否只影响错误文案
          systemFirstLine = systemFirstLineOf(originalBody)
          let json = null
          try {
            json = JSON.parse(body)
          } catch {
            /* 不是 JSON 就原样转发 */
          }
          if (json && typeof json === "object") {
            requestJson = json
            let changed = false
            const canonical = canonicalModelId(json.model)
            if (canonical === IMAGE_SLOT) {
              // 图像生成模型不能当对话模型用：本地 404（模型级错误，不打死账号）。
              return errorResponse(404, "model_unavailable", `${IMAGE_SLOT} 是图像生成模型：请在 magpie 的「图像生成」里选它，不要用于对话。`)
            }
            if (canonical !== json.model) {
              json.model = canonical
              changed = true
            }
            if (hasModelId(json.model) && isUnavailableModel(json.model)) {
              // 明确不可用名单（当前只有 kimi-k2.5）：本地挡掉，不出网、不 fallback。
              unavailableModel = String(json.model)
            }
            if (unavailableModel === null) {
              // Marvis 要求每个工具 parameters 显式 type:"object"；
              // DSH 的部分工具省略了它，缺一个就 400 invalid parameter。
              const tools = normalizeTools(json.tools)
              if (tools !== json.tools) {
                json.tools = tools
                changed = true
              }
              try {
                // 图片 URL / 裸 base64 / Anthropic image 显式归一为 data URI；
                // 转换不了就本地 400，不再静默丢图或把无效输入交给上游。
                const messages = await normalizeMessages(json.messages)
                if (messages !== json.messages) {
                  json.messages = messages
                  changed = true
                }
              } catch (err) {
                if (err instanceof InvalidImageError) {
                  return errorResponse(400, "invalid_image", `图片输入无效：${err.message}`)
                }
                throw err
              }

              // 视觉桥接已移除：图片只做格式归一（URL/base64/Anthropic → data URI），
              // 由上游模型自行决定是否支持；不支持图片的槽位（如 volcengine）不会本地改写。
              // mode=always：用户明确要求「每个请求都换成我填的那句」
              if (firstLine.mode === "always") {
                const forced = withFirstLineInBody(json, firstLine.text)
                if (forced !== json) {
                  json = forced
                  changed = true
                }
              }
            }
            if (changed) {
              body = JSON.stringify(json)
              // requestJson 必须指向真正发出去的那份 body：always 会把 json 换成新对象
              // （withFirstLineInBody 返回新对象），不跟上的话 4100406 折叠重试拿的是未改首行的旧对象。
              requestJson = json
            }
          }
        }

        // 明确不可用模型：本地 404，一次 fetch 都不发
        if (unavailableModel !== null) {
          return modelUnavailableResponse(unavailableModel)
        }

        let response
        try {
          response = await callUpstream(body)
        } catch (err) {
          if (err instanceof HeaderUnavailable) {
            return errorResponse(503, "header_unavailable", `请求头构造失败：${err.message}`)
          }
          return errorResponse(503, "upstream_unreachable", `连不上 Marvis 网关：${err?.message ?? err}`)
        }

        if (response.ok) return normalizeStreaming(response)

        // —— 错误分流：只读 **错误** 的 body（成功响应绝不读，见文件头 ⚠）——
        let text = ""
        try {
          text = await response.clone().text()
        } catch {
          /* 读不出来就按状态码判 */
        }

        if (AUTH_EXPIRED.test(text) || response.status === 401) {
          return errorResponse(401, "sign_in_expired", "Marvis 登录态已过期，请重新登录。", {
            "X-Magpie-Sign-In": "expired",
          })
        }
        if (RISK_BLOCK.test(text)) {
          // ⚠ 4100404 必须 fail-fast：503 在 magpie 是「可重试」语义，宿主会把一次用户请求
          //   放大成多次上游请求（社区实测最多 7 次），反而拖长设备冷却。
          //   官方 MarvisAgent 对 4100404 也是直接终止并提示，不重试。
          //   403 在 magpie 是非重试语义；仍然只影响本次请求，不会标记登录失效。
          // 0.4.1：记一次设备级冷却（首次 10 分钟，后续翻倍，封顶 2 小时），冷却期内
          //   所有账号在 fetch 入口直接本地 403，不再打上游。
          return riskBlockedResponse(text)
        }
        if (MODEL_ISSUE.test(text) || response.status === 404) {
          // 模型级错误 → 404，只搁置这个模型，不打死账号（AGENTS 坑 6）
          return errorResponse(404, "model_unavailable", `该模型在当前账号不可用：${text.slice(0, 300)}`)
        }
        // ⚠ 403 +「非法请求」一律按内容过滤处理，**不再看是否命中已知指纹**。
        //   理由：上游的指纹在持续扩大（英文 → 中文 → 还没见过的写法），按指纹判定永远漏；
        //   而 403 + 这个组合目前只出现在内容过滤上（模型无权限是 400「无效模型id」）。
        //   宁可多给一句「进群」，也不要把人甩回宿主那句「API 密钥无效」。
        if (response.status === 403 && /非法请求|permission_error/i.test(text)) {
          // 4100406：上游不接受 system 角色里的非空白文本（issue #10，2026-12-29）。
          // 与首行写什么无关——换首行改不掉「system 非空白」，所以这里走折叠 system → user 重试。
          if (/4100406/.test(text)) {
            if (requestJson) {
              const retried = await retryWithFoldedSystem(requestJson)
              if (retried) return retried
            }
            return errorResponse(403, "content_filtered", SYSTEM_REJECTED_HINT)
          }
          // 其余 403 兜底：把 system 首行换成插件内置首行（`# 角色定位`，取自官方客户端抓包日志）
          // 重试一次。已经是那句就不白试（省一次请求，也不掩盖真问题）。
          if (firstLine.mode === "blocked" && requestJson && systemFirstLine !== firstLine.text) {
            const retried = await retryWithFallbackFirstLine(requestJson)
            if (retried) return retried
          }
          return errorResponse(403, "content_filtered", CONTENT_FILTER_HINT)
        }
        // 其余原样透出
        return new Response(text || null, {
          status: response.status,
          headers: response.headers,
        })
      },
    }
  }
}

export { DEFAULT_MODEL, credsOf }
