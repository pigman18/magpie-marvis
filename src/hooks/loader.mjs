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

import { readFileSync } from "node:fs"
import { BASE_V1, DEFAULT_MODEL, DISPLAY_BY_SLOT, IMAGE_SLOT, PROVIDER, canonicalModelId, isUnavailableModel, REGEN_QIMEI_OPTION_KEY } from "../context.mjs"
import { llmHeaders, newConversationId, newResponseId } from "../marvis/protocol.mjs"
import { parseServedMeta, hasServedMeta, formatServedMeta } from "../marvis/served.mjs"
import { modelRouteEnabled, routeModel } from "../marvis/model-route.mjs"
import { riskCooldownRemainingMs, recordRiskBlock, clearRiskCooldown, regenCount, recordRegen, clearRegen, regenMax, REGEN_MAX } from "../marvis/cooldown.mjs"
import { generateQimeiForUskey, qimei36Of, saveGeneratedQimei } from "../marvis/fingerprint.mjs"
import { recordBlockedQimei, takeRecyclableQimei, removePooledQimei } from "../marvis/qimei-pool.mjs"
import { normalizeTools } from "../marvis/tool-schema.mjs"
import { normalizeParams } from "../marvis/params.mjs"
import { prepareTextBridgeRequest, restoreTextBridgeResponse } from "../marvis/text-bridge.mjs"
import { unpackToolCallStream } from "../marvis/tool-unpack-stream.mjs"
import { requestGate } from "../marvis/request-gate.mjs"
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

/**
 * 插件版本号（来自 package.json，写进 403/4100404 等诊断信息，方便用户反馈时直接确认版本）。
 * 读不到不影响主流程，退回 "unknown"。
 */
const PLUGIN_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
    return typeof pkg.version === "string" && pkg.version.trim() !== "" ? pkg.version.trim() : "unknown"
  } catch {
    return "unknown"
  }
})()

/** 登录态过期 */
const AUTH_EXPIRED = /4100403|登录态过期|未登录/

/**
 * 上游 403「非法请求」的统一提示（本插件自己的文案，不发给上游）。
 *
 * 2027-01-02 实测：`/v1/chat/completions` 拒绝任何非空 `tools` 字段，`system` 只放行
 * 完整官方模板（当前实验分支使用 read_file Observation 模板）。插件已按此改写
 * （tools 折成文本、请求体不带 tools）；仍然 403 4100406 说明上游规则又变了或本次上下文触发了内容拦截。
 */
const CONTENT_FILTER_HINT =
  "上游拒绝了本次请求（403 / 4100406 非法请求，不是密钥或登录问题）。" +
  "插件已按当前规则改写（system 固定官方 Observation(read_file) 模板、工具定义折成文本、tools 已移除）；" +
  "仍然 403 可能是上游规则又变了，或本次上下文触发了内容拦截。" +
  "请把本错误里的诊断信息带到 https://github.com/pigman18/magpie-marvis 反馈。"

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

// ⚠ 不要用 TABLE（`DISPLAY_BY_SLOT`）当准入集合。
//   TABLE 是**对外展示目录**，不是「上游可用集合」：`app-auto` / `file-auto` /
//   `computer-auto` / `browser-auto` 这类旧真实槽位不在 TABLE 里，上游却仍然 200。
//   拿 TABLE 做 allowlist 会把它们本地 404 掉（0.2.21 的事故）。
//   准入只查 `isUnavailableModel`（明确不可用名单当前为空；历史上 `kimi-k2.5` 因 5104002 被拦，
//   放开后实测上游仍 500/5104002，已从名单移除），其余交给上游判。

/** 请求体里到底有没有指定模型（空 / null 的交回上游判） */
function hasModelId(value) {
  return value != null && String(value) !== ""
}

/**
 * 明确不可用的模型：**本地** 404，不出网、不 fallback。
 *
 * 只对 `isUnavailableModel` 命中名单的模型生效（名单当前为空）。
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
    ...(meta.nas === true ? { nas: true } : {}),
  }
}

/** magpie 原生布尔插件选项：读不到或抛错就用 fallback */
function optionBoolean(input, key, fallback = false) {
  try {
    const value = input?.magpie?.option?.(PROVIDER, key)
    return typeof value === "boolean" ? value : fallback
  } catch {
    return fallback
  }
}

export function loaderHook(input, options = {}, deps = {}) {
  /** 4100404 时生成新 qimei36（测试可注入 deps.generate） */
  const generateQimei = deps.generate || generateQimeiForUskey
  /** 并发 4100404 时同一枚旧凭证的验证 Promise（key = guid:qimei36），避免重复打同一枚 */
  const verifyInflight = new Map()
  return async (getAuth) => {
    const initial = credsOf(await getAuth())
    if (!initial.accessToken || !initial.openid) {
      return {}
    }

    return {
      baseURL: BASE_V1,
      apiKey: "placeholder",
      fetch: async (target, init) => {
        // 可选：平滑流式输出（插件卡上的开关，默认关）。环境变量 MARVIS_STREAM_SMOOTH=1 也认。
        const streamSmooth =
          optionBoolean(input, "stream_smooth", false) ||
          String(process.env.MARVIS_STREAM_SMOOTH ?? "").trim() === "1"
        const url = typeof target === "string" ? target : target instanceof URL ? target.href : target.url
        /** 最近一次上游调用的身份信息（用于 403/4100406/4100404 诊断与上报） */
        let lastIdentity = { model: "", responseId: "", conversationId: "" }
        const diagnosticInfo = () => {
          let qimeiPrefix = ""
          try {
            qimeiPrefix = String(qimei36Of() ?? "").slice(0, 8)
          } catch {
            /* 读不到 qimei 不影响诊断 */
          }
          return (
            `诊断信息：plugin=${PLUGIN_VERSION} model=${lastIdentity.model || "-"} resp=${lastIdentity.responseId || "-"} ` +
            `conv=${lastIdentity.conversationId || "-"} qimei=${qimeiPrefix || "-"}`
          )
        }
        const logUpstreamFailure = (label, status, text) => {
          try {
            console.warn(`[marvis-error] ${label} status=${status} ${diagnosticInfo()} raw=${String(text ?? "").slice(0, 300)}`)
          } catch {
            /* 日志失败不影响错误返回 */
          }
        }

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
              + cooldownNote
              + `（${diagnosticInfo()}）`,
          )
        }
        // 设备级 4100404 冷却（键优先用 guid，同一 guid 的所有账号共享）：
        // 冷却期内直接本地 403 risk_blocked，不发任何上游请求，也避免宿主轮换账号继续出网。
        // 放在 body 解析 / uskey / 路由 / 403 兜底重试之前，入口即拦。
        const cooldownMs = riskCooldownRemainingMs(creds.guid, "")
        if (cooldownMs > 0) return cooldownLocalResponse(cooldownMs)

        // 设备级请求闸门：压住同一 guid 的瞬时突发（2 并发 / 5 秒内 2 个发起点），
        // 避免短时间并发把设备打到 4100404；等待超时返回 429。
        const gateKey = creds.guid || creds.openid
        let gateAcquired = false
        try {
          await requestGate.acquire(gateKey)
          gateAcquired = true
        } catch {
          return errorResponse(
            429,
            "request_busy",
            "同一设备的请求闸门等待超时，请稍后再试或切换账号。",
            { "retry-after": "3" },
          )
        }
        try {
        if (isImageRequest) return handleImageRequest(creds, init, url)
        /**
         * 发一次上游请求。**每次都重新签 uskey** —— 它是一次性的：
         * 403 兜底重试若复用上一次的 uskey，会直接撞风控（`risk_blocked`），
         * 看起来像另一个故障，排查时会被带偏。
         */
        const callUpstream = async (payload, opts = {}) => {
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
            const conversationId = newConversationId()
            if (!responseId) responseId = newResponseId()

            headers = await llmHeaders(creds, {
              // 槽位名写进 busInfo.model；请求体里的 model 与此一致
              model: payloadModel,
              conversationId,
              responseId,
              // 旧凭证池验证时只让本次请求使用指定 qimei36，不提前覆盖当前缓存
              ...(opts.qimei36 ? { qimei36: opts.qimei36 } : {}),
              ...(routeMeta?.modelLevel ? { modelLevel: routeMeta.modelLevel } : {}),
              ...(routeMeta?.experimentId ? { experimentId: routeMeta.experimentId } : {}),
            })
            lastIdentity = { model: payloadModel, responseId, conversationId }
          } catch (err) {
            throw new HeaderUnavailable(err?.message ?? String(err))
          }
          // 保留调用方传的 stream / 业务体，只换鉴权头。
          // ⚠ 必须**按小写判重**：magpie 传进来的头是普通对象、键的大小写不固定
          //   （`user-agent` 与 `User-Agent` 同时存在时，Headers 会把两条**用逗号连起来**，
          //   于是上游收到 `magpie/0.1.4342, AsyncOpenAI/Python 2.32.0` —— 既不是官方 UA，
          //   也可能被当成伪造头触发 4100404 风控）。
          const oursLower = new Set(Object.keys(headers).map((k) => k.toLowerCase()))
          // ⚠ magpie 自己塞进来的 `x-magpie-*` 头（caller-agent / caller-name / fallback）
          //   不能带给上游：上游按「请求头是不是官方客户端那一套」判风控，多出来的头会被拒。
          const keepIncoming = (key) => {
            const lower = String(key).toLowerCase()
            return !oursLower.has(lower) && !lower.startsWith("x-magpie-")
          }
          const merged = {}
          const incoming = init?.headers
          if (incoming && typeof incoming.forEach === "function" && !Array.isArray(incoming)) {
            // Headers 实例
            incoming.forEach((value, key) => {
              if (keepIncoming(key)) merged[key] = value
            })
          } else if (Array.isArray(incoming)) {
            for (const [key, value] of incoming) {
              if (keepIncoming(key)) merged[key] = value
            }
          } else {
            for (const [key, value] of Object.entries(incoming ?? {})) {
              if (keepIncoming(key)) merged[key] = value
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
          // 上游成功（2xx）说明设备已恢复：清除该设备冷却与退避轮次，以及自动申请计数
          if (res?.ok) {
            try {
              clearRiskCooldown(creds.guid, "")
            } catch {
              /* 冷却状态写失败不影响响应 */
            }
            try {
              clearRegen(creds.guid, "")
            } catch {
              /* 计数状态写失败不影响响应 */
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

        /** 「被上游拒绝时申请新的机器凭证」开关（默认开；只有显式 false 才关） */
        const regenEnabled = () => {
          try {
            return input?.magpie?.option?.(PROVIDER, REGEN_QIMEI_OPTION_KEY) !== false
          } catch {
            return true
          }
        }

        /**
         * 4100404 后：开关开、没设 MARVIS_QIMEI36 时：
         *   1. 先从旧凭证池取一枚超过 24h 最旧的凭证，用本次请求验证（不占自动申请次数）；
         *      验证成功直接恢复为当前缓存凭证，并从池中移除；
         *   2. 验证失败（或没有旧凭证）且窗口内次数未用尽 → 生成新 qimei 并重试一次。
         * 返回：{ ok:true, res, recycled? } 重试成功；{ ok:false, reason, used, max } 没成功
         *   reason: exhausted（窗口内次数用尽）/ generate_failed / retry_failed / retry_error；
         * 返回 null 表示不重试（开关关 / 环境变量强制）。
         */
        const tryRegenAndRetry = async (payload, riskQimei = "") => {
          if (!regenEnabled()) return null
          if (String(process.env.MARVIS_QIMEI36 ?? "").trim()) return null
          let max = REGEN_MAX
          try {
            max = regenMax()
          } catch {
            /* 用默认上限 */
          }
          let used = 0
          try {
            used = regenCount(creds.guid, "")
          } catch {
            /* 状态读不到按 0 */
          }

          // ① 旧凭证复用验证：不计入 10 分钟自动申请次数，即使次数已满也先试一次
          const candidateMeta = (candidate) => {
            const meta = { guid: creds.guid }
            if (candidate.preset) meta.preset = candidate.preset
            if (candidate.mac) meta.mac = candidate.mac
            return meta
          }
          const adoptCandidate = (candidate) => {
            try {
              removePooledQimei(candidate.qimei36, creds.guid)
            } catch {
              /* 池写失败不影响使用 */
            }
            try {
              const meta = {}
              if (candidate.preset) meta.preset = candidate.preset
              if (candidate.mac) meta.mac = candidate.mac
              saveGeneratedQimei(candidate.qimei36, meta)
            } catch {
              /* 写缓存失败也先返回本次成功响应 */
            }
            try {
              console.warn(`[marvis-regen] 4100404 → 复用旧机器凭证验证成功`)
            } catch {
              /* 日志失败不影响 */
            }
          }
          /** 验证响应分类：只有 4100404/风控类失败才归罪旧凭证；401/404 透传，其他不刷新 blockedAt */
          const classifyVerify = async (res) => {
            if (res?.ok) return { kind: "ok", res }
            if (!res) return { kind: "network" }
            let text = ""
            try {
              text = await res.clone().text()
            } catch {
              /* 读不出来按状态码 */
            }
            if (RISK_BLOCK.test(text)) return { kind: "risk", text, status: res.status }
            if (AUTH_EXPIRED.test(text) || res.status === 401) return { kind: "auth", text, status: res.status }
            if (MODEL_ISSUE.test(text) || res.status === 404) return { kind: "model", text, status: res.status }
            return { kind: "other", text, status: res.status }
          }
          let candidate = null
          try {
            candidate = takeRecyclableQimei({ exclude: riskQimei || qimei36Of(), guid: creds.guid })
          } catch {
            /* 池读失败就当没有旧凭证 */
          }
          if (candidate) {
            const scope = String(creds.guid ?? "").trim().toLowerCase()
            const verifyKey = `${scope}:${candidate.qimei36}`
            const pendingVerify = verifyInflight.get(verifyKey)
            let result = null
            if (pendingVerify) {
              // 并发请求已在验证同一枚旧凭证：等它的结论，失败时不再重复打这枚旧凭证
              try {
                result = await pendingVerify
              } catch {
                result = null
              }
              if (result?.ok) {
                // 对方验证成功并已写缓存；本请求仍需自己的响应，直接用这枚旧凭证再发一次
                let own = null
                try {
                  own = await callUpstream(payload, { qimei36: candidate.qimei36 })
                } catch {
                  /* 网络异常继续申请新凭证 */
                }
                const ownClass = await classifyVerify(own)
                if (ownClass.kind === "ok") {
                  return { ok: true, res: ownClass.res, qimei: candidate.qimei36, recycled: true, used, max }
                }
                if (ownClass.kind === "risk") {
                  try {
                    recordBlockedQimei(candidate.qimei36, candidateMeta(candidate))
                  } catch {
                    /* 池写失败不拦后续 */
                  }
                } else if (ownClass.kind === "auth") {
                  return { ok: false, reason: "verify_auth_expired" }
                } else if (ownClass.kind === "model") {
                  return {
                    ok: false,
                    reason: "verify_model_unavailable",
                    verifyText: ownClass.text,
                    status: ownClass.status,
                  }
                }
              } else if (result?.reason === "verify_auth_expired") {
                return { ok: false, reason: "verify_auth_expired" }
              } else if (result?.reason === "verify_model_unavailable") {
                return {
                  ok: false,
                  reason: "verify_model_unavailable",
                  verifyText: result.verifyText,
                  status: result.status,
                }
              }
              // 对方验证失败（风控 / 网络 / 其他）→ 不再重复验证，直接走申请新凭证
            } else {
              const run = (async () => {
                let verify = null
                try {
                  verify = await callUpstream(payload, { qimei36: candidate.qimei36 })
                } catch {
                  /* 网络异常不算凭证失效 */
                }
                const cls = await classifyVerify(verify)
                if (cls.kind === "ok") {
                  adoptCandidate(candidate)
                  return { ok: true, res: cls.res }
                }
                if (cls.kind === "risk") {
                  // 只有风控类失败才刷新 blockedAt（24h 内不再优先挑它）；网络/其他错误不记
                  try {
                    recordBlockedQimei(candidate.qimei36, candidateMeta(candidate))
                  } catch {
                    /* 池写失败不拦后续 */
                  }
                  return { ok: false, reason: "verify_risk" }
                }
                if (cls.kind === "auth") return { ok: false, reason: "verify_auth_expired" }
                if (cls.kind === "model") {
                  return {
                    ok: false,
                    reason: "verify_model_unavailable",
                    verifyText: cls.text,
                    status: cls.status,
                  }
                }
                return { ok: false, reason: "verify_other" }
              })()
              verifyInflight.set(verifyKey, run)
              try {
                result = await run
              } catch {
                result = { ok: false, reason: "verify_other" }
              } finally {
                verifyInflight.delete(verifyKey)
              }
              if (result?.ok) {
                return { ok: true, res: result.res, qimei: candidate.qimei36, recycled: true, used, max }
              }
              if (result?.reason === "verify_auth_expired") {
                return { ok: false, reason: "verify_auth_expired" }
              }
              if (result?.reason === "verify_model_unavailable") {
                return {
                  ok: false,
                  reason: "verify_model_unavailable",
                  verifyText: result.verifyText,
                  status: result.status,
                }
              }
              // 风控 / 网络 / 其他失败 → 继续申请新凭证
            }
          }

          // ② 申请新凭证
          if (used >= max) return { ok: false, reason: "exhausted", used, max }
          let qimei = ""
          try {
            qimei = await generateQimei()
          } catch (err) {
            try {
              console.warn(`[marvis-regen] 生成新机器凭证失败：${err?.message ?? err}`)
            } catch {
              /* 日志失败不影响 */
            }
            return { ok: false, reason: "generate_failed", used, max }
          }
          try {
            recordRegen(creds.guid, "")
          } catch {
            /* 状态写失败不拦重试 */
          }
          // generateQimei 正常会自行写缓存；注入/异常情况下兜底确保重试用的就是新凭证
          try {
            if (qimei36Of() !== String(qimei).toLowerCase()) saveGeneratedQimei(qimei)
          } catch {
            /* 缓存写失败仍按当前上下文重试 */
          }
          let retry
          try {
            retry = await callUpstream(payload)
          } catch (err) {
            return { ok: false, reason: "retry_error", err, used, max, qimei }
          }
          if (retry?.ok) {
            try {
              removePooledQimei(qimei, creds.guid)
            } catch {
              /* 池写失败不影响 */
            }
            return { ok: true, res: retry, qimei, used, max }
          }
          let retryText = ""
          try {
            retryText = await retry.clone().text()
          } catch {
            /* 读不出来按状态码 */
          }
          if (RISK_BLOCK.test(retryText)) {
            // 新生成的凭证也被风控：同样记录进池，24h 后可再验证复用
            try {
              recordBlockedQimei(qimei, { guid: creds.guid })
            } catch {
              /* 池写失败不影响 */
            }
          }
          return { ok: false, reason: "retry_failed", retryText, status: retry?.status, qimei, used, max }
        }

        /**
         * 4100404 的统一处理：先尝试自动换新凭证重试一次；用尽/失败时按原逻辑进入真正冷却。
         * 只有「重试成功」或「窗口内次数未用尽」不记冷却；其余一律 recordRiskBlock。
         */
        const handleRisk = async (text, payload) => {
          // 每次风控都记录当前凭证与时间；之后 24h 外可被当作旧凭证验证复用
          let currentQimei = ""
          try {
            currentQimei = qimei36Of()
          } catch {
            /* 读不到当前凭证就不记录 */
          }
          if (currentQimei) {
            try {
              recordBlockedQimei(currentQimei, { guid: creds.guid })
            } catch {
              /* 池写失败不影响风控处理 */
            }
          }
          const regen = await tryRegenAndRetry(payload, currentQimei)
          if (regen?.ok) {
            try {
              clearRegen(creds.guid, "")
            } catch {
              /* 忽略 */
            }
            try {
              const how = regen.recycled ? "复用旧机器凭证验证成功" : "已申请新机器凭证并重试成功"
              console.warn(`[marvis-regen] 4100404 → ${how}`)
            } catch {
              /* 忽略 */
            }
            return await finalizeResponse(regen.res)
          }
          if (regen && regen.reason === "verify_auth_expired") {
            return errorResponse(401, "sign_in_expired", "Marvis 登录态已过期，请重新登录。", {
              "X-Magpie-Sign-In": "expired",
            })
          }
          if (regen && regen.reason === "verify_model_unavailable") {
            return errorResponse(
              404,
              "model_unavailable",
              `该模型在当前账号不可用：${String(regen.verifyText ?? "").slice(0, 300)}`,
            )
          }
          if (regen && regen.reason === "retry_failed" && RISK_BLOCK.test(regen.retryText ?? "")) {
            let nowUsed = regen.used
            let max = regen.max ?? REGEN_MAX
            try {
              nowUsed = regenCount(creds.guid, "")
              max = regenMax()
            } catch {
              /* 用返回值里的 */
            }
            if (nowUsed >= max) return riskBlockedResponse(text)
            return errorResponse(
              403,
              "risk_blocked",
              `上游风控拦截（4100404）：已自动申请新机器凭证并重试，仍被拒绝（10 分钟内第 ${nowUsed}/${max} 次）。` +
                `下次请求会继续申请新凭证；达到上限将进入冷却。原始返回：${text.slice(0, 200)}（${diagnosticInfo()}）`,
            )
          }
          // 开关关 / 环境变量强制 / 次数用尽 / 生成失败 / 重试撞上非 4100404 错误 → 原 fail-fast 逻辑
          return riskBlockedResponse(text)
        }

        /**
         * 响应 content-type 归一化（只在 text/plain 时动）：
         *   · 请求 stream:true → 上游流式响应带 text/plain（实测是 SSE）→ 归一成 text/event-stream。
         *   · 否则（非流式）→ 归一成 application/json，避免下游 isSse 判定把它当 SSE。
         */
        const normalizeStreaming = (res) => {
          const ct = res.headers.get("content-type") ?? ""
          if (res.body && /text\/plain/i.test(ct)) {
            const headers = new Headers(res.headers)
            headers.set(
              "content-type",
              requestJson?.stream === true ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8",
            )
            return new Response(res.body, { status: res.status, headers })
          }
          return res
        }

        /**
         * 成功响应统一收尾：
         *   · 桥接请求（tools 已摊平成文本）：restoreTextBridgeResponse 把正文里的
         *     <tool_call> / DSML 文本还原成标准 tool_calls（流式 / 非流式都支持）。
         *   · 其余请求只做 content-type 归一，不读流。
         */
        const finalizeResponse = async (res) => {
          const normalized = normalizeStreaming(res)
          let out = normalized
          if (bridgedThisRequest) {
            out = await restoreTextBridgeResponse(normalized, {
              wantsStream: requestJson?.stream === true,
              tools: bridgedTools,
            })
          }
          const ct = out.headers.get("content-type") ?? ""
          const isSse = /event-stream|text\/plain/i.test(ct) && out.body
          if (isSse) {
            if (!streamSmooth) return out
            return unpackToolCallStream(out, { packed: false, smooth: true })
          }
          return out
        }

        // 把当前显示名（如 auto / HY-Vision-2.0-instruct）归一成上游槽位名；
        // 0.4.0 不再支持旧数字下标或旧显示名别名。
        let body = init?.body
        /** @type {string | null} 命中「明确不可用」名单的模型 ID */
        let unavailableModel = null
        /** 归一化后的原始请求体（桥接之前）—— 响应归一化 / 流式判断 / tools schema 用它 */
        let requestJson = null
        /** 本次请求是否走了文本桥接（tools 已摊平，响应需要解析还原） */
        let bridgedThisRequest = false
        /** 桥接前的工具列表（无 name 块按 schema 推断工具名用） */
        let bridgedTools = null

        // Buffer / Uint8Array body 也要解析（issue #17 gap 4）；解析不了就原样转发
        let bodyText = null
        if (typeof body === "string") bodyText = body
        else if (Buffer.isBuffer(body) || body instanceof Uint8Array) bodyText = Buffer.from(body).toString("utf8")
        if (bodyText !== null) {
          let json = null
          try {
            json = JSON.parse(bodyText)
          } catch {
            /* 不是 JSON 就原样转发 */
          }
          if (json && typeof json === "object") {
            let changed = false
            // 参数形状归一：去掉 stream_options（上游见到即 403 4100404 风控），
            // developer→system、max_completion_tokens→max_tokens、reasoningEffort→reasoning_effort
            const paramsNormalized = normalizeParams(json)
            if (paramsNormalized !== json) {
              json = paramsNormalized
              changed = true
            }
            // 给 reasoning 留空间：max_tokens 显式给得太小时保底 4096
            if (json.max_tokens != null) {
              const inMax = Number(json.max_tokens)
              if (Number.isFinite(inMax) && inMax > 0 && inMax < 4096) {
                json = { ...json, max_tokens: 4096 }
                changed = true
              }
            }
            requestJson = json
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
              // 明确不可用名单（当前为空）：命中才本地挡掉，不出网、不 fallback。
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

              // 2027-01-02 晚上游：/v1/chat/completions 拒绝任何非空 tools 字段；system="Hello"
              // 对多个模型返回 403 4100406，当前仅官方 Observation(read_file) 模板实测可用。
              // 走文本桥接：system 固定 read_file 模板，原 system + 工具协议折进 user 消息，
              // 历史 tool_calls / tool 结果摊平成文本；响应侧在 finalizeResponse 里把
              // <tool_call> 文本还原成标准 tool_calls。
              const bridged = prepareTextBridgeRequest(json)
              if (bridged !== json) {
                // tool_choice:none（含 Anthropic 的 {type:"none"}）：协议没注入，响应也不还原 calls，
                // 否则把「本轮不许调工具」改写成「可以调」
                const toolChoice = json.tool_choice
                const toolDisabled = toolChoice === "none" || toolChoice?.type === "none"
                if (Array.isArray(json.tools) && json.tools.length > 0 && !toolDisabled) {
                  bridgedThisRequest = true
                  bridgedTools = json.tools
                }
                json = bridged
                changed = true
              }
            }
            if (changed) body = JSON.stringify(json)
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

        if (response.ok) return await finalizeResponse(response)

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
          // ⚠ 4100404 必须 fail-fast（403 非重试语义）：503 会被宿主放大成多次上游请求。
          //   开关「被上游拒绝时申请新的机器凭证」打开时，先自动换一枚新凭证重试一次；
          //   重试仍被拒且窗口内次数用尽 → 进入真正冷却（10 分钟起，翻倍封顶 2 小时）。
          logUpstreamFailure("4100404", response.status, text)
          return handleRisk(text, body)
        }
        if (MODEL_ISSUE.test(text) || response.status === 404) {
          // 模型级错误 → 404，只搁置这个模型，不打死账号（AGENTS 坑 6）
          return errorResponse(404, "model_unavailable", `该模型在当前账号不可用：${text.slice(0, 300)}`)
        }
        // ⚠ 403 +「非法请求」一律按内容过滤处理：请求体已按当前规则改写（system=官方
        //   Observation(read_file) 模板、tools 折成文本、请求体不带 tools），仍 403 时带上
        //   含插件版本的诊断信息方便上报。
        if (response.status === 403 && /非法请求|permission_error/i.test(text)) {
          logUpstreamFailure(/4100406/.test(text) ? "4100406" : "403", response.status, text)
          return errorResponse(
            403,
            "content_filtered",
            `${CONTENT_FILTER_HINT}（${diagnosticInfo()}）原始返回：${text.slice(0, 300)}`,
          )
        }
        // 其余原样透出
        return new Response(text || null, {
          status: response.status,
          headers: response.headers,
        })
        } finally {
          if (gateAcquired) requestGate.release(gateKey)
        }
      },
    }
  }
}

export { DEFAULT_MODEL, credsOf }
