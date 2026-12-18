// 可选：`/v3/marvis_model_route`（ModelRouteService）
//
// 官方客户端在 `main-auto` 每轮生成前会先问一次路由服务，拿到 `model_level` 与
// `experiment_id`；有值时才会写入聊天请求头 `Marvis-Model-Level` / `Marvis-Experiment-Id`
// （0.4.1 起默认不发送 `Marvis-Model-Level`，不再兜底 "1"；两个字段都没拿到则都不带）。
//
// ⚠ 本模块默认关闭：只有 `MARVIS_MODEL_ROUTE=1` 且模型为 `main-auto` 时 loader 才会调用。
//   请求 schema（response_id / agent_tag / model / messages）来自本地 pyd 静态线索，
//   响应结构（model_level / experiment_id，兼容 data 包装）同样未对真实上游验证。
//   验证前不要默认开启；失败/超时一律返回 null，不阻塞聊天请求。
//
// /v3/* 走 UAL 业务签名（md5(query + timestamp + accessKey + nonce)），
// 请求体 JSON 原文字符串就是签名原文。

import { randomUUID } from "node:crypto"
import { BASE } from "../context.mjs"
import { businessHeaders } from "./protocol.mjs"

export const MODEL_ROUTE_PATH = "/v3/marvis_model_route"

/** 是否启用模型路由（默认关闭） */
export function modelRouteEnabled(env = process.env) {
  return String(env.MARVIS_MODEL_ROUTE ?? "").trim() === "1"
}

function asText(v) {
  if (v === undefined || v === null) return ""
  return String(v).trim()
}

/**
 * 解析路由响应。兼容 `{ model_level, experiment_id }` 与 `{ data: { ... } }`。
 * 两个字段都拿不到时返回 null。
 *
 * @param {any} json
 * @returns {{ modelLevel: string, experimentId: string } | null}
 */
export function parseModelRouteResponse(json) {
  if (!json || typeof json !== "object") return null
  const layers = [json.data, json].filter((v) => v && typeof v === "object")
  let modelLevel = ""
  let experimentId = ""
  for (const layer of layers) {
    if (!modelLevel) modelLevel = asText(layer.model_level ?? layer.modelLevel)
    if (!experimentId) experimentId = asText(layer.experiment_id ?? layer.experimentId)
  }
  if (!modelLevel && !experimentId) return null
  return { modelLevel, experimentId }
}

/**
 * 调一次 `/v3/marvis_model_route`。
 *
 * @param {{ openid: string, accessToken: string, guid: string, loginType?: string }} acct
 * @param {{
 *   model: string, messages?: unknown[], agentTag?: string, responseId?: string,
 *   timeoutMs?: number, fetchImpl?: typeof fetch, signal?: AbortSignal
 * }} opts
 * @returns {Promise<{ modelLevel: string, experimentId: string } | null>}
 */
export async function routeModel(acct, opts = {}) {
  const doFetch = opts.fetchImpl ?? globalThis.fetch
  if (typeof doFetch !== "function") return null
  const responseId = String(opts.responseId || `resp_${randomUUID().replace(/-/g, "")}`)
  const payload = {
    response_id: responseId,
    agent_tag: String(opts.agentTag || "main"),
    model: String(opts.model ?? ""),
    messages: Array.isArray(opts.messages) ? opts.messages : [],
  }
  let body
  try {
    body = JSON.stringify(payload)
  } catch {
    return null
  }
  const headers = {
    ...businessHeaders(acct, { query: body, method: "POST" }),
    "Ual-Access-Requestid": responseId,
  }
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 3000
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  let signal = timeoutSignal
  if (opts.signal) {
    signal =
      typeof AbortSignal.any === "function"
        ? AbortSignal.any([opts.signal, timeoutSignal])
        : opts.signal
  }
  try {
    const res = await doFetch(`${BASE}${MODEL_ROUTE_PATH}`, {
      method: "POST",
      headers,
      body,
      signal,
    })
    if (!res || !res.ok) {
      try {
        await res?.body?.cancel?.()
      } catch {
        /* ignore */
      }
      return null
    }
    const text = await res.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {
      return null
    }
    return parseModelRouteResponse(json)
  } catch {
    return null
  }
}
