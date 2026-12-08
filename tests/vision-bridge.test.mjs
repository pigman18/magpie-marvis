// tests/vision-bridge.test.mjs —— 视觉桥接的离线锁
//
// 不加载 native、不发真实网络请求；fetch 全部 mock。

import test from "node:test"
import assert from "node:assert/strict"

process.env.MARVIS_ALLOW_RANDOM_USKEY = "1"
process.env.MARVIS_NATIVE_DIR = "Z:\\__no_such_marvis_native__"
process.env.MARVIS_QIMEI36 = "0123456789abcdef0123456789abcdef0123"
process.env.MARVIS_CLIENT_VERSION = "1.60.3800.92"

const {
  bridgeImages,
  hasImageParts,
  isCaptionRequest,
  isNativeVisionSlot,
  isTextOnlySlot,
  replaceImageParts,
  selectedVisionModel,
  visionSlotOf,
} = await import("../src/marvis/vision-bridge.mjs")
const { loaderHook } = await import("../src/hooks/loader.mjs")

const account = {
  openid: "o_test",
  accessToken: "token",
  guid: "a".repeat(32),
  loginType: "6",
}

const imageMessage = (url = "data:image/png;base64,AAAA") => [
  {
    role: "user",
    content: [
      { type: "text", text: "这张图里是什么？" },
      { type: "image_url", image_url: { url } },
      { type: "text", text: "请说明。" },
    ],
  },
]

test("selectedVisionModel 读 视觉模型 / visionModel / vision_model，未配置时默认 HY-Vision", () => {
  assert.equal(selectedVisionModel({ 视觉模型: "marvis/venus-vision-llm" }), "marvis/venus-vision-llm")
  assert.equal(selectedVisionModel({ visionModel: "auto/gemini-4-hydrogen" }), "auto/gemini-4-hydrogen")
  assert.equal(selectedVisionModel({ vision_model: "marvis/HY-Vision-2.0-instruct" }), "marvis/HY-Vision-2.0-instruct")
  assert.equal(selectedVisionModel({}), "marvis/HY-Vision-2.0-instruct")
  assert.equal(selectedVisionModel(null), "marvis/HY-Vision-2.0-instruct")
  assert.equal(selectedVisionModel({ 视觉模型: "" }), "", "显式空串 = 关闭")
})

test("visionSlotOf 把全局 model id 映射回 Marvis 槽位", () => {
  assert.equal(visionSlotOf("marvis/HY-Vision-2.0-instruct"), "hunyuan-turbos-vision")
  assert.equal(visionSlotOf("marvis/venus-vision-llm"), "venus-vision-llm")
  assert.equal(visionSlotOf("marvis/gpt-5.4-2026-03-05"), "gpt-5.4")
  assert.equal(visionSlotOf("auto/gemini-4-hydrogen"), null)
})

test("原生视觉 / 纯文本槽位判定", () => {
  assert.equal(isNativeVisionSlot("hunyuan-turbos-vision"), true)
  assert.equal(isNativeVisionSlot("claude-sonnet-4-6"), true)
  assert.equal(isNativeVisionSlot("main-auto"), false)
  assert.equal(isTextOnlySlot("main-auto"), true)
  assert.equal(isTextOnlySlot("claude-sonnet-4-6"), false)
})

test("图片 part 检测与替换", () => {
  const messages = imageMessage()
  assert.equal(hasImageParts(messages), true)
  const next = replaceImageParts(messages, ["一只猫"])
  assert.notEqual(next, messages)
  assert.equal(next[0].content.some((part) => part.type === "image_url"), false)
  assert.equal(next[0].content[1].text, "[图片 1 描述]\n一只猫")
  assert.equal(next[0].content[0].text, "这张图里是什么？")
  assert.equal(next[0].content[2].text, "请说明。")
})

test("isCaptionRequest 认 header / body 标记", () => {
  assert.equal(isCaptionRequest({ "X-Marvis-Vision-Bridge": "1" }, {}), true)
  assert.equal(isCaptionRequest(new Headers({ "x-marvis-vision-bridge": "1" }), {}), true)
  assert.equal(isCaptionRequest({}, { __marvis_vision_caption: true }), true)
  assert.equal(isCaptionRequest({}, {}), false)
})

test("bridgeImages 对 marvis/* 走直连并把图片替换成描述", async () => {
  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) })
    const sse =
      'data: {"choices":[{"delta":{"content":"a cat"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":" sitting"}}]}\n\n' +
      "data: [DONE]\n\n"
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const messages = imageMessage("data:image/png;base64,VklTSU9OQlJJREdF")
    const out = await bridgeImages({
      messages,
      modelId: "marvis/HY-Vision-2.0-instruct",
      account,
    })
    assert.equal(out.count, 1)
    assert.equal(calls.length, 1)
    assert.match(calls[0].url, /\/v1\/chat\/completions$/)
    assert.equal(calls[0].body.model, "hunyuan-turbos-vision")
    assert.equal(out.messages[0].content.some((part) => part.type === "image_url"), false)
    assert.match(out.messages[0].content[1].text, /a cat sitting/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("bridgeImages 拒绝把纯文本模型当视觉模型", async () => {
  await assert.rejects(
    () =>
      bridgeImages({
        messages: imageMessage("data:image/png;base64,VEVYVE9OTFk"),
        modelId: "marvis/main-auto",
        account,
      }),
    /纯文本模型/,
  )
})

const loaderAuth = {
  access: "token",
  uid: account.openid,
  metadata: {
    openid: account.openid,
    guid: account.guid,
    loginType: "6",
  },
}

const loaderInput = { magpie: { option: () => undefined } }

test("loader：选视觉模型后，图片先被描述，再发纯文本主请求", async () => {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    calls.push({ url: String(url), body })
    if (body.model === "hunyuan-turbos-vision") {
      return new Response('data: {"choices":[{"delta":{"content":"a cat"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    }
    return new Response(
      JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion",
        model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  try {
    const loader = await loaderHook(loaderInput, { 视觉模型: "marvis/HY-Vision-2.0-instruct" })(
      async () => loaderAuth,
    )
    const body = JSON.stringify({
      model: "main-auto",
      stream: false,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "看图" },
            { type: "image_url", image_url: { url: "data:image/png;base64,TE9BREVSVEVTVA==" } },
          ],
        },
      ],
    })
    const res = await loader.fetch("https://yybadaccess.3g.qq.com/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    })
    assert.equal(res.status, 200)
    assert.equal(calls.length, 2, "一次视觉请求 + 一次主请求")
    assert.equal(calls[0].body.model, "hunyuan-turbos-vision")
    assert.equal(calls[1].body.model, "main-auto")
    const content = calls[1].body.messages[0].content
    assert.equal(content.some((part) => part.type === "image_url"), false, "主请求不能再带图")
    assert.match(content.map((part) => part.text || "").join("\n"), /a cat/)
  } finally {
    globalThis.fetch = real
  }
})

test("loader：未配置视觉模型时默认用 HY-Vision 2.0", async () => {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    calls.push({ url: String(url), body })
    if (body.model === "hunyuan-turbos-vision") {
      return new Response('data: {"choices":[{"delta":{"content":"default cat"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    }
    return new Response(
      JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion",
        model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  try {
    const loader = await loaderHook(loaderInput, undefined)(async () => loaderAuth)
    const body = JSON.stringify({
      model: "main-auto",
      stream: false,
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: "data:image/png;base64,REVGQVVMVA==" } }],
        },
      ],
    })
    const res = await loader.fetch("https://yybadaccess.3g.qq.com/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    })
    assert.equal(res.status, 200)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].body.model, "hunyuan-turbos-vision")
    assert.equal(calls[1].body.model, "main-auto")
    assert.match(
      calls[1].body.messages[0].content.map((part) => part.text || "").join("\n"),
      /default cat/,
    )
  } finally {
    globalThis.fetch = real
  }
})

test("loader：显式关闭视觉桥接后，纯文本模型 + 图片 → 400，且不出网", async () => {
  let called = 0
  const real = globalThis.fetch
  globalThis.fetch = async () => {
    called += 1
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const loader = await loaderHook(loaderInput, { 视觉模型: "" })(async () => loaderAuth)
    const body = JSON.stringify({
      model: "main-auto",
      stream: false,
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: "data:image/png;base64,Tk9WSA==" } }],
        },
      ],
    })
    const res = await loader.fetch("https://yybadaccess.3g.qq.com/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    })
    assert.equal(res.status, 400)
    const out = await res.json()
    assert.equal(out.error.code, "vision_model_required")
    assert.equal(called, 0)
  } finally {
    globalThis.fetch = real
  }
})
