process.env.MARVIS_REQ_GATE_DISABLE = "1"
// tests/loader-model-support.test.mjs —— 模型不可用名单闸（只拦明确不可用的模型）
//
// 事故现场：手工配置或陈旧路由里写着 `marvis/kimi-k2.5`（上游稳定 5104002 RPC 500）——
// 历史上曾用本地 denylist 拦它；0.5.6 移除 kimi-k2.5 后名单当前为空，放开后实测上游仍 500/5104002。
//
// 闸门规则（0.2.22 起，TABLE allowlist 已废弃）：
//   · 只有 context.mjs 的 `isUnavailableModel` 命中的模型才本地拦（名单当前为空）。
//     TABLE 是**对外展示目录**，不是「上游可用集合」：`app-auto` / `file-auto` /
//     `computer-auto` / `browser-auto` 等旧真实槽位上游仍然 200，必须继续出网。
//   · 命中名单 → **本地** 404 `model_unavailable`，一次 fetch 都不发，绝不静默 fallback 到默认模型。
//   · TABLE 外的其他模型（含随手编的 ID）一律出网，由上游响应决定。
//   · `main-auto` 作为内部上游槽位继续可用（兼容旧路由），但卡片显示名仍是真实模型名。
//   · 上游 `4130001` / `无效模型id` 归入模型级 404；`5104002` **不**做全局 404 映射
//     （那是 RPC 故障，映射成 404 会把能用的模型/账号误标成失效）。
//
// 全部离线：mock 掉 globalThis.fetch，不需要真实凭据、不碰真实上游。

import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OBSERVATION_SYSTEM, OBSERVATION_ROLE_PROMPT } from "../src/marvis/text-bridge.mjs"

// 离线出票：不读本机 Marvis 客户端、不触网，也不启用 opt-in 的 model_route
process.env.MARVIS_USKEY_MODE = "offline"
process.env.MARVIS_QIMEI36 = "0123456789abcdef0123456789abcdef0123"
process.env.MAGPIE_MARVIS_QIMEI_FILE = join(tmpdir(), `magpie-marvis-test-${process.pid}.qimei.json`)
process.env.MAGPIE_MARVIS_QIMEI_POOL_FILE = join(tmpdir(), `magpie-marvis-test-${process.pid}.qimei.pool.json`)
process.env.MARVIS_NATIVE_DIR = "Z:\\__no_such_marvis_native__"
process.env.MARVIS_CLIENT_ROOT = "Z:\\__no_such_marvis_client__"
process.env.MARVIS_CLIENT_VERSION = "1.60.3800.870"
process.env.MARVIS_PLATFORM_VERSION = "1.60.3800.92"
delete process.env.MARVIS_USKEY_URL
delete process.env.MARVIS_ALLOW_RANDOM_USKEY
delete process.env.MARVIS_MODEL_ROUTE
delete process.env.MARVIS_COOLDOWN_DISABLE
// 4100404 用例会写冷却状态：用独立临时文件，避免与其他测试文件 / 真实 tmpdir 互相干扰
const COOLDOWN_DIR = mkdtempSync(join(tmpdir(), "magpie-marvis-cooldown-loader-"))
process.env.MARVIS_COOLDOWN_FILE = join(COOLDOWN_DIR, "cooldown.json")
after(() => rmSync(COOLDOWN_DIR, { recursive: true, force: true }))

const { loaderHook, DEFAULT_MODEL } = await import("../src/hooks/loader.mjs")
const { DISPLAY_BY_SLOT } = await import("../src/context.mjs")
const { resetCooldownState } = await import("../src/marvis/cooldown.mjs")

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"

/** 假凭据：只是形状对，值全部是测试用的假串，不会发到任何真实上游 */
const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: {
    openid: "fedcba9876543210fedcba9876543210",
    guid: "0".repeat(32),
    loginType: "1",
  },
})

/** 替换 globalThis.fetch 并记录调用；返回 { calls, restore } */
function stubFetch(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: typeof input === "string" ? input : String(input), init: init ?? {} })
    return handler(input, init ?? {})
  }
  return {
    calls,
    restore: () => {
      globalThis.fetch = real
    },
  }
}

/**
 * 取 loader 描述符（loaderHook 的形状是 getAuth => { fetch, baseURL, apiKey }）
 *
 * @param {object} [options]  插件选项（设置页那份 JSON，例如 { firstLine: { text: "…" } }）
 * @param {object} [switches] provider 卡片上的开关（auth.options 的 key → 布尔）；
 *                            没给 = 插件默认（official_system_always 关、regen_qimei_on_risk 开）
 */
async function loaderOf(options, switches) {
  const input = {
    magpie: {
      option: (_provider, key) => (switches && key in switches ? switches[key] : undefined),
    },
  }
  const describe = await loaderHook(input, options)(async () => AUTH)
  assert.equal(typeof describe.fetch, "function", "loader 必须返回 fetch")
  return describe
}

/** 组一个 /v1/chat/completions 请求（OpenAI 形状，stream 由参数决定） */
function requestFor(model, stream = false) {
  return {
    url: CHAT_URL,
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        stream,
        messages: [{ role: "user", content: "ping" }],
      }),
    },
  }
}

/** 上游正常回包（200，非流式 JSON） */
function upstreamOk(model = "deepseek-v4.1-flash-external") {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

/** 上游错误回包：status 是 HTTP 状态，body 里带业务码 / 文案 */
function upstreamError(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  })
}

/** 断言「本地 404、没有出网」并检查引导文案 */
async function assertLocalModelUnavailable(res, calls) {
  assert.equal(res.status, 404, "未知/失效模型必须在本地回 404")
  const body = await res.json()
  assert.equal(body.error.code, "model_unavailable")
  assert.equal(body.error.type, "upstream_error")
  assert.match(body.error.message, /重新选择/, "文案要引导用户回模型列表重新选")
  assert.match(body.error.message, /真实模型名/, "文案要指明选「真实模型名」条目")
  assert.equal(calls.length, 0, "不支持模型一次 upstream 都不能访问")
}

// ─────────────────────────────────────────────────────────────
// ① denylist 当前为空：kimi-k2.5 不再本地 404，出网 1 次并透传上游 5104002
// ─────────────────────────────────────────────────────────────

test("kimi-k2.5（stream:true）→ 不再本地拦截，出网 1 次，上游 5104002 原样透传", async () => {
  // 上游对 kimi-k2.5 的真实反应：5104002 RPC 500（放开后实测仍如此）
  const s = stubFetch(() => upstreamError(500, { code: 5104002, msg: "RPC error" }))
  try {
    const req = requestFor("kimi-k2.5", true)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(s.calls.length, 1, "名单为空时 kimi-k2.5 必须出网")
    assert.equal(res.status, 500, "上游 5104002 原样透传，不再本地 404")
    assert.equal((await res.json()).code, 5104002)
  } finally {
    s.restore()
  }
})

test("kimi-k2.5（stream:false）→ 不再本地拦截，出网 1 次，上游 5104002 原样透传", async () => {
  const s = stubFetch(() => upstreamError(500, { code: 5104002, msg: "RPC error" }))
  try {
    const req = requestFor("kimi-k2.5", false)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(s.calls.length, 1, "名单为空时 kimi-k2.5 必须出网")
    assert.equal(res.status, 500, "上游 5104002 原样透传，不再本地 404")
    assert.equal((await res.json()).code, 5104002)
  } finally {
    s.restore()
  }
})

test("TABLE 外其他模型不本地拦截：出网 1 次，由上游 4130001 归入 404", async () => {
  // 这些只是「不在展示目录里」，不等于上游失效 —— 必须真的问上游。
  for (const model of ["not-a-model", "glm-5v-turbo-thinking", "memory-compress"]) {
    const s = stubFetch(() => upstreamError(400, { code: 4130001, msg: "无效模型id" }))
    try {
      const req = requestFor(model, false)
      const res = await (await loaderOf()).fetch(req.url, req.init)
      assert.equal(s.calls.length, 1, `${model} 不在明确不可用名单里，必须先出网`)
      assert.equal(res.status, 404)
      assert.equal((await res.json()).error.code, "model_unavailable")
    } finally {
      s.restore()
    }
  }
})

// ─────────────────────────────────────────────────────────────
// ② 合法模型仍然按原路径：显示名 / 槽位名 → 槽位 → 出网；旧数字下标不再映射
// ─────────────────────────────────────────────────────────────

test("显示名 auto → 归一成 main-auto 后正常出网", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("auto", true)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1, "合法模型必须正常出网")
    assert.equal(JSON.parse(s.calls[0].init.body).model, "main-auto", "上游只认槽位名")
  } finally {
    s.restore()
  }
})

test("旧数字下标 0 不再映射，原样出网由上游决定", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("0", false)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    assert.equal(JSON.parse(s.calls[0].init.body).model, "0")
  } finally {
    s.restore()
  }
})

test("内部槽位 main-auto 本身仍被接受（兼容旧配置），但显示名不是 main-auto", async () => {
  assert.equal(DEFAULT_MODEL, "deepseek-v4.1-flash-official")
  assert.notEqual(DISPLAY_BY_SLOT["main-auto"], "main-auto", "卡片显示名必须是真实模型名")

  const s = stubFetch(() => upstreamOk())
  try {
    const req = requestFor("main-auto", false)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    assert.equal(JSON.parse(s.calls[0].init.body).model, "main-auto")
  } finally {
    s.restore()
  }
})

test("TABLE 里 15 条槽位 / 显示名全部放行（marvis-image 除外；当前正常的模型不许被闸掉）", async () => {
  assert.equal(Object.keys(DISPLAY_BY_SLOT).length, 15)

  const cases = []
  for (const [slot, display] of Object.entries(DISPLAY_BY_SLOT)) {
    if (slot === "marvis-image") continue // 文生图模型不能当对话模型用（另有专门测试）
    cases.push([slot, slot], [display, slot])
  }

  for (const [model, expectedSlot] of cases) {
    const s = stubFetch(() => upstreamOk(DISPLAY_BY_SLOT[expectedSlot]))
    try {
      const req = requestFor(model, false)
      const res = await (await loaderOf()).fetch(req.url, req.init)
      assert.equal(res.status, 200, `模型 ${model} 应放行`)
      assert.equal(s.calls.length, 1, `模型 ${model} 应出网`)
      assert.equal(JSON.parse(s.calls[0].init.body).model, expectedSlot, `模型 ${model} 应归一成 ${expectedSlot}`)
    } finally {
      s.restore()
    }
  }
})

// ─────────────────────────────────────────────────────────────
// ③ 上游错误码分类：4130001 / 无效模型id → 404；5104002 不许全局 404
// ─────────────────────────────────────────────────────────────

test("发给上游的 UA 必须是 Marvis agent 自己的那个（三形状都不许被 magpie 的 UA 拼上去）", async () => {
  // 模型网关只认 AsyncOpenAI/Python 2.32.0；带上 magpie 的 UA 会变成
  // "magpie/0.1.4342, AsyncOpenAI/Python 2.32.0"（Headers 对同名头用逗号连接），既不是官方 UA，
  // 也可能被当成伪造头触发 4100404 风控。
  const shapes = () => [
    { "content-type": "application/json", "user-agent": "magpie/0.1.4342" },
    { "content-type": "application/json", "User-Agent": "magpie/0.1.4342" },
    new Headers({ "content-type": "application/json", "user-agent": "magpie/0.1.4342" }),
    [["content-type", "application/json"], ["user-agent", "magpie/0.1.4342"]],
  ]
  for (const headers of shapes()) {
    const s = stubFetch(() => upstreamOk())
    try {
      const req = requestFor("deepseek-v4.1-flash-external")
      await (await loaderOf()).fetch(req.url, { ...req.init, headers })
      const sent = new Headers(s.calls[0].init.headers)
      assert.equal(sent.get("user-agent"), "AsyncOpenAI/Python 2.32.0", "UA 只能是官方那一个，不许拼接")
      assert.equal(sent.get("content-type"), "application/json", "其余头照原样保留")
    } finally {
      s.restore()
    }
  }
})

test("4100404 风控 → 403 risk_blocked（fail-fast，不让宿主重试）", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 4100404, msg: "客户端通用错误:请求被风控拦截" }))
  try {
    const req = requestFor("deepseek-v4.1-flash-external")
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 403, "4100404 必须 fail-fast；503 会触发宿主重试并拖长冷却")
    const out = await res.json()
    assert.equal(out.error.code, "risk_blocked")
    assert.match(out.error.message, /不会自动重试/, "必须明确告诉用户插件不会重试")
    assert.match(out.error.message, /冷却/, "要给出等待冷却的指引")
    assert.match(out.error.message, /设备指纹|出口/, "要说清是按设备/出口判的")
    assert.match(out.error.message, /换账号没用/, "否则用户只会不停地换号")
    assert.match(out.error.message, /设备已进入冷却/, "要告知已进入设备级冷却")
    assert.match(out.error.message, /诊断信息：plugin=\d+\.\d+\.\d+ model=deepseek-v4\.1-flash-external resp=resp_[0-9a-f]+ conv=conv_[0-9a-f]+/, "4100404 也要带诊断信息（含插件版本号）")
  } finally {
    // 后续用例复用同一个假 guid，清掉本次写入的冷却状态，避免被本地拦截
    resetCooldownState()
    s.restore()
  }
})

test("上游 4130001（无效模型id）→ 404 model_unavailable，不打死账号", async () => {
  const s = stubFetch(() => upstreamError(400, { code: 4130001, msg: "invalid request" }))
  try {
    const req = requestFor("main-auto", false)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(s.calls.length, 1, "这是上游返回的分类，必须真的请求过上游")
    assert.equal(res.status, 404)
    const body = await res.json()
    assert.equal(body.error.code, "model_unavailable")
  } finally {
    s.restore()
  }
})

test("上游只说「无效模型id」没有业务码时也归入 404", async () => {
  const s = stubFetch(() => upstreamError(400, { error: { message: "无效模型id: xxx" } }))
  try {
    const req = requestFor("main-auto", false)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 404)
    assert.equal((await res.json()).error.code, "model_unavailable")
  } finally {
    s.restore()
  }
})

test("上游 5104002 RPC 500 原样透出（不全局映射成 404）", async () => {
  const s = stubFetch(() => upstreamError(500, { code: 5104002, msg: "RPC error" }))
  try {
    const req = requestFor("main-auto", false)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(s.calls.length, 1)
    assert.equal(res.status, 500, "5104002 是 RPC 故障，不能当模型失效")
    assert.equal((await res.json()).code, 5104002)
  } finally {
    s.restore()
  }
})

// ─────────────────────────────────────────────────────────────
// system prompt 含 DSH 标识语句时的 403 诊断（issue #22）
// ─────────────────────────────────────────────────────────────

test("system prompt 命中 DSH 标识句 + 上游 403 → 改判成可读的 content_filtered", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" }))
  try {
    const req = requestFor("deepseek-v4.1-flash-external")
    const body = JSON.parse(req.init.body)
    body.messages = [
      { role: "system", content: "You are an AI agent powered by DeepSeek Harness." },
      ...body.messages,
    ]
    req.init.body = JSON.stringify(body)
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 403)
    const out = await res.json()
    assert.equal(out.error.code, "content_filtered", "命中标识句时要给出能指路的错误码")
    assert.match(out.error.message, /https:\/\/github\.com\/pigman18\/magpie-marvis/, "要给出反馈入口")
    assert.match(out.error.message, /不是密钥或登录问题/, "要纠正「API 密钥无效」这个误导")
  } finally {
    s.restore()
  }
})

test("任何 403「非法请求」都给 content_filtered —— 不再按指纹判定", async () => {
  // 指纹在持续扩大（英文 → 中文 → 还没见过的写法），按指纹判定永远漏。
  // 403 + 非法请求这个组合目前只出现在内容过滤上（模型无权限是 400 无效模型id），
  // 所以宁可多给一句「到 GitHub 反馈」，也不把人甩回宿主那句「API 密钥无效」。
  const s = stubFetch(() => upstreamError(403, { code: 403, msg: "非法请求", type: "permission_error" }))
  try {
    const req = requestFor("deepseek-v4.1-flash-external")
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 403)
    const out = await res.json()
    assert.equal(out.error?.code, "content_filtered", "普通 system prompt + 403 非法请求也要指路")
    assert.match(out.error.message, /https:\/\/github\.com\/pigman18\/magpie-marvis/)
    assert.match(out.error.message, /不是密钥或登录问题/)
  } finally {
    s.restore()
  }
})

// ─────────────────────────────────────────────────────────────
// ④ Observation 文本桥接（实验分支：system 固定 read_file 模板）
// ─────────────────────────────────────────────────────────────

test("Observation 文本桥接：system 固定 read_file 模板，原 system 与工具协议折入 user，tools 字段被移除", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const describe = await loaderOf()
    const body = {
      model: "deepseek-v3.2",
      stream: false,
      max_tokens: 100,
      temperature: 0.3,
      tools: [{ type: "function", function: { name: "Read", parameters: { type: "object", properties: {} } } }],
      messages: [
        { role: "system", content: "orig system prompt" },
        { role: "user", content: "ping user" },
      ],
    }
    const res = await describe.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.model, "deepseek-v3.2")
    assert.equal(sent.messages[0].role, "system")
    assert.equal(sent.messages[0].content, OBSERVATION_SYSTEM, "system 固定为 read_file Observation 模板")
    assert.equal(sent.messages.length, 3, "system(模板) + 前置 user(原system) + 最后 user(原请求+工具协议+身份提示)")
    assert.equal(sent.messages[1].content, "orig system prompt")
    assert.match(sent.messages[2].content, /^ping user\n\n## Tools \(text bridge\)/)
    assert.match(sent.messages[2].content, /Read/, "工具 schema 折入最后一条 user 文本")
    assert.ok(sent.messages[2].content.endsWith(OBSERVATION_ROLE_PROMPT))
    assert.equal(sent.messages[2].role, "user")
    assert.equal("tools" in sent, false, "上游见到 tools 会 4100406")
    assert.equal(sent.max_tokens, 4096, "max_tokens 保底 4096，给 reasoning 留空间")
    assert.equal(sent.temperature, 0.3)
  } finally {
    s.restore()
  }
})

test("Observation 文本桥接：响应里的 <tool_call> 文本还原为标准 tool_calls", async () => {
  const s = stubFetch(
    () =>
      new Response(
        JSON.stringify({
          id: "x",
          object: "chat.completion",
          model: "deepseek-v4.1-flash-external",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: '<tool_call>{"name":"Read","arguments":{"path":"a.txt"}}</tool_call>',
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  )
  try {
    const describe = await loaderOf()
    const res = await describe.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "hy4-flash",
        stream: false,
        tools: [{ type: "function", function: { name: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages[0].content, OBSERVATION_SYSTEM)
    assert.equal("tools" in sent, false)
    const out = await res.json()
    assert.equal(out.choices[0].finish_reason, "tool_calls")
    assert.equal(out.choices[0].message.content, null)
    assert.equal(out.choices[0].message.tool_calls[0].function.name, "Read")
    assert.deepEqual(JSON.parse(out.choices[0].message.tool_calls[0].function.arguments), { path: "a.txt" })
  } finally {
    s.restore()
  }
})

test("Observation 文本桥接：4100406 不再走 system 折叠/前置重试，只打一次并带诊断信息", async () => {
  const s = stubFetch(() => upstreamError(403, { code: 4100406, msg: "非法请求" }))
  try {
    const res = await (await loaderOf()).fetch(CHAT_URL, requestFor("deepseek-v4.1-flash-external", false).init)
    assert.equal(res.status, 403)
    assert.equal(s.calls.length, 1, "请求形状已固定，不再改写 system 重试")
    const out = await res.json()
    assert.equal(out.error.code, "content_filtered")
    assert.match(out.error.message, /Observation\(read_file\)/, "新诊断文案说明已按 read_file 模板改写")
    assert.match(out.error.message, /诊断信息：plugin=\d+\.\d+\.\d+ model=deepseek-v4\.1-flash-external resp=resp_[0-9a-f]+ conv=conv_[0-9a-f]+/, "错误体带诊断信息（含插件版本号）")
    assert.match(out.error.message, /原始返回：.*4100406/, "错误体带上游原始 code/msg")
  } finally {
    s.restore()
  }
})

test("Observation 文本桥接：没有 system 的请求也固定 system 模板；旧的 official_system_always 开关不再影响 chat", async () => {
  for (const switches of [undefined, { official_system_always: true }]) {
    const s = stubFetch(() => upstreamOk())
    try {
      const describe = await loaderOf({}, switches)
      const res = await describe.fetch(CHAT_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "deepseek-v3.2", stream: false, messages: [{ role: "user", content: "hi" }] }),
      })
      assert.equal(res.status, 200)
      const sent = JSON.parse(s.calls[0].init.body)
      assert.equal(sent.messages[0].content, OBSERVATION_SYSTEM)
      assert.equal(sent.messages.length, 2)
      assert.equal(sent.messages[1].content, `hi\n\n${OBSERVATION_ROLE_PROMPT}`)
    } finally {
      s.restore()
    }
  }
})

test("Observation 文本桥接：Buffer 请求体也会被解析并改写（issue #17 gap 4）", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const describe = await loaderOf()
    const payload = Buffer.from(
      JSON.stringify({
        model: "deepseek-v3.2",
        stream: false,
        tools: [{ type: "function", function: { name: "Read", parameters: { type: "object", properties: {} } } }],
        messages: [{ role: "system", content: "orig" }, { role: "user", content: "hi" }],
      }),
      "utf8",
    )
    const res = await describe.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    })
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.messages[0].content, OBSERVATION_SYSTEM)
    assert.equal("tools" in sent, false)
  } finally {
    s.restore()
  }
})

test("Observation 文本桥接：模型名空白变体原样保留（kimi-k2.5 变体出网一次）", async () => {
  for (const model of ["kimi-k2.5 ", "Kimi-K2.5"]) {
    const s = stubFetch(() => upstreamOk())
    try {
      const describe = await loaderOf()
      const res = await describe.fetch(CHAT_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "ping" }] }),
      })
      assert.equal(res.status, 200)
      assert.equal(s.calls.length, 1)
      assert.equal(JSON.parse(s.calls[0].init.body).model, model)
    } finally {
      s.restore()
    }
  }
})

test("非 chat 协议（/v1/responses，无 messages）：不再注入官方 system 前缀，原样转发", async () => {
  const s = stubFetch(() => upstreamOk())
  try {
    const describe = await loaderOf({}, { official_system_always: true })
    const res = await describe.fetch("https://yybadaccess.3g.qq.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash-external", instructions: "You are Codex.", input: "ping" }),
    })
    assert.equal(res.status, 200)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.equal(sent.instructions, "You are Codex.")
  } finally {
    s.restore()
  }
})

test("stream_smooth 开关：开启后把突发 SSE 正文按节拍切片，拼回来与原文一致", async () => {
  const enc = new TextEncoder()
  const pulse = "平滑流式测试文本"
  const chunk = (delta, finish = null) => ({ id: "x", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })
  let src = ""
  for (let i = 0; i < 20; i++) src += `data: ${JSON.stringify(chunk({ content: pulse }))}\n\n`
  src += `data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`
  const s = stubFetch(
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(src))
            c.close()
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
  )
  try {
    const describe = await loaderOf({}, { stream_smooth: true })
    const res = await describe.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash-external", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 200)
    const text = await res.text()
    const frames = text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter((p) => p && p !== "[DONE]")
      .map((p) => JSON.parse(p))
    const content = frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("")
    assert.equal(content, pulse.repeat(20))
    assert.ok(frames.length > 20, `开启平滑后应切成更多片，实际 ${frames.length}`)
  } finally {
    s.restore()
  }
})
