process.env.MARVIS_REQ_GATE_DISABLE = "1"
// tests/image-generation.test.mjs —— 文生图（marvis-image / A2A vedas.image）回归锁
//
// 流程：/v1/images/generations → handleImageRequest → generateImages：
//   SendStreamingMessage（SSE 取 task.id）→ GetTask 轮询到 COMPLETED → 下载产物 b64_json。
// 全部离线：mock 掉 globalThis.fetch，不需要真实凭据、不碰真实上游。

import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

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
const COOLDOWN_DIR = mkdtempSync(join(tmpdir(), "magpie-marvis-image-"))
process.env.MARVIS_COOLDOWN_FILE = join(COOLDOWN_DIR, "cooldown.json")
after(() => rmSync(COOLDOWN_DIR, { recursive: true, force: true }))

const { loaderHook } = await import("../src/hooks/loader.mjs")
const { staticModels, providerModels, canonicalModelId, IMAGE_SLOT } = await import("../src/context.mjs")
const { buildImagePrompt, parseImageSize, classifyImageFailure, ImageError } = await import("../src/marvis/image.mjs")

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"
const IMAGE_URL = "https://yybadaccess.3g.qq.com/v1/images/generations"
const EDIT_URL = "https://yybadaccess.3g.qq.com/v1/images/edits"

const AUTH = Object.freeze({
  access: "mv_test_offline_only",
  uid: "0123456789abcdef0123456789abcdef",
  metadata: {
    openid: "fedcba9876543210fedcba9876543210",
    guid: "0".repeat(32),
    loginType: "1",
  },
})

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

async function loaderOf() {
  const input = { magpie: { option: () => undefined } }
  const describe = await loaderHook(input, {})(async () => AUTH)
  assert.equal(typeof describe.fetch, "function", "loader 必须返回 fetch")
  return describe
}

function requestFor(model, stream = false) {
  return {
    url: CHAT_URL,
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "ping" }] }),
    },
  }
}

test("marvis-image 在模型表里声明为图像生成模型（output: image）", () => {
  assert.equal(IMAGE_SLOT, "marvis-image")
  const statics = staticModels()
  const providers = providerModels()
  assert.ok(statics[IMAGE_SLOT], "staticModels 要包含 marvis-image")
  assert.deepEqual(statics[IMAGE_SLOT].modalities.output, ["image"])
  assert.equal(statics[IMAGE_SLOT].apiId, IMAGE_SLOT)
  assert.equal(statics[IMAGE_SLOT].tool_call, false)
  assert.equal(statics[IMAGE_SLOT].reasoning, false)

  const p = providers[IMAGE_SLOT]
  assert.ok(p, "providerModels 要包含 marvis-image")
  assert.deepEqual(p.capabilities.output, { text: false, image: true })
  assert.equal(p.api.id, IMAGE_SLOT)
  assert.equal(canonicalModelId("marvis-image"), "marvis-image")
})

test("对话请求选 marvis-image → 本地 404 model_unavailable，不出网", async () => {
  const s = stubFetch(() => new Response("{}", { status: 200 }))
  try {
    const req = requestFor("marvis-image")
    const res = await (await loaderOf()).fetch(req.url, req.init)
    assert.equal(res.status, 404)
    const body = await res.json()
    assert.equal(body.error.code, "model_unavailable")
    assert.match(body.error.message, /图像生成/)
    assert.equal(s.calls.length, 0, "图像生成模型不能当对话模型发上游")
  } finally {
    s.restore()
  }
})

test("/v1/images/generations：SSE 取 taskId → GetTask 轮询 → 下载产物返回 b64_json", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const s = stubFetch((input, init) => {
    const url = String(input)
    if (url.endsWith("/marvis-vedas-image/rpc")) {
      const body = JSON.parse(String(init.body ?? "{}"))
      if (body.method === "SendStreamingMessage") {
        return new Response('data: {"result":{"task":{"id":"task-1"}}}\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })
      }
      if (body.method === "GetTask") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "poll",
            result: {
              status: { state: "COMPLETED" },
              artifacts: [{ parts: [{ url: "/artifacts/img.png?version=1" }] }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("{}", { status: 500 })
    }
    return new Response(png, { status: 200 })
  })
  try {
    const body = { model: "marvis-image", prompt: "一只橘猫", size: "512x512", n: 1 }
    const res = await (await loaderOf()).fetch(IMAGE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(typeof data.created, "number")
    assert.equal(data.data.length, 1)
    assert.equal(data.data[0].b64_json, png.toString("base64"))

    assert.equal(s.calls.length, 3, "提交 + 轮询 + 下载三次出网")
    const [submit, poll, download] = s.calls

    assert.equal(submit.url, "https://yybadaccess.3g.qq.com/marvis-vedas-image/rpc")
    const sb = JSON.parse(String(submit.init.body))
    assert.equal(sb.method, "SendStreamingMessage")
    assert.equal(sb.params.metadata.capabilityId, "vedas.image")
    assert.equal(sb.params.message.role, "ROLE_USER")
    assert.match(sb.params.message.parts[0].text, /一只橘猫/)
    assert.match(sb.params.message.parts[0].text, /尺寸 512x512/)
    const sh = submit.init.headers
    assert.equal(sh["A2A-Version"], "1.0")
    assert.equal(sh["Marvis-Scene"], "tool:dispatch_task")
    assert.equal(sh["Marvis-AgentTag"], "file-agent")
    assert.equal(sh["Ual-Access-Openid"], AUTH.metadata.openid)
    assert.equal(sh["Ual-Access-Access-Token"], AUTH.access)
    assert.equal(sh["Ual-Access-Login-Type"], "6")
    assert.equal("Ual-Access-MarvisExt" in sh, false, "生图链路不校验 MarvisExt / uskey")

    const pb = JSON.parse(String(poll.init.body))
    assert.equal(pb.method, "GetTask")
    assert.equal(pb.params.id, "task-1")

    assert.equal(download.url, "https://yybadaccess.3g.qq.com/marvis-vedas-image/artifacts/img.png?version=1")
  } finally {
    s.restore()
  }
})

test("/images/edits → 400 unsupported_operation，不出网", async () => {
  const s = stubFetch(() => new Response("{}", { status: 200 }))
  try {
    const res = await (await loaderOf()).fetch(EDIT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "x" }),
    })
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.code, "unsupported_operation")
    assert.equal(s.calls.length, 0)
  } finally {
    s.restore()
  }
})

test("缺 prompt → 400 missing_prompt，不出网", async () => {
  const s = stubFetch(() => new Response("{}", { status: 200 }))
  try {
    const res = await (await loaderOf()).fetch(IMAGE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "marvis-image", prompt: "   " }),
    })
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.code, "missing_prompt")
    assert.equal(s.calls.length, 0)
  } finally {
    s.restore()
  }
})

test("生图提交遇 402/3000001 → 429 quota_exhausted（交给宿主换账号）", async () => {
  const s = stubFetch(() => new Response(JSON.stringify({ code: 3000001, msg: "token不足" }), { status: 402 }))
  try {
    const res = await (await loaderOf()).fetch(IMAGE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "猫" }),
    })
    assert.equal(res.status, 429)
    assert.equal((await res.json()).error.code, "quota_exhausted")
  } finally {
    s.restore()
  }
})

test("buildImagePrompt / parseImageSize", () => {
  assert.deepEqual(parseImageSize("1024x768"), { text: "1024x768", width: 1024, height: 768 })
  assert.deepEqual(parseImageSize("1024×768"), { text: "1024x768", width: 1024, height: 768 })
  assert.deepEqual(parseImageSize("auto"), { text: "" })
  assert.deepEqual(parseImageSize(""), { text: "" })
  assert.deepEqual(parseImageSize("huge"), { text: "" })

  const p = buildImagePrompt("  一只橘猫  ", "512x512", 1)
  assert.match(p, /^一只橘猫\n\n输出要求：尺寸 512x512，只生成 1 张，格式 PNG。$/)
  const q = buildImagePrompt("猫", "auto", 2)
  assert.match(q, /输出要求：只生成 2 张，格式 PNG。/)
  assert.doesNotMatch(q, /尺寸/)
})

test("classifyImageFailure：额度 / 登录 / 风控 / 内容过滤 分流", () => {
  assert.equal(classifyImageFailure(402, "").status, 429)
  assert.equal(classifyImageFailure(402, "").code, "quota_exhausted")
  assert.equal(classifyImageFailure(401, "").status, 401)
  assert.equal(classifyImageFailure(401, "").signIn, "expired")
  assert.equal(classifyImageFailure(403, '{"code":4100404}').code, "risk_blocked")
  assert.equal(classifyImageFailure(403, '{"code":4100406,"msg":"非法请求"}').code, "content_filtered")
  const e = classifyImageFailure(500, "boom")
  assert.equal(e.status, 502)
  assert.ok(e instanceof ImageError)
})
