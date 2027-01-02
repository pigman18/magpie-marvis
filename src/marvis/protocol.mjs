// Marvis 上游协议 —— 请求头与签名（0.4.1，对齐 Marvis 1.60.3800.x 客户端）
//
// 本文件的请求形状按本机官方客户端 1.60.3800.x 静态字段（pyd）与社区 2026-12-17/18 实测对齐
// （未做真实抓包；0.4.0/0.4.1 也未向真实上游发请求验证）：
//   · Marvis-Scene = agent_chat；Marvis-AgentTag = main
//   · Ual-Access-Login-Type 与 uskey 签名的 login_type 在聊天请求恒为 6
//     （QQ/微信 OAuth 账号 metadata 里的 1/2 只用于 /v3 业务接口）
//   · Ual-Access-MarvisExt 是紧凑 JSON（无空格），字段顺序固定：
//       qimei36, osVersion, guid, uskey, nonce, reqScene, taskType,
//       clientVersion, clientPlatform, clientPlatformVersion,
//       [subScene], isIoa
//     **不含** originOpenID（它只在 busInfo 里）
//   · busInfo 七段，model= 用槽位名（与 body 的 model 一致）；
//     uskey 按这份 busInfo 现签
//   · Marvis-Model-Level **默认不发送**：参考 fork（facron2004）2026-12-17 的线格式抓包核对
//     显示官方请求头里没有此头（非本仓库抓包）；参考实现注释称多发会被判风控，按风险最低处理；
//     只有显式 opts.modelLevel / MARVIS_MODEL_LEVEL 或 MARVIS_MODEL_ROUTE=1 路由拿到
//     model_level 时才带上，不再兜底 "1"
//   · Marvis-Experiment-Id 有值才带：opts.experimentId → MARVIS_EXPERIMENT_ID
//   · UA 用 Marvis agent 自己的 AsyncOpenAI/Python 2.32.0
//
// 两个上游，两套鉴权，**不要混**：
//   /v1/chat/completions  模型网关 → Ual-Access-* + Ual-Access-MarvisExt（uskey）。**不要签名**。
//   /v3/*                 业务接口 → 要 md5(query + timestamp + accessKey + nonce) 签名。
//
// 把 UAL 签名头加到模型网关上是**错**的：会从 403 风控变成 401 登录态过期（历史实测）。

import { createHash, createCipheriv, randomBytes, randomUUID } from "node:crypto"
import * as zlib from "node:zlib"
import { ACCESS_KEY, BUSINESS_ID, CLIENT, BROWSER_UA, BASE, DEFAULT_MODEL } from "../context.mjs"
import {
  getUskeyTicket,
  qimei36Of,
  clientVersion,
  clientPlatformVersion,
  osVersion,
} from "./fingerprint.mjs"

const DEFAULT_SCENE = "agent_chat"
const AGENT_TAG = "main"
/** 聊天请求恒为 6（客户端登录态）；不要被账号 loginType 或环境变量覆盖 */
const CHAT_LOGIN_TYPE = "6"
const DEFAULT_REQ_SCENE = 0
const DEFAULT_TASK_TYPE = "user"
const DEFAULT_CLIENT_PLATFORM = "Windows"
/**
 * 运行时能不能解 zstd —— Node ≥22.15 的 zlib 有 zstdDecompressSync；Node 18 没有。
 * 官方是 "gzip, deflate, br, zstd"：能解就照发；解不了就不发。
 */
const ZSTD_OK = typeof zlib.zstdDecompressSync === "function"
export const ACCEPT_ENCODING = ZSTD_OK ? "gzip, deflate, br, zstd" : "gzip, deflate, br"

// ── NAS 登录协议（官方 libmarvis_crypto 的纯 JS 复刻，2026-12-23） ──
// loginType=6（NAS）：登录签名 / 回调解密 / token 续期。
// 已与宿主 libmarvis_crypto.so 逐字节比对一致（参考 try2223/magpie-marvis-2api）。

/** marvis_login_sign 解包密钥（libmarvis_crypto.so kMarvisLoginSignWrappedAccessKey） */
export const NAS_LOGIN_SIGN_SECRET = "4ZNSCKIvV9-AI6scq53xRZxEMdw3UrxGLfmqj6zLWOM"

/** encryptCallbackUrl 的默认 AES-256-GCM 密钥（解密默认包装得到） */
export const NAS_CALLBACK_KEY = Buffer.from(
  "9d72f890bc34e82a6190f3d56782bc9134e89f2a6d4c8b7e3a901f23456789ab",
  "hex",
)

/**
 * marvis_encrypt_callback_url：AES-256-GCM 加密回调地址。
 * 输出 hex = nonce(12) || tag(16) || ciphertext。
 */
export function nasEncryptCallbackUrl(url) {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", NAS_CALLBACK_KEY, iv, { authTagLength: 16 })
  const ct = Buffer.concat([cipher.update(String(url), "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, tag, ct]).toString("hex")
}

/**
 * marvis_make_login_sign：sha256(callbackUrl=..&client_type=nas&guid=..&login_type=..&state=..&accessKey=..)
 */
export function nasLoginSign({ callbackUrl, guid, loginType, state }) {
  const raw =
    `callbackUrl=${callbackUrl}&client_type=nas&guid=${guid}` +
    `&login_type=${loginType}&state=${state}&accessKey=${NAS_LOGIN_SIGN_SECRET}`
  return createHash("sha256").update(raw).digest("hex")
}

export const NAS_LLM_SECRET = "hPpuvG8XTZ55APIFaYPJUf0E3yryl0kKP5e3AKqOnWE"

/**
 * NAS 登录态（loginType=6）的 LLM 签名。
 * 官方 libmarvis_crypto 的 marvis_make_nas_llm_sign：
 *   md5(`${timestamp},${unwrap(accessKeyId)},${nonce},${guid},${openid}`)
 * accessKeyId=marvis_nas_llm 解开后的密钥即 NAS_LLM_SECRET。
 */
export function nasLlmSignature(timestamp, accessKeyId, nonce, guid, openid) {
  return createHash("md5").update(`${timestamp},${NAS_LLM_SECRET},${nonce},${guid},${openid}`).digest("hex")
}

function hex32() {
  return randomUUID().replace(/-/g, "")
}

function envBool(name, fallback) {
  const raw = String(process.env[name] ?? "").trim().toLowerCase()
  if (!raw) return fallback
  if (["1", "true", "yes", "on"].includes(raw)) return true
  if (["0", "false", "no", "off"].includes(raw)) return false
  return fallback
}

function envInt(name, fallback) {
  const raw = String(process.env[name] ?? "").trim()
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

export function newConversationId() {
  return `conv_${hex32()}`
}

export function newResponseId() {
  return `resp_${hex32()}`
}

/**
 * 本次请求的 Marvis 上下文。
 *
 * 每次调用都生成新的 conv / resp / nonce；同一请求内 busInfo 与 Marvis-* 头共用这一份，
 * 不能中途再生成第二套，否则 uskey 与头对不上。
 *
 * @param {{ openid?: string }} acct
 * @param {{
 *   scene?: string, agentTag?: string, model?: string, conversationId?: string,
 *   responseId?: string, nonce?: string, loginType?: string,
 *   modelLevel?: string|number, experimentId?: string,
 *   clientVersion?: string, clientPlatformVersion?: string, osVersion?: string,
 *   clientPlatform?: string, taskType?: string, reqScene?: number, isIoa?: boolean, subScene?: string
 * }} [opts]
 */
export function requestIdentity(acct, opts = {}) {
  const agentTag = opts.agentTag || process.env.MARVIS_AGENT_TAG || AGENT_TAG
  const scene = opts.scene || process.env.MARVIS_SCENE || DEFAULT_SCENE
  const model = opts.model || DEFAULT_MODEL
  const conversationId = opts.conversationId || newConversationId()
  const responseId = opts.responseId || newResponseId()
  const nonce = opts.nonce || randomUUID()
  // chat 恒 6：忽略 opts.loginType / MARVIS_LOGIN_TYPE / acct.loginType
  const loginType = CHAT_LOGIN_TYPE

  const agentVer = String(opts.clientVersion || clientVersion()).trim() || clientVersion()
  const platformVer =
    String(opts.clientPlatformVersion || clientPlatformVersion()).trim() || clientPlatformVersion()
  const osVer = String(opts.osVersion || osVersion()).trim() || osVersion()
  const clientPlatform =
    String(opts.clientPlatform || process.env.MARVIS_CLIENT_PLATFORM || DEFAULT_CLIENT_PLATFORM).trim() ||
    DEFAULT_CLIENT_PLATFORM
  const taskType =
    String(opts.taskType || process.env.MARVIS_TASK_TYPE || DEFAULT_TASK_TYPE).trim() || DEFAULT_TASK_TYPE
  const reqSceneRaw = opts.reqScene !== undefined ? Number(opts.reqScene) : envInt("MARVIS_REQ_SCENE", DEFAULT_REQ_SCENE)
  const reqScene = Number.isFinite(reqSceneRaw) ? reqSceneRaw : DEFAULT_REQ_SCENE
  const isIoa = opts.isIoa !== undefined ? Boolean(opts.isIoa) : envBool("MARVIS_IS_IOA", false)
  const rawSubScene = opts.subScene !== undefined ? opts.subScene : process.env.MARVIS_SUB_SCENE
  const subScene = rawSubScene == null ? "" : String(rawSubScene).trim()

  // 默认不发送 Marvis-Model-Level：只有显式 opts.modelLevel / MARVIS_MODEL_LEVEL 给值时才非空
  const rawLevel = opts.modelLevel !== undefined ? opts.modelLevel : process.env.MARVIS_MODEL_LEVEL
  const modelLevel = rawLevel == null ? "" : String(rawLevel).trim()
  const rawExperiment =
    opts.experimentId !== undefined ? opts.experimentId : process.env.MARVIS_EXPERIMENT_ID
  const experimentId = rawExperiment == null ? "" : String(rawExperiment).trim()

  const busInfo = [
    `marvisAgentTag=${agentTag}`,
    `marvisConversationID=${conversationId}`,
    `marvisResponseID=${responseId}`,
    `marvisScene=${scene}`,
    `model=${model}`,
    `nonce=${nonce}`,
    `originOpenID=${acct?.openid ?? ""}`,
  ].join("&")

  return {
    agentTag,
    scene,
    model,
    conversationId,
    responseId,
    nonce,
    loginType,
    busInfo,
    clientVersion: agentVer,
    clientPlatformVersion: platformVer,
    osVersion: osVer,
    clientPlatform,
    taskType,
    reqScene,
    isIoa,
    subScene,
    modelLevel,
    experimentId,
    qimei36: String(opts.qimei36 ?? "").trim().toLowerCase(),
  }
}

/**
 * `Ual-Access-MarvisExt` —— 0.4.0 新协议形状（11 个固定键 + 可选 subScene）。
 *
 * 键顺序是协议的一部分，服务端按原文字符串校验；不要重排、不要加 originOpenID。
 * 可选 subScene 只放在 isIoa 前面，无值时不出现。
 */
/** NAS 登录态（loginType=6 + metadata.nas=true）判定；旧导入账号 loginType=6 但没 nas 标记仍走 OAuth 头 */
export function isNasAccount(acct) {
  return Boolean(acct && (acct.nas === true || acct.authType === "nas"))
}

export async function marvisExt(acct, identity) {
  if (isNasAccount(acct)) {
    // 官方 NAS Agent 实测值（login_type=6, clientPlatform=linux_fn）
    return JSON.stringify({
      guid: acct?.guid ?? "",
      reqScene: identity.reqScene ?? 0,
      taskType: "user",
      clientVersion: acct?.clientVersion ?? "a72ff3ef",
      clientPlatform: "linux_fn",
    })
  }
  const agentVer = String(identity.clientVersion || clientVersion()).trim() || clientVersion()
  const platformVer =
    String(identity.clientPlatformVersion || clientPlatformVersion()).trim() || clientPlatformVersion()
  // 面板里填写的 qimei36（36 位 hex）优先于自动读取客户端；无效/留空时沿用 qimei36Of()
  const forcedQimei = /^[0-9a-f]{36}$/i.test(String(identity.qimei36 || ""))
    ? String(identity.qimei36).toLowerCase()
    : ""
  const ticket = await getUskeyTicket(identity.busInfo, agentVer, {
    guid: acct?.guid ?? "",
    login_openid: acct?.openid ?? "",
    login_type: CHAT_LOGIN_TYPE,
  }, forcedQimei)
  const ext = {
    qimei36: ticket.qimei36 || forcedQimei || qimei36Of(),
    osVersion: String(identity.osVersion || osVersion()).trim() || osVersion(),
    guid: acct?.guid ?? "",
    uskey: ticket.uskey,
    nonce: identity.nonce,
    reqScene: identity.reqScene ?? DEFAULT_REQ_SCENE,
    taskType: String(identity.taskType || DEFAULT_TASK_TYPE).trim() || DEFAULT_TASK_TYPE,
    clientVersion: agentVer,
    clientPlatform: String(identity.clientPlatform || DEFAULT_CLIENT_PLATFORM).trim() || DEFAULT_CLIENT_PLATFORM,
    clientPlatformVersion: platformVer,
  }
  const subScene = identity.subScene == null ? "" : String(identity.subScene).trim()
  if (subScene) ext.subScene = subScene
  ext.isIoa = Boolean(identity.isIoa)
  return JSON.stringify(ext)
}

/**
 * 模型网关的完整请求头。
 *
 * @param {{ openid: string, accessToken: string, guid: string, loginType?: string }} acct
 * @param {Parameters<typeof requestIdentity>[1]} [opts]
 * @returns {Promise<Record<string, string>>}
 */
export async function llmHeaders(acct, opts = {}) {
  const identity = requestIdentity(acct, opts)
  const ext = await marvisExt(acct, identity)
  const isNas = isNasAccount(acct)
  const headers = {
    Accept: "application/json",
    "Accept-Encoding": ACCEPT_ENCODING,
    "Content-Type": "application/json",
    "User-Agent": CLIENT,
    "X-Stainless-Lang": "python",
    "X-Stainless-Package-Version": "2.32.0",
    "X-Stainless-OS": isNas ? "Linux" : "Windows",
    "X-Stainless-Arch": isNas ? "x64" : "other:amd64",
    "X-Stainless-Runtime": "CPython",
    "X-Stainless-Runtime-Version": isNas ? "3.11.2" : "3.11.9",
    "X-Stainless-Async": "async:asyncio",
    "X-Stainless-Retry-Count": "0",
    "X-Stainless-Raw-Response": "true",
    "X-Stainless-Read-Timeout": "600.0",
    Authorization: "Bearer placeholder",
    "Ual-Access-Openid": acct.openid,
    "Ual-Access-Access-Token": acct.accessToken,
    "Ual-Access-Login-Type": identity.loginType,
    "Ual-Access-Guid": acct.guid ?? "",
    "Ual-Access-Requestid": identity.responseId,
    "Marvis-AgentTag": identity.agentTag,
    "Marvis-Conversation-ID": identity.conversationId,
    "Marvis-Response-ID": identity.responseId,
    "Marvis-Scene": identity.scene,
    // 仅显式给值（opts / MARVIS_MODEL_LEVEL / 路由结果）时才发送；保持原键序位置：
    // 在 Marvis-Scene 之后、Marvis-Protocol-Version 之前。
    ...(identity.modelLevel ? { "Marvis-Model-Level": identity.modelLevel } : {}),
    "Marvis-Protocol-Version": "1000",
    "X-Device-GUID": acct.guid ?? "",
    "Ual-Access-MarvisExt": ext,
  }
  if (isNas) {
    const nasTs = String(Date.now())
    const nasNonce = randomUUID()
    headers["Marvis-Auth-Type"] = "nas"
    headers["Marvis-Nas-Timestamp"] = nasTs
    headers["Marvis-Nas-Nonce"] = nasNonce
    headers["Marvis-Nas-Signature"] = nasLlmSignature(nasTs, "marvis_nas_llm", nasNonce, acct.guid ?? "", acct.openid)
  }
  if (identity.experimentId) headers["Marvis-Experiment-Id"] = identity.experimentId
  return headers
}

/**
 * `/v3/*` 业务接口的签名。
 *
 * 逆向自 Marvis 主进程：`md5(query + timestamp + accessKey + nonce)`，
 * accessKey 硬编码在渲染层（`fpzkeTlcGLVP37qiOWd29MyaOqaJYxMi`）。
 *
 * @param {string} query 签名原文 —— GET 是查询串（不含 `?`），POST 是 JSON body
 * @param {string} timestamp 毫秒时间戳
 * @param {string} nonce 4 位随机数
 * @returns {string} 32 位小写 hex
 */
export function ualSignature(query, timestamp, nonce) {
  return createHash("md5").update(query + timestamp + ACCESS_KEY + nonce).digest("hex")
}

/**
 * `/v3/*` 业务接口的完整请求头。
 *
 * @param {{ openid: string, accessToken: string, guid: string, loginType?: string }} acct
 * @param {{ query: string, method?: string }} opts
 * @returns {Record<string, string>}
 */
export function businessHeaders(acct, { query, method = "GET" }) {
  const timestamp = String(Date.now())
  const nonce = String(1000 + Math.floor(Math.random() * 9000))
  return {
    Accept: "*/*",
    "Content-Type": "application/json; charset=utf-8",
    "User-Agent": BROWSER_UA,
    "Ual-Access-Businessid": BUSINESS_ID,
    "Ual-Access-Timestamp": timestamp,
    "Ual-Access-Nonce": nonce,
    "Ual-Access-Signature": ualSignature(query, timestamp, nonce),
    "Ual-Access-Guid": acct.guid ?? "",
    "Ual-Access-Access-Token": acct.accessToken,
    "Ual-Access-Login-Type": acct.loginType ?? CHAT_LOGIN_TYPE,
    "Ual-Access-Openid": acct.openid,
    // NAS 登录态（loginType=6）的 /v3/* 业务接口要带这个头（钱包/用户信息/续期）
    ...(isNasAccount(acct) ? { "Marvis-Auth-Type": "nas" } : {}),
  }
}

/** 模型网关地址 */
export const CHAT_URL = `${BASE}/v1/chat/completions`
