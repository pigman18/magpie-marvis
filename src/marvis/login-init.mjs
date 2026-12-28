// 登录后的官方客户端初始化请求
//
// 实测依据（2026-12-29，本机官方客户端 1.60.3800.108）：
//   · MarvisHost.log 在登录态推送后依次请求 `marvis_get_common_switch`、
//     定位接口、本地 Agent `user.login`（WS）、`marvis_list_custom_llm_config`；
//   · 12-27 抓包中登录态 `/v3` 请求还包括 `marvis_get_config`（group_id=marvis_client_config）
//     和 `marvis_get_record_whitelist`，均带 Ual-Access-Guid / Openid / Login-Type /
//     Access-Token 与 UAL 签名头。
//   · 12-29 登录日志（01:43:54）显示 EasyControl SDK 在登录态写入后立即调用
//     `/v3/get_account_device_info`（businessid=`borderless_space`，body 带
//     access_token/guid/login_type/open_id/platform），返回 `ret=0` 后日志出现
//     `device_id registration confirmed`；这是官方流程里明确把账号 + guid 注册为设备的
//     环节，插件之前漏发，现已补入。
//
// 插件 OAuth 登录只换 token + 取昵称，随后直接聊天；这里补发上述可移植的登录态 `/v3`
// 初始化请求，尝试对齐官方登录后的设备/会话初始化行为。
//
// 不包含：
//   · `marvis_client_update`（Electron 更新检查，每 5 分钟一次，body 需要完整组件/环境清单）
//   · `llm_device_match`（本地模型硬件匹配，需要采集 CPU/GPU/内存）
//   · EasyControl 的 `signaling_forward_for_pc` 在线状态上报（远程控制 signaling，依赖 device_id 与独立会话）
//   · 定位接口 `marvis_get_user_ip_detail` / `marvis_commerce_geocode_location`（仅 UI 位置刷新）
//   · 本地 Agent `user.login`（插件没有 MarvisAgent WS 连接）
//
// ⚠ 本模块只发低风险业务接口；**失败绝不阻塞登录**。结果摘要写到
//   `~/.cache/magpie/marvis-login-init.json`（不含 token/openid/guid），供实际验证时排查。
//   可用 `MARVIS_LOGIN_INIT=off` 关闭，`MARVIS_LOGIN_INIT_DIAGNOSTIC=off` 关闭落盘。

import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { BASE, BUSINESS_ID } from "../context.mjs"
import { ualSignature } from "./protocol.mjs"
import { clientPlatformVersion } from "./fingerprint.mjs"

/** 默认诊断文件；保留在用户缓存目录，不写敏感字段 */
export const DIAGNOSTIC_PATH = join(homedir(), ".cache", "magpie", "marvis-login-init.json")

/** 每个请求的超时时间；网络错误后直接停止后续步骤，避免登录回调被拖住 */
export const DEFAULT_TIMEOUT_MS = 5_000

/**
 * `/v3` 网关接口的官方请求头形状（2026-12-27 抓包）：
 *   `marvis_get_config` / `marvis_get_common_switch` / `marvis_list_custom_llm_config`
 *   由客户端 Rust gateway 直接发出：`login-type=6`、`marvis-gateway-version: 0.5.6`、
 *   `content-type: application/json`，不带浏览器 UA。
 *
 * 2026-12-29 实测：沿用通用 `businessHeaders()`（账号 loginType=1 + 浏览器 UA）时，
 * 这三个里 switch 与 custom_llm 返回 HTTP 403；先按官方网关头补齐，并记录失败响应体用于排查。
 */
const GATEWAY_VERSION = "0.5.6"
const GATEWAY_LOGIN_TYPE = "6"

/**
 * @param {{ openid: string, accessToken: string, guid: string }} acct
 * @param {string} body
 */
function gatewayHeaders(acct, body) {
  const timestamp = String(Date.now())
  const nonce = String(1000 + Math.floor(Math.random() * 9000))
  return {
    Accept: "*/*",
    "Content-Type": "application/json",
    "Marvis-Gateway-Version": GATEWAY_VERSION,
    "Ual-Access-Businessid": BUSINESS_ID,
    "Ual-Access-Timestamp": timestamp,
    "Ual-Access-Nonce": nonce,
    "Ual-Access-Signature": ualSignature(body, timestamp, nonce),
    "Ual-Access-Guid": acct.guid ?? "",
    "Ual-Access-Access-Token": acct.accessToken ?? "",
    "Ual-Access-Login-Type": GATEWAY_LOGIN_TYPE,
    "Ual-Access-Openid": acct.openid ?? "",
  }
}

/**
 * `marvis_get_record_whitelist` 的官方请求头形状（2026-12-27 抓包）：
 * 由渲染层 Chromium fetch 发出，带 Origin / Referer、官方应用版本 UA、
 * `Marvis-Req-*` 三个平台头、`Ual-Access-Login-Type: 6` 与 4 位 `Ual-Access-Requestid`。
 * 不构造 Cookie（抓包里有 cookie，但该接口无 cookie 也返回 200；不猜 marvis_id 等字段）。
 *
 * @param {{ openid: string, accessToken: string, guid: string }} acct
 * @param {string} body
 * @param {string} platformVersion
 */
function browserWebHeaders(acct, body, platformVersion) {
  const timestamp = String(Date.now())
  const nonce = String(1000 + Math.floor(Math.random() * 9000))
  const requestId = String(1000 + Math.floor(Math.random() * 9000))
  return {
    Accept: "*/*",
    "Accept-Language": "zh-CN",
    "Content-Type": "application/json",
    Origin: BASE,
    Referer: "https://marvis-client.yyb.qq.com/",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
      `Marvis/${platformVersion} Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36`,
    "Marvis-Req-Is-Intel-Cpu": "0",
    "Marvis-Req-Plat-Id": "0",
    "Marvis-Req-Platform": "win",
    "Ual-Access-Businessid": BUSINESS_ID,
    "Ual-Access-Timestamp": timestamp,
    "Ual-Access-Nonce": nonce,
    "Ual-Access-Requestid": requestId,
    "Ual-Access-Signature": ualSignature(body, timestamp, nonce),
    "Ual-Access-Guid": acct.guid ?? "",
    "Ual-Access-Access-Token": acct.accessToken ?? "",
    "Ual-Access-Login-Type": GATEWAY_LOGIN_TYPE,
    "Ual-Access-Openid": acct.openid ?? "",
  }
}

/**
 * EasyControl 设备注册（2026-12-29 官方登录日志实测）：
 * 登录态写入后 EasyControl SDK 立即调用
 *   POST https://yybadaccess.3g.qq.com/v3/get_account_device_info
 *   body: {"access_token":"...","guid":"...","login_type":6,"open_id":"...","platform":2}
 *   headers: Ual-Access-Businessid=borderless_space、Requestid=<guid>-<ms>、
 *            Timestamp、Nonce(6 位)、Signature、Guid
 * 响应 ret=0 后日志出现 `device_id registration confirmed`；这是官方流程里
 * 目前唯一明确把账号 + guid 注册为设备的环节（之前插件漏了）。
 * 签名密钥来自客户端前端 WindowAdapter 的 UalAccessKey.borderless_space，
 * 已用官方日志里的 body/timestamp/nonce/signature 实测校验一致。
 */
const BORDERLESS_BUSINESS_ID = "borderless_space"
const BORDERLESS_ACCESS_KEY = "9788d4c212748e556ed67ba0750aa8b2"
const BORDERLESS_PLATFORM_WINDOWS = 2

function borderlessSignature(body, timestamp, nonce) {
  return createHash("md5").update(body + timestamp + BORDERLESS_ACCESS_KEY + nonce).digest("hex")
}

/**
 * @param {{ guid: string, openid?: string, accessToken?: string }} acct
 * @param {string} body
 */
function borderlessHeaders(acct, body) {
  const timestamp = String(Date.now())
  const nonce = String(100000 + Math.floor(Math.random() * 900000))
  return {
    Accept: "*/*",
    "Content-Type": "application/json",
    "Ual-Access-Businessid": BORDERLESS_BUSINESS_ID,
    "Ual-Access-Requestid": `${acct.guid}-${timestamp}`,
    "Ual-Access-Timestamp": timestamp,
    "Ual-Access-Nonce": nonce,
    "Ual-Access-Signature": borderlessSignature(body, timestamp, nonce),
    "Ual-Access-Guid": acct.guid,
    // 渲染层 `postWithSignature(..., headers: getAuthHeaders())` 会带这三个登录头；
    // 2026-12-29 02:01 实测只带 borderless 签名头时该接口返回 HTTP 403（其余四项 200）。
    "Ual-Access-Access-Token": acct.accessToken ?? "",
    "Ual-Access-Login-Type": GATEWAY_LOGIN_TYPE,
    "Ual-Access-Openid": acct.openid ?? "",
  }
}

/**
 * 官方登录后 `/v3` 初始化步骤（顺序对齐 12-27 抓包/12-29 登录日志）。
 *
 * @param {string} platformVersion 官方应用版本（如 1.60.3800.108）
 */
export function loginInitSteps(platformVersion = clientPlatformVersion()) {
  return [
    {
      name: "config",
      path: "/v3/marvis_get_config",
      headerStyle: "gateway",
      body: () => ({ group_id: "marvis_client_config" }),
    },
    {
      name: "switch",
      path: "/v3/marvis_get_common_switch",
      headerStyle: "gateway",
      body: () => ({ mobile_client_version: "", pc_client_version: String(platformVersion) }),
    },
    {
      name: "device_register",
      path: "/v3/get_account_device_info",
      headerStyle: "borderless",
      body: (acct) => ({
        access_token: acct.accessToken ?? "",
        guid: acct.guid ?? "",
        login_type: 6,
        open_id: acct.openid ?? "",
        platform: BORDERLESS_PLATFORM_WINDOWS,
      }),
    },
    {
      name: "record_whitelist",
      path: "/v3/marvis_get_record_whitelist",
      headerStyle: "browser",
      body: () => ({}),
    },
    {
      name: "custom_llm",
      path: "/v3/marvis_list_custom_llm_config",
      headerStyle: "gateway",
      body: () => ({ since_ts: 0 }),
    },
  ]
}

/** 去掉响应里可能回显的凭据，再截断写进诊断 */
function scrubBody(text, acct) {
  let s = String(text ?? "")
  for (const secret of [acct?.accessToken, acct?.refreshToken, acct?.openid, acct?.guid]) {
    const value = String(secret ?? "")
    if (value) s = s.split(value).join("<redacted>")
  }
  s = s.replace(/[a-f0-9]{32,}/gi, "<hex>")
  return s.replace(/\s+/g, " ").trim().slice(0, 240)
}

/** 写诊断摘要（不含 token / openid / guid）；失败就算了 */
function recordDiagnostic(summary, path = DIAGNOSTIC_PATH) {
  if (!path || process.env.MARVIS_LOGIN_INIT_DIAGNOSTIC === "off") return
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(summary, null, 2)}\n`, "utf8")
  } catch {
    /* 不能因为诊断写盘失败影响登录 */
  }
}

function headersFor(step, acct, body, platformVersion) {
  if (step.headerStyle === "gateway") return gatewayHeaders(acct, body)
  if (step.headerStyle === "borderless") return borderlessHeaders(acct, body)
  return browserWebHeaders(acct, body, platformVersion)
}

/**
 * 执行单个 `/v3` 请求并解析结果；不抛错。
 *
 * @param {{ name: string, path: string, headerStyle: string, body: (acct: any) => any }} step
 * @param {any} acct
 * @param {{ fetchImpl: typeof fetch, timeoutMs: number, platformVersion: string }} ctx
 */
async function runStep(step, acct, ctx) {
  const body = JSON.stringify(step.body(acct))
  const startedAt = Date.now()
  /** @type {Record<string, any>} */
  const row = { name: step.name, path: step.path, ok: false }
  try {
    const res = await ctx.fetchImpl(`${BASE}${step.path}`, {
      method: "POST",
      headers: headersFor(step, acct, body, ctx.platformVersion),
      body,
      signal: AbortSignal.timeout(ctx.timeoutMs),
    })
    row.status = res.status
    const text = await res.text()
    try {
      const json = JSON.parse(text)
      const code = json?.code ?? json?.ret
      if (typeof code === "number") row.code = code
      if (json?.msg) row.msg = scrubBody(String(json.msg), acct).slice(0, 160)
      const deviceId = json?.account_device_info?.device_id ?? json?.device_id
      if (typeof deviceId === "string" && deviceId) row.hasDevice = true
      row.ok = res.ok && (typeof code !== "number" || code === 0)
    } catch {
      // 非 JSON 响应：只看 HTTP 状态
      row.ok = res.ok
    }
    if (!row.ok) {
      if (!res.ok) row.error = `HTTP ${res.status}`
      else if (row.code !== undefined) row.error = `code=${row.code}`
      if (text) row.body = scrubBody(text, acct)
    }
  } catch (err) {
    row.error = String(/** @type {any} */ (err)?.message ?? err).slice(0, 200)
    row.networkError = true
  }
  row.ms = Date.now() - startedAt
  return row
}

/**
 * EasyControl 新设备创建：官方 SDK 在 `get_account_device_info` 返回 `-2107 设备不存在`
 * 时会调用 `POST /v3/create_borderless_space_deviceid`（见 easy_control_sdk.dll 日志字符串
 * `GetAccountDeviceInfo: device not exist (ret=-2107), calling CreateDeviceId...`）。
 *
 * 官方日志 2026-12-18 23:37:59 / 2026-12-01 19:57:21 的 body：
 *   {"access_token","device_name":"PC","guid","login_type":6,"open_id","platform":2,"token","version":"1.0.0.1"}
 * 响应 `{"ret":0,"msg":"","device_id":"..."}`；随后 SDK 重新调用 get_account_device_info。
 *
 * @param {any} acct
 * @param {{ fetchImpl: typeof fetch, timeoutMs: number, platformVersion: string }} ctx
 */
async function createBorderlessDevice(acct, ctx) {
  return runStep(
    {
      name: "create_device",
      path: "/v3/create_borderless_space_deviceid",
      headerStyle: "borderless",
      body: (a) => ({
        access_token: a.accessToken ?? "",
        device_name: "PC",
        guid: a.guid ?? "",
        login_type: 6,
        open_id: a.openid ?? "",
        platform: BORDERLESS_PLATFORM_WINDOWS,
        token: a.accessToken ?? "",
        version: "1.0.0.1",
      }),
    },
    acct,
    ctx,
  )
}

/**
 * 登录后补发官方 `/v3` 初始化请求。
 *
 * 始终 resolve，不抛错；每个步骤独立记录 status / 业务 code / 错误原因。
 *
 * @param {{ openid?: string, accessToken?: string, guid?: string, loginType?: string }} acct
 * @param {{
 *   fetch?: typeof fetch,
 *   platformVersion?: string,
 *   timeoutMs?: number,
 *   diagnosticPath?: string | null,
 *   log?: boolean,
 * }} [opts]
 * @returns {Promise<{ ok: boolean, skipped?: boolean, disabled?: boolean, at: string, steps: Array<Record<string, unknown>> }>}
 */
export async function runLoginInit(acct, opts = {}) {
  const at = new Date().toISOString()
  if (process.env.MARVIS_LOGIN_INIT === "off") {
    return { ok: false, disabled: true, at, steps: [] }
  }

  const openid = String(acct?.openid ?? "")
  const accessToken = String(acct?.accessToken ?? "")
  const guid = String(acct?.guid ?? "")
  if (!openid || !accessToken || !guid) {
    const summary = { ok: false, skipped: true, reason: "missing_credentials", at, steps: [] }
    recordDiagnostic(summary, opts.diagnosticPath === undefined ? DIAGNOSTIC_PATH : opts.diagnosticPath)
    return summary
  }

  const fetchImpl = opts.fetch ?? globalThis.fetch
  const timeoutMs = Math.max(250, Number(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS))
  const diagnosticPath = opts.diagnosticPath === undefined ? DIAGNOSTIC_PATH : opts.diagnosticPath
  const platformVersion = opts.platformVersion ?? clientPlatformVersion()
  const ctx = { fetchImpl, timeoutMs, platformVersion }
  const steps = loginInitSteps(platformVersion)
  const results = []
  let unreachable = false
  let failed = 0

  for (const step of steps) {
    if (unreachable) {
      results.push({ name: step.name, path: step.path, ok: false, skipped: true })
      failed += 1
      continue
    }

    let row = await runStep(step, acct, ctx)

    if (step.name === "device_register" && row.status === 200 && row.code === -2107) {
      // 官方 SDK 的完整流程：-2107 → create_borderless_space_deviceid → 重查 get_account_device_info
      const created = await createBorderlessDevice(acct, ctx)
      row.create = {
        ok: created.ok,
        status: created.status,
        code: created.code,
        msg: created.msg,
        error: created.error,
        body: created.body,
        ms: created.ms,
      }
      if (created.ok) {
        const retry = await runStep(step, acct, ctx)
        row = { ...retry, name: step.name, path: step.path, created: true, attempts: 2, create: row.create }
      } else {
        row.ok = false
        row.error = `create_borderless_space_deviceid 失败：${created.error ?? created.code ?? "unknown"}`
        row.note = "设备不存在且创建设备失败"
      }
    }

    if (row.networkError) unreachable = true
    if (!row.ok) failed += 1
    results.push(row)
  }

  const summary = { ok: failed === 0, at, steps: results }
  recordDiagnostic(summary, diagnosticPath)

  if (opts.log !== false) {
    const detail = results
      .map((r) => {
        if (r.skipped) return `${r.name}:skipped`
        const bits = [r.status ?? "network"]
        if (r.code !== undefined) bits.push(`code=${r.code}`)
        if (r.created) bits.push("created")
        return `${r.name}:${r.ok ? "ok" : "fail"}(${bits.join(",")})`
      })
      .join(" ")
    console.warn(`[marvis-login-init] ${failed === 0 ? "ok" : `failed=${failed}`} — ${detail}`)
  }

  return summary
}
