// tests/model-catalog-support.test.mjs —— 0.4.0 展示目录 / 归一化回归锁
//
// 合并策略（不可用 denylist + 其余保留）不变：
//   · 删 = 只有 `isUnavailableModel` 判为不可用的条目（名单当前为空；0.5.6 移除了 kimi-k2.5）
//   · 留 = 其余默认表（TABLE）外条目原样保留（app-auto / kimi-k2.5 等旧真实槽位上游仍可能可用）
//   · 归一 = 当前槽位名 / 当前显示名归一到真实显示名；旧数字下标与旧显示名不再映射
//
// 硬要求：
//   1. Magpie 的模型键 / id / name 必须是显示名，不能是内部槽位名 `main-auto`
//   2. `main-auto` 只允许作为上游 `apiId` / `api.id`
//   3. denylist 当前为空：kimi-k2.5 等默认表外条目不删除、不得静默改成其他模型
//   4. 当前 15 条（14 对话 + marvis-image）：auto / DeepSeek 4.1 系列（official/external/router）/
//      DeepSeek 4 pro（official/external）/ DeepSeek 4 flash（official/volcengine）/ DeepSeek 3.2 /
//      hy4 / hy4-flash / grounder-model / HY-Vision-2.0-instruct / qwen3-vision / marvis-image

import test from "node:test"
import assert from "node:assert/strict"

import {
  staticModels,
  providerModels,
  canonicalModelId,
  displayModelId,
  expectedServedModel,
  SERVED_BY_SLOT,
  MAIN_AUTO_ROUTES,
  UNAVAILABLE_MODEL_IDS,
  isUnavailableModel,
} from "../src/context.mjs"
import { mergeModels } from "../src/hooks/config.mjs"

const defaults = staticModels()
const defaultKeys = Object.keys(defaults).sort()

// ── 1. denylist 当前为空（0.5.6 移除 kimi-k2.5）：默认表外条目保留 ──

test("denylist 当前为空：UNAVAILABLE_MODEL_IDS 为空，mergeModels 保留 kimi-k2.5（对象形态）", () => {
  assert.deepEqual([...UNAVAILABLE_MODEL_IDS], [], "denylist 当前为空")
  assert.equal(isUnavailableModel("kimi-k2.5"), false, "kimi-k2.5 不再判为不可用")
  const user = {
    ...defaults,
    "kimi-k2.5": {
      id: "kimi-k2.5",
      name: "kimi-k2.5",
      apiId: "kimi-k2.5",
      limit: { context: 128_000, output: 32_000 },
      tool_call: true,
      reasoning: true,
    },
  }
  const merged = mergeModels(defaults, user)
  assert.ok(merged["kimi-k2.5"], "kimi-k2.5 作为默认表外旧条目保留")
  assert.equal(merged["kimi-k2.5"].id, "kimi-k2.5")
  assert.equal(merged["kimi-k2.5"].name, "kimi-k2.5")
  assert.equal(merged["kimi-k2.5"].apiId, "kimi-k2.5")
  assert.equal(merged["kimi-k2.5"].limit.context, 128_000)
  assert.deepEqual(Object.keys(merged).sort(), [...defaultKeys, "kimi-k2.5"].sort(), "输出键集合 = 默认表 + kimi-k2.5")
})

test("mergeModels 保留数组形态末尾的 kimi-k2.5", () => {
  const user = [...Object.values(defaults), { id: "kimi-k2.5", name: "kimi-k2.5", apiId: "kimi-k2.5" }]
  const merged = mergeModels(defaults, user)
  assert.ok(merged["kimi-k2.5"], "数组末尾的 kimi-k2.5 也保留")
  assert.deepEqual(Object.keys(merged).sort(), [...defaultKeys, "kimi-k2.5"].sort())
})

test("kimi-k2.5 不会被静默改写成 main-auto 或其他模型", () => {
  const user = { "kimi-k2.5": { id: "kimi-k2.5", name: "kimi-k2.5" } }
  const merged = mergeModels(defaults, user)
  assert.ok(merged["kimi-k2.5"], "kimi-k2.5 保留")
  assert.equal(merged["kimi-k2.5"].id, "kimi-k2.5")
  assert.equal(merged["kimi-k2.5"].name, "kimi-k2.5")
  assert.equal(merged["auto"].apiId, "main-auto")
  assert.deepEqual(Object.keys(merged).sort(), [...defaultKeys, "kimi-k2.5"].sort())
})

test("denylist 之外的手工槽位保留：TABLE 是展示目录，不是可用性全集", () => {
  const user = {
    "app-auto": {
      id: "app-auto",
      name: "app-auto",
      apiId: "app-auto",
      tool_call: true,
      reasoning: true,
      limit: { context: 1_000_000, output: 32_000 },
    },
  }
  const merged = mergeModels(defaults, user)
  assert.ok(merged["app-auto"], "不在 denylist 里的旧真实槽位不能删")
  assert.equal(merged["app-auto"].id, "app-auto", "原条目不能被改名成默认模型")
  assert.equal(merged["app-auto"].name, "app-auto")
  assert.equal(merged["app-auto"].limit.context, 1_000_000)
  assert.deepEqual(Object.keys(defaults).sort(), defaultKeys)
})

// ── 2. 当前 15 条模型表 / 显示名 / 槽位归一 ─────────────────────────

test("默认表 15 条，显示名与槽位对应正确", () => {
  assert.equal(defaultKeys.length, 15)
  assert.deepEqual(defaultKeys, [
    "HY-Vision-2.0-instruct",
    "auto",
    "deepseek-v3.2",
    "deepseek-v4-flash-official",
    "deepseek-v4-flash-volcengine",
    "deepseek-v4-pro-external",
    "deepseek-v4-pro-official",
    "deepseek-v4.1-flash-external",
    "deepseek-v4.1-flash-official",
    "deepseek-v4.1-flash-router",
    "grounder-model",
    "hy4",
    "hy4-flash",
    "marvis-image",
    "qwen3-vision",
  ])
  assert.equal(defaults["auto"].apiId, "main-auto")
  assert.equal(defaults["HY-Vision-2.0-instruct"].apiId, "hunyuan-turbos-vision")
  assert.equal(defaults["qwen3-vision"].apiId, "venus-vision-llm")
})

test("真实显示名保留：默认合并后 key、id、name 三者一致且是显示名", () => {
  const merged = mergeModels(defaults, {})
  for (const [key, model] of Object.entries(merged)) {
    assert.equal(model.id, key, `id 必须等于展示名（${key}）`)
    assert.equal(model.name, key, `name 必须等于展示名（${key}）`)
    assert.notEqual(key, "main-auto", "键不能是内部槽位名 main-auto")
    assert.notEqual(model.id, "main-auto", "id 不能是内部槽位名 main-auto")
    assert.notEqual(model.name, "main-auto", "name 不能是内部槽位名 main-auto")
  }
  assert.equal(merged["auto"].apiId, "main-auto", "apiId 才允许是上游槽位名 main-auto")
})

test("槽位名 main-auto 归一成显示名 auto，apiId 保留 main-auto，用户字段优先", () => {
  const user = {
    "main-auto": {
      id: "main-auto",
      name: "main-auto",
      limit: { context: 2_000_000 },
    },
  }
  const merged = mergeModels(defaults, user)
  assert.equal(merged["main-auto"], undefined, "不能以 main-auto 作为模型键")
  const model = merged["auto"]
  assert.ok(model, "main-auto 必须归一成 auto")
  assert.equal(model.id, "auto")
  assert.equal(model.name, "auto", "name 不能显示成槽位名 main-auto")
  assert.equal(model.apiId, "main-auto", "apiId 保留上游槽位名")
  assert.equal(model.limit.context, 2_000_000, "用户改过的 context 必须保留")
  assert.equal(typeof model.limit.output, "number", "用户没改的 output 不能被吃掉")
})

test("用户自定义 name 保留，不会被改回默认显示名", () => {
  const user = {
    "deepseek-v4.1-flash-external": {
      id: "deepseek-v4.1-flash-external",
      name: "我的 V4.1 Flash",
    },
  }
  const merged = mergeModels(defaults, user)
  assert.equal(merged["deepseek-v4.1-flash-external"].name, "我的 V4.1 Flash")
  assert.equal(merged["deepseek-v4.1-flash-external"].id, "deepseek-v4.1-flash-external")
})

// ── 3. staticModels() / providerModels() 可见面不含 main-auto ─────

test("staticModels() 可见 key/id/name 均不含 main-auto；apiId 可以是 main-auto", () => {
  const models = staticModels()
  for (const [key, model] of Object.entries(models)) {
    assert.notEqual(key, "main-auto")
    assert.notEqual(model.id, "main-auto")
    assert.notEqual(model.name, "main-auto")
  }
  assert.ok(
    Object.values(models).some((m) => m.apiId === "main-auto"),
    "apiId 允许是上游槽位名 main-auto",
  )
})

test("providerModels() 可见 key/id/name 均不含 main-auto；api.id 可以是 main-auto", () => {
  const models = providerModels()
  for (const [key, model] of Object.entries(models)) {
    assert.notEqual(key, "main-auto")
    assert.notEqual(model.id, "main-auto")
    assert.notEqual(model.name, "main-auto")
    assert.equal(model.id, model.name, "对外 id 与 name 都应是显示名")
  }
  assert.ok(
    Object.values(models).some((m) => m.api?.id === "main-auto"),
    "api.id 允许是上游槽位名 main-auto",
  )
})

// ── 4. 归一函数：新映射有，旧数字映射已删除 ──────────────────────

test("canonicalModelId / displayModelId 新映射与未知透传", () => {
  assert.equal(canonicalModelId("auto"), "main-auto")
  assert.equal(canonicalModelId("HY-Vision-2.0-instruct"), "hunyuan-turbos-vision")
  assert.equal(canonicalModelId("qwen3-vision"), "venus-vision-llm")
  assert.equal(canonicalModelId("0"), "0", "旧数字下标不再映射")
  assert.equal(canonicalModelId("deepseek-v4-1-flash-261017"), "deepseek-v4-1-flash-261017")
  assert.equal(displayModelId("main-auto"), "auto")
  assert.equal(displayModelId("hunyuan-turbos-vision"), "HY-Vision-2.0-instruct")
  assert.equal(displayModelId("venus-vision-llm"), "qwen3-vision")
})

test("mergeModels 不会把旧数字下标 key 归一成模型（无可用名字时丢弃）", () => {
  const user = {
    "0": { id: "0", name: "0", limit: { context: 123_456 } },
  }
  const merged = mergeModels(defaults, user)
  assert.equal(merged["0"], undefined)
  assert.equal(merged["auto"].limit.context, 1_000_000)
  assert.deepEqual(Object.keys(merged).sort(), defaultKeys)
})

// ── 推理挡位 ─────────────────────────────────────────────────────

test("带 reasoning 的 10 条模型声明 low/high/max 三挡；HY-Vision / qwen3-vision / deepseek-v3.2 / grounder-model 不声明", () => {
  const withVariants = [
    "auto",
    "deepseek-v4-flash-official",
    "deepseek-v4.1-flash-external",
    "deepseek-v4.1-flash-official",
    "deepseek-v4.1-flash-router",
    "deepseek-v4-flash-volcengine",
    "hy4",
    "hy4-flash",
    "deepseek-v4-pro-official",
    "deepseek-v4-pro-external",
  ]
  for (const name of withVariants) {
    const model = defaults[name]
    assert.ok(model, `缺少模型：${name}`)
    assert.deepEqual(Object.keys(model.variants).sort(), ["high", "low", "max"])
    for (const effort of ["low", "high", "max"]) {
      assert.equal(model.variants[effort].reasoningEffort, effort, `${name} 的 ${effort} 要映射到自身`)
    }
    assert.deepEqual(
      Object.keys(providerModels()[name].variants).sort(),
      ["high", "low", "max"],
      `${name} 在 provider.models 也要带 variants`,
    )
  }
  for (const name of ["HY-Vision-2.0-instruct", "qwen3-vision", "deepseek-v3.2", "grounder-model"]) {
    assert.equal(defaults[name].variants, undefined)
    assert.equal(providerModels()[name].variants, undefined)
  }
})

test("能力表：9 个 vision+tools+reasoning；volcengine 无 vision；HY-Vision 仅 vision；qwen3-vision vision+tools 无 reasoning；deepseek-v3.2 / grounder-model 纯文本", () => {
  for (const name of [
    "auto",
    "deepseek-v4-flash-official",
    "deepseek-v4.1-flash-external",
    "deepseek-v4.1-flash-official",
    "deepseek-v4.1-flash-router",
    "hy4",
    "hy4-flash",
    "deepseek-v4-pro-official",
    "deepseek-v4-pro-external",
  ]) {
    assert.equal(defaults[name].attachment, true, `${name} vision`)
    assert.equal(defaults[name].tool_call, true, `${name} tools`)
    assert.equal(defaults[name].reasoning, true, `${name} reasoning`)
  }
  const volcengine = defaults["deepseek-v4-flash-volcengine"]
  assert.equal(volcengine.attachment, false)
  assert.equal(volcengine.tool_call, true)
  assert.equal(volcengine.reasoning, true)
  assert.equal(volcengine.tool_call, true)
  assert.equal(volcengine.reasoning, true)
  const hyVision = defaults["HY-Vision-2.0-instruct"]
  assert.equal(hyVision.attachment, true)
  assert.equal(hyVision.tool_call, false)
  assert.equal(hyVision.reasoning, false)
  const qwen = defaults["qwen3-vision"]
  assert.equal(qwen.attachment, true)
  assert.equal(qwen.tool_call, true)
  assert.equal(qwen.reasoning, false)
  const v32 = defaults["deepseek-v3.2"]
  assert.equal(v32.attachment, false)
  assert.equal(v32.tool_call, false)
  assert.equal(v32.reasoning, false)
  const grounder = defaults["grounder-model"]
  assert.equal(grounder.attachment, false)
  assert.equal(grounder.tool_call, false)
  assert.equal(grounder.reasoning, false)
})

// ── 5. 探针的「应该服务哪个上游模型」 ─────────────────────────────

test("expectedServedModel：main-auto 动态返回 null，显式槽位返回槽位名，未知原样返回", () => {
  assert.equal(expectedServedModel("main-auto"), null)
  assert.equal(SERVED_BY_SLOT["main-auto"], null)
  assert.deepEqual([...MAIN_AUTO_ROUTES], ["deepseek-v4.1-flash-router", "deepseek-v4.1-flash-external", "server:290773"])
  assert.equal(expectedServedModel("deepseek-v4.1-flash-external"), "deepseek-v4.1-flash-external")
  assert.equal(expectedServedModel("hy4-flash"), "hy4-flash")
  assert.equal(expectedServedModel("hunyuan-turbos-vision"), "hunyuan-turbos-vision")
  assert.equal(expectedServedModel("venus-vision-llm"), "venus-vision-llm")
  assert.equal(expectedServedModel("not-a-slot"), "not-a-slot")
})
