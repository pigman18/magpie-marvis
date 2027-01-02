process.env.MARVIS_REQ_GATE_DISABLE = "1"
import { join } from "node:path"
import { tmpdir } from "node:os"
// tests/model-route.test.mjs —— /v3/marvis_model_route 可选模块 + loader 集成离线锁
//
// ⚠ 所有 fetch 都是 mock；未对真实上游验证过该接口的请求/响应 schema。
// 默认 MARVIS_MODEL_ROUTE 未设置 → loader 不调用路由、不多发请求。

import test from "node:test"
import assert from "node:assert/strict"

process.env.MARVIS_USKEY_MODE = "offline"
process.env.MARVIS_NATIVE_DIR = "Z:\\__no_such_marvis_native__"
process.env.MARVIS_QIMEI36 = "0123456789abcdef0123456789abcdef0123"
process.env.MAGPIE_MARVIS_QIMEI_FILE = join(tmpdir(), `magpie-marvis-test-${process.pid}.qimei.json`)
process.env.MAGPIE_MARVIS_QIMEI_POOL_FILE = join(tmpdir(), `magpie-marvis-test-${process.pid}.qimei.pool.json`)
process.env.MARVIS_CLIENT_VERSION = "1.60.3800.870"
process.env.MARVIS_PLATFORM_VERSION = "1.60.3800.92"
delete process.env.MARVIS_MODEL_ROUTE
delete process.env.MARVIS_ALLOW_RANDOM_USKEY
delete process.env.MARVIS_USKEY_URL
// 本文件只测路由与请求头，不测设备冷却：禁用冷却避免写系统临时目录 / 受其他测试文件干扰
process.env.MARVIS_COOLDOWN_DISABLE = "1"

const {
  routeModel,
  parseModelRouteResponse,
  modelRouteEnabled,
  MODEL_ROUTE_PATH,
} = await import("../src/marvis/model-route.mjs")
const { ualSignature } = await import("../src/marvis/protocol.mjs")
const { loaderHook } = await import("../src/hooks/loader.mjs")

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

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  })
}

test("routeModel 用 /v3 UAL md5 签名 POST，body 字段固定", async () => {
  const seen = []
  const acct = { openid: "o", accessToken: "tok", guid: "g".repeat(32), loginType: "1" }
  const meta = await routeModel(acct, {
    model: "main-auto",
    messages: [{ role: "user", content: "hi" }],
    agentTag: "main",
    responseId: "resp_fixed",
    fetchImpl: async (url, init) => {
      seen.push({ url, init })
      return jsonResponse({ data: { model_level: 2, experiment_id: "exp-1" } })
    },
  })
  assert.deepEqual(meta, { modelLevel: "2", experimentId: "exp-1" })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, "https://yybadaccess.3g.qq.com" + MODEL_ROUTE_PATH)
  assert.equal(seen[0].init.method, "POST")
  const body = seen[0].init.body
  assert.deepEqual(JSON.parse(body), {
    response_id: "resp_fixed",
    agent_tag: "main",
    model: "main-auto",
    messages: [{ role: "user", content: "hi" }],
  })
  const headers = seen[0].init.headers
  assert.equal(headers["Ual-Access-Businessid"], "marvis_client")
  assert.equal(headers["Ual-Access-Login-Type"], "1")
  assert.equal(headers["Ual-Access-Openid"], "o")
  assert.equal(headers["Ual-Access-Guid"], acct.guid)
  assert.equal(headers["Ual-Access-Access-Token"], "tok")
  assert.equal(headers["Ual-Access-Requestid"], "resp_fixed")
  assert.equal(
    headers["Ual-Access-Signature"],
    ualSignature(body, headers["Ual-Access-Timestamp"], headers["Ual-Access-Nonce"]),
    "签名原文就是 JSON body",
  )
})

test("parseModelRouteResponse 兼容直接字段与 data 包装，拿不到返回 null", () => {
  assert.deepEqual(parseModelRouteResponse({ model_level: 1, experiment_id: "e" }), {
    modelLevel: "1",
    experimentId: "e",
  })
  assert.deepEqual(parseModelRouteResponse({ data: { model_level: "3", experiment_id: "" } }), {
    modelLevel: "3",
    experimentId: "",
  })
  assert.deepEqual(parseModelRouteResponse({ data: { modelLevel: 2, experimentId: "x" } }), {
    modelLevel: "2",
    experimentId: "x",
  })
  assert.equal(parseModelRouteResponse({ data: {} }), null)
  assert.equal(parseModelRouteResponse(null), null)
  assert.equal(parseModelRouteResponse("oops"), null)
})

test("routeModel 失败 / 非 2xx / 坏 JSON / 超时一律返回 null，不抛错", async () => {
  const acct = { openid: "o", accessToken: "tok", guid: "g", loginType: "6" }
  const opts = { model: "main-auto", messages: [] }
  assert.equal(await routeModel(acct, { ...opts, fetchImpl: async () => jsonResponse({ code: 500 }, 500) }), null)
  assert.equal(await routeModel(acct, { ...opts, fetchImpl: async () => new Response("not json", { status: 200 }) }), null)
  assert.equal(await routeModel(acct, { ...opts, fetchImpl: async () => { throw new Error("boom") } }), null)
  assert.equal(await routeModel(acct, { ...opts, fetchImpl: async () => jsonResponse({}) }), null)
  const timedOut = await routeModel(acct, {
    ...opts,
    timeoutMs: 25,
    fetchImpl: (url, init) =>
      new Promise((_, reject) => {
        // AbortSignal.timeout 的计时器是 unref 的；测试里挂一个 ref 句柄撑住事件循环直到 abort
        const keepAlive = setInterval(() => {}, 1000)
        init.signal.addEventListener(
          "abort",
          () => {
            clearInterval(keepAlive)
            reject(new Error("aborted"))
          },
          { once: true },
        )
      }),
  })
  assert.equal(timedOut, null)
})

test("modelRouteEnabled 默认关闭，只有 MARVIS_MODEL_ROUTE=1 才开", () => {
  assert.equal(modelRouteEnabled({}), false)
  assert.equal(modelRouteEnabled({ MARVIS_MODEL_ROUTE: "0" }), false)
  assert.equal(modelRouteEnabled({ MARVIS_MODEL_ROUTE: "true" }), false)
  assert.equal(modelRouteEnabled({ MARVIS_MODEL_ROUTE: "1" }), true)
})

async function runLoader(model, routeResponse, { routeEnabled } = {}) {
  const saved = process.env.MARVIS_MODEL_ROUTE
  if (routeEnabled) process.env.MARVIS_MODEL_ROUTE = "1"
  else delete process.env.MARVIS_MODEL_ROUTE
  const calls = []
  const realFetch = globalThis.fetch
  const warnings = []
  const realWarn = console.warn
  console.warn = (...args) => warnings.push(args.join(" "))
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} })
    if (String(url).includes(MODEL_ROUTE_PATH)) {
      return typeof routeResponse === "function" ? routeResponse(url, init) : routeResponse
    }
    return jsonResponse(
      { id: "chatcmpl-test", model: "deepseek-v4.1-flash-external", choices: [] },
      200,
      {
        "Marvis-Actual-Model": "deepseek-v4.1-flash-external",
        "Marvis-Model-Level": "2",
        "Marvis-Routed-Model": "deepseek-v4.1-flash-external",
        "Marvis-Routed": "1",
        "Marvis-Experiment-Id": "exp-route",
      },
    )
  }
  try {
    const loader = await loaderHook()(async () => AUTH)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "ping" }] }),
    })
    return { res, calls, warnings }
  } finally {
    globalThis.fetch = realFetch
    console.warn = realWarn
    if (saved === undefined) delete process.env.MARVIS_MODEL_ROUTE
    else process.env.MARVIS_MODEL_ROUTE = saved
  }
}

test("loader 默认关闭路由：main-auto 只发一次聊天请求，响应头观测写入日志", async () => {
  const { res, calls, warnings } = await runLoader("main-auto", null, { routeEnabled: false })
  assert.equal(res.status, 200)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, CHAT_URL)
  const headers = calls[0].init.headers
  assert.equal(headers["Ual-Access-Login-Type"], "6")
  assert.equal(headers["Marvis-Scene"], "agent_chat")
  assert.equal("Marvis-Model-Level" in headers, false, "默认不发送 Marvis-Model-Level")
  assert.equal(headers["Marvis-Experiment-Id"], undefined)
  assert.ok(
    warnings.some((w) => w.includes("[marvis-served]") && w.includes("actual=deepseek-v4.1-flash-external") && w.includes("level=2") && w.includes("experiment=exp-route")),
    "响应头观测应写到日志",
  )
  assert.equal(warnings.join("\n").includes(AUTH.access), false, "日志不能泄露凭据")
})

test("loader MARVIS_MODEL_ROUTE=1 + main-auto：先路由再聊天，level/experiment 进请求头且 response_id 共用", async () => {
  let routeBody = null
  const { res, calls } = await runLoader(
    "main-auto",
    async (url, init) => {
      routeBody = JSON.parse(init.body)
      return jsonResponse({ data: { model_level: 3, experiment_id: "exp-loader" } })
    },
    { routeEnabled: true },
  )
  assert.equal(res.status, 200)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, "https://yybadaccess.3g.qq.com" + MODEL_ROUTE_PATH)
  assert.equal(calls[1].url, CHAT_URL)
  assert.equal(routeBody.model, "main-auto")
  assert.equal(routeBody.agent_tag, "main")
  assert.equal(routeBody.messages.length, 2, "文本桥接后为 system(Hello)+user 两条消息")
  const headers = calls[1].init.headers
  assert.equal(headers["Marvis-Model-Level"], "3")
  assert.equal(headers["Marvis-Experiment-Id"], "exp-loader")
  assert.equal(headers["Marvis-Response-ID"], routeBody.response_id, "路由与聊天共用同一个 response_id")
})

test("loader 路由失败不阻塞聊天：回落为不发送 Model-Level", async () => {
  const { res, calls } = await runLoader(
    "main-auto",
    () => jsonResponse({ error: "nope" }, 500),
    { routeEnabled: true },
  )
  assert.equal(res.status, 200)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].url, CHAT_URL)
  assert.equal("Marvis-Model-Level" in calls[1].init.headers, false)
  assert.equal(calls[1].init.headers["Marvis-Experiment-Id"], undefined)
})

test("loader 非 main-auto 槽位即使 MARVIS_MODEL_ROUTE=1 也不调用路由", async () => {
  const { res, calls } = await runLoader("hy4", null, { routeEnabled: true })
  assert.equal(res.status, 200)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, CHAT_URL)
})
