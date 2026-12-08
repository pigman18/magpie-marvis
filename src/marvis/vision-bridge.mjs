// 视觉桥接 —— 给纯文本模型补上「看图」能力
//
// 思路：图片不能凭空进入 0731 这种纯文本模型；先在 loader 里把每张图交给一个
// 视觉模型，生成「描述 + OCR」，再把图片 part 替换成文字，最后把纯文本请求发给主模型。
//
// 两种视觉模型：
//   · marvis/*  —— 用当前 Marvis 账号直接打上游（BASE_V1），走 llmHeaders + 现签 uskey；
//   · 其他 provider/route —— 走 magpie 本地网关 /v1/chat/completions，用调用方的
//     Authorization，或 MARVIS_GATEWAY_KEY / MAGPIE_GATEWAY_KEY。
//
// 注意：每张图都会多一次上游请求，所以默认按图片逐个串行、结果缓存、失败即停。

import { createHash } from "node:crypto"
import { BASE_V1, canonicalModelId } from "../context.mjs"
import { llmHeaders } from "./protocol.mjs"

export const VISION_OPTION_KEY = "视觉模型"
export const DEFAULT_VISION_MODEL = "marvis/HY-Vision-2.0-instruct"
const OPTION_ALIASES = [VISION_OPTION_KEY, "visionModel", "vision_model"]

/** 原生支持图片的 Marvis 槽位：这些主模型不需要桥接 */
const NATIVE_VISION_SLOTS = new Set([
  "hunyuan-turbos-vision",
  "venus-vision-llm",
  "claude-sonnet-4-6",
  "claude-opus-4-6",
  "gpt-5.4",
])

/** 已知纯文本槽位：有图但没选视觉模型时给明确错误，而不是让上游 400 */
const TEXT_ONLY_SLOTS = new Set([
  "main-auto",
  "deepseek-v4-pro-external",
  "hy3-preview-agent",
  "hy3-preview-agent-real",
  "app-auto",
  "file-auto",
  "computer-auto",
  "browser-auto",
  "deepseek-v4.1-flash-official",
  "deepseek-v4.1-flash-external",
  "hy4",
  "qwen-finetune-Dpo-1020",
  "hunyuan-2.0-instruct-20251111",
])

const MAX_IMAGES = Number(process.env.MARVIS_VISION_MAX_IMAGES ?? 4) || 4
const TIMEOUT_MS = Number(process.env.MARVIS_VISION_TIMEOUT_MS ?? 60_000) || 60_000
const CACHE_TTL_MS = 60 * 60_000
const CACHE_MAX = 100
const DEFAULT_PROMPT =
  String(process.env.MARVIS_VISION_PROMPT || "").trim() ||
  "请详细描述这张图片，并逐字转写图片中所有可见文字（OCR）。" +
    "如果是软件截图，请说明界面布局、按钮、菜单、报错信息和当前状态；" +
    "如果是图表，请说明坐标轴、趋势和关键数值。" +
    "只输出对图片内容的描述，不要寒暄，不要说“我看到了”之类的话。"

const cache = new Map()

export class VisionBridgeError extends Error {
  constructor(message) {
    super(message)
    this.name = "VisionBridgeError"
  }
}

/** 视觉模型自己被风控：主请求也应 fail-fast，不能再重试 */
export class VisionRiskError extends VisionBridgeError {
  constructor(message) {
    super(message)
    this.name = "VisionRiskError"
  }
}

/**
 * 读插件选项里的视觉模型。
 * · 没写过这个键 → 默认 marvis/HY-Vision-2.0-instruct；
 * · 显式写成空串 → 关闭桥接（面板里的「关闭 / 不启用」）。
 */
export function selectedVisionModel(options) {
  for (const key of OPTION_ALIASES) {
    if (options && Object.prototype.hasOwnProperty.call(options, key)) {
      const value = options[key]
      return typeof value === "string" ? value.trim() : ""
    }
  }
  return DEFAULT_VISION_MODEL
}

/** 全局 model id 的 Marvis 槽位；非 marvis/* 返回 null */
export function visionSlotOf(modelId) {
  const id = String(modelId ?? "").trim()
  if (!id.startsWith("marvis/")) return null
  return canonicalModelId(id.slice("marvis/".length))
}

export function isNativeVisionSlot(slot) {
  return NATIVE_VISION_SLOTS.has(String(slot ?? ""))
}

export function isTextOnlySlot(slot) {
  return TEXT_ONLY_SLOTS.has(String(slot ?? ""))
}

function isImagePart(part) {
  return Boolean(
    part &&
      typeof part === "object" &&
      (part.type === "image_url" || part.type === "input_image" || part.type === "image"),
  )
}

function imageUrlOf(part) {
  if (!part || typeof part !== "object") return ""
  if (part.type === "image_url" || part.type === "input_image") {
    if (typeof part.image_url === "string") return part.image_url
    if (part.image_url && typeof part.image_url.url === "string") return part.image_url.url
    return ""
  }
  if (part.type === "image") {
    const source = part.source
    if (source?.type === "base64" && source.data) {
      return `data:${source.media_type || "image/png"};base64,${source.data}`
    }
    if (source?.type === "url" && source.url) return String(source.url)
  }
  return ""
}

/** 收集所有图片 part；图片缺 URL 时抛错，避免静默丢图 */
export function imagePartsOf(messages) {
  const out = []
  if (!Array.isArray(messages)) return out
  for (const message of messages) {
    if (!message || typeof message !== "object" || !Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (!isImagePart(part)) continue
      const url = imageUrlOf(part)
      if (!url) throw new VisionBridgeError("图片 part 缺少可用的 URL / data URI")
      out.push({ message, part, url })
    }
  }
  return out
}

export function hasImageParts(messages) {
  return imagePartsOf(messages).length > 0
}

/** 把图片 part 按顺序替换成文字描述；保留其它 part 和顺序 */
export function replaceImageParts(messages, descriptions) {
  if (!Array.isArray(messages)) return messages
  if (imagePartsOf(messages).length !== descriptions.length) {
    throw new VisionBridgeError("图片数量与描述数量不一致")
  }
  let index = 0
  let changed = false
  const out = messages.map((message) => {
    if (!message || typeof message !== "object" || !Array.isArray(message.content)) return message
    let messageChanged = false
    const content = message.content.map((part) => {
      if (!isImagePart(part)) return part
      const n = ++index
      const description = String(descriptions[n - 1] ?? "")
      messageChanged = true
      return { type: "text", text: `[图片 ${n} 描述]\n${description}` }
    })
    if (!messageChanged) return message
    changed = true
    return { ...message, content }
  })
  return changed ? out : messages
}

/** 从 Headers / 数组 / 普通对象里取第一个命中的头 */
export function headerValue(headers, names) {
  if (!headers) return ""
  const wanted = new Set(names.map((name) => String(name).toLowerCase()))
  const pick = (key, value) => (wanted.has(String(key).toLowerCase()) ? String(value) : "")
  if (typeof headers.forEach === "function" && !Array.isArray(headers)) {
    let found = ""
    headers.forEach((value, key) => {
      if (!found) found = pick(key, value)
    })
    return found
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      const hit = pick(key, value)
      if (hit) return hit
    }
    return ""
  }
  for (const [key, value] of Object.entries(headers)) {
    const hit = pick(key, value)
    if (hit) return hit
  }
  return ""
}

/** 这张请求是不是桥接自己发出的图片描述请求（防递归） */
export function isCaptionRequest(headers, json) {
  if (json && json.__marvis_vision_caption === true) return true
  return headerValue(headers, ["x-marvis-vision-bridge"]) === "1"
}

function cacheKeyOf(imageUrl, modelId) {
  return createHash("sha256").update(String(imageUrl)).update("|").update(modelId).update("|").update(DEFAULT_PROMPT).digest("hex")
}

function cacheGet(key) {
  const hit = cache.get(key)
  if (!hit) return ""
  if (hit.expires < Date.now()) {
    cache.delete(key)
    return ""
  }
  return hit.text
}

function cacheSet(key, text) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest) cache.delete(oldest)
  }
  cache.set(key, { text, expires: Date.now() + CACHE_TTL_MS })
}

function contentOf(json) {
  const content = json?.choices?.[0]?.message?.content ?? json?.choices?.[0]?.text ?? json?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "string" ? part : String(part?.text ?? ""))).join("")
  }
  return ""
}

/** 读视觉模型的回复：同时兼容 SSE 与普通 JSON */
async function readModelText(res) {
  const type = String(res.headers.get("content-type") ?? "").toLowerCase()
  if (type.includes("application/json")) {
    return contentOf(await res.json()).trim()
  }
  const raw = await res.text()
  const trimmed = raw.trim()
  if (trimmed.startsWith("{") && !trimmed.startsWith("data:")) {
    try {
      return contentOf(JSON.parse(trimmed)).trim()
    } catch {
      /* 继续按 SSE 解析 */
    }
  }
  let text = ""
  for (const line of raw.split(/\r?\n/)) {
    const trimmedLine = line.trim()
    if (!trimmedLine.startsWith("data:")) continue
    const data = trimmedLine.slice(5).trim()
    if (!data || data === "[DONE]") continue
    try {
      const json = JSON.parse(data)
      const choice = json?.choices?.[0]
      const delta = choice?.delta?.content ?? choice?.message?.content ?? choice?.text
      if (typeof delta === "string") text += delta
      else if (Array.isArray(delta)) text += delta.map((part) => String(part?.text ?? "")).join("")
    } catch {
      /* 单个坏帧跳过 */
    }
  }
  return text.trim()
}

function gatewayHeaders(incomingAuth) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "X-Marvis-Vision-Bridge": "1",
  }
  const raw =
    String(process.env.MARVIS_GATEWAY_KEY || process.env.MAGPIE_GATEWAY_KEY || incomingAuth || "").trim()
  if (raw && !/^Bearer\s+placeholder$/i.test(raw)) {
    const secret = raw.replace(/^Bearer\s+/i, "")
    headers.Authorization = `Bearer ${secret}`
    headers["x-api-key"] = secret
  }
  return headers
}

async function describeImage(imageUrl, { modelId, account, incomingAuth, gatewayBase, signal }) {
  const key = cacheKeyOf(imageUrl, modelId)
  const cached = cacheGet(key)
  if (cached) return cached

  const slot = visionSlotOf(modelId)
  if (slot && isTextOnlySlot(slot)) {
    throw new VisionBridgeError(`「${modelId}」实际是纯文本模型，不能作为视觉模型`)
  }

  const body = {
    model: slot || modelId,
    stream: true,
    max_tokens: 1200,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: DEFAULT_PROMPT },
          { type: "image_url", image_url: { url: imageUrl } },
        ],
      },
    ],
  }

  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  const combinedSignal =
    signal && typeof AbortSignal.any === "function" ? AbortSignal.any([timeout, signal]) : timeout

  let url
  let headers
  if (slot) {
    // Marvis 自己的视觉槽位：直接用当前账号打上游，不经过本地网关
    url = `${BASE_V1}/chat/completions`
    headers = await llmHeaders(
      {
        openid: account?.openid,
        accessToken: account?.accessToken,
        guid: account?.guid,
        loginType: account?.loginType || "6",
      },
      { model: slot, loginType: account?.loginType || "6" },
    )
  } else {
    // 其他 provider / 路由：走 magpie 本地网关
    const base = String(gatewayBase || process.env.MAGPIE_GATEWAY_URL || "http://127.0.0.1:3425").replace(/\/+$/, "")
    url = `${base}/v1/chat/completions`
    headers = gatewayHeaders(incomingAuth)
  }

  let res
  try {
    res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: combinedSignal,
    })
  } catch (err) {
    throw new VisionBridgeError(`视觉模型请求发不出去：${err?.message ?? err}`)
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "")
    if (res.status === 403 || /4100404|风控拦截/.test(text)) {
      throw new VisionRiskError(`视觉模型被风控拦截（HTTP ${res.status}）：${text.slice(0, 200)}`)
    }
    if (res.status === 401) {
      throw new VisionBridgeError(
        "视觉模型鉴权失败。非 Marvis 模型需要 magpie 网关 Key：设置 MARVIS_GATEWAY_KEY，或改选 marvis/* 视觉模型。",
      )
    }
    throw new VisionBridgeError(`视觉模型返回 HTTP ${res.status}：${text.slice(0, 200)}`)
  }

  const text = await readModelText(res)
  if (!text) throw new VisionBridgeError("视觉模型返回了空描述")
  cacheSet(key, text)
  return text
}

/**
 * 把 messages 里的图片逐张转成文字。
 * @returns {Promise<{messages: any[], count: number, modelId: string}>}
 */
export async function bridgeImages({ messages, modelId, account, incomingAuth, gatewayBase, signal }) {
  const images = imagePartsOf(messages)
  if (!images.length) return { messages, count: 0, modelId }
  if (!modelId) throw new VisionBridgeError("没有选择视觉模型")
  if (images.length > MAX_IMAGES) {
    throw new VisionBridgeError(`单次最多支持 ${MAX_IMAGES} 张图片（当前 ${images.length} 张）`)
  }

  const descriptions = []
  for (const image of images) {
    descriptions.push(
      await describeImage(image.url, { modelId, account, incomingAuth, gatewayBase, signal }),
    )
  }
  return { messages: replaceImageParts(messages, descriptions), count: images.length, modelId }
}
