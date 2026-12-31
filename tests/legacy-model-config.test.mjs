// tests/legacy-model-config.test.mjs —— 0.2.21 配置合并策略回归锁
//
// 背景：0.2.21 的 mergeModels 只保留能归一进 defaults（TABLE）的条目，
//   把所有 defaults 外的条目一律删除。但严格审核确认 app-auto / file-auto /
//   computer-auto / browser-auto 这些旧真实槽位**上游仍返回 200**，它们只是
//   不在对外展示目录里。无差别删除会误伤用户已有的可用槽位。
//
// 新规则（不可用 denylist + 其余保留）—— 不是「所有未知都无脑保留」：
//   · 只有 `isUnavailableModel`（context.mjs）明确判为不可用的条目被删除
//     （名单当前为空；历史上 `kimi-k2.5` 因 5104002 被拦，0.5.6 放开后实测上游仍 500/5104002，已移除）
//   · 候选值先 **trim** 再归一：手工配置里常见的 `"main-auto "` / `" kimi-k2.5"` 不能
//     因为首尾空白绕过归一；`isUnavailableModel` 对大小写不敏感
//   · 合并必须**幂等**：`mergeModels(defaults, mergeModels(defaults, user))` 与原结果一致
//     （否则第二次合并会把第一次留下的 `main-auto` 键再归一一次，用户看到模型漂移）
//   · 其余 defaults 外条目**原样保留**：键 / id / name 不改写成别的模型
//   · 能归一到 defaults 的（当前槽位名 `main-auto` / 当前显示名）仍归一成显示名，
//     apiId 保留上游槽位名；旧数字下标与旧显示名在 0.4.0 已删除，不再映射
//   · `staticModels()` / `providerModels()` 对外仍只有 15 个显示模型，
//     内部槽位名 `main-auto` 不得出现在 key / id / name
//   · 用户改过的字段优先，插件只补缺

import test from "node:test"
import assert from "node:assert/strict"

import {
  staticModels,
  providerModels,
  UNAVAILABLE_MODEL_IDS,
  isUnavailableModel,
} from "../src/context.mjs"
import { mergeModels } from "../src/hooks/config.mjs"

const defaults = staticModels()
const defaultKeys = Object.keys(defaults).sort()

/** 默认表外的额外槽位（TABLE 之外，上游可能仍可用）—— 0.5.0 起 app-auto 等已并入默认表 */
const LEGACY_REAL_SLOTS = ["legacy-slot-a", "legacy-slot-b", "legacy-slot-c", "legacy-slot-d"]

/** 造一条旧真实槽位的配置（形状与 staticModels 的条目一致） */
function legacyModel(slot, context = 1_000_000) {
  return {
    id: slot,
    apiId: slot,
    name: slot,
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },
    tool_call: true,
    reasoning: true,
    limit: { context, output: 32_000 },
  }
}

// ── 1. 旧真实槽位必须保留（对象形态）──────────────────────────────

test("对象形态：app-auto 保留，且键 / id / name 不被改名成其他模型", () => {
  const user = { ...defaults, "app-auto": legacyModel("app-auto") }
  const merged = mergeModels(defaults, user)

  assert.ok(merged["app-auto"], "app-auto 必须保留")
  assert.equal(merged["app-auto"].id, "app-auto", "id 不能被改写成默认模型")
  assert.equal(merged["app-auto"].name, "app-auto", "name 不能被改写成默认模型")
  assert.equal(merged["app-auto"].apiId, "app-auto", "apiId 保留上游槽位名")
  assert.equal(merged["app-auto"].limit.context, 1_000_000, "用户字段原样保留")
})

test("对象形态：默认表外的额外槽位都在，默认 15 条一条不少", () => {
  const user = Object.fromEntries(LEGACY_REAL_SLOTS.map((s) => [s, legacyModel(s)]))
  const merged = mergeModels(defaults, user)

  for (const slot of LEGACY_REAL_SLOTS) {
    assert.ok(merged[slot], `${slot} 必须保留`)
    assert.equal(merged[slot].id, slot)
    assert.equal(merged[slot].name, slot)
  }
  for (const key of defaultKeys) {
    assert.ok(merged[key], `默认模型 ${key} 不能被旧槽位挤掉`)
  }
  assert.deepEqual(
    Object.keys(merged).sort(),
    [...defaultKeys, ...LEGACY_REAL_SLOTS].sort(),
    "可见键集合 = 默认表 + 保留的额外槽位",
  )
})

// ── 2. 旧真实槽位必须保留（数组形态）──────────────────────────────

test("数组形态：末尾的额外槽位保留，不被丢弃", () => {
  const extra = "legacy-slot-x"
  const user = [...Object.values(defaults), legacyModel(extra)]
  const merged = mergeModels(defaults, user)

  assert.ok(merged[extra], "数组形态的额外槽位也必须保留")
  assert.equal(merged[extra].id, extra)
  assert.equal(merged[extra].apiId, extra)
  assert.deepEqual(
    Object.keys(merged).sort(),
    [...defaultKeys, extra].sort(),
  )
})

// ── 3. 不可用 denylist 当前为空（0.5.6 移除 kimi-k2.5）──────────────

test("denylist 当前为空：UNAVAILABLE_MODEL_IDS 为空，isUnavailableModel(\"kimi-k2.5\") 为 false", () => {
  assert.deepEqual([...UNAVAILABLE_MODEL_IDS], [], "denylist 当前为空")
  assert.equal(isUnavailableModel("kimi-k2.5"), false, "kimi-k2.5 已移出 denylist")
  assert.equal(isUnavailableModel("Kimi-K2.5 "), false, "大小写 / 空白变体同样不拦")
})

test("mergeModels 不再删除 kimi-k2.5（对象形态）：作为默认表外旧条目原样保留", () => {
  const user = { ...defaults, "kimi-k2.5": legacyModel("kimi-k2.5", 128_000) }
  const merged = mergeModels(defaults, user)

  assert.ok(merged["kimi-k2.5"], "kimi-k2.5 不再被 denylist 删除")
  assert.equal(merged["kimi-k2.5"].id, "kimi-k2.5")
  assert.equal(merged["kimi-k2.5"].name, "kimi-k2.5")
  assert.equal(merged["kimi-k2.5"].apiId, "kimi-k2.5")
  assert.equal(merged["kimi-k2.5"].limit.context, 128_000)
  assert.deepEqual(Object.keys(merged).sort(), [...defaultKeys, "kimi-k2.5"].sort())
})

test("mergeModels 不再删除 kimi-k2.5（数组形态）：末尾条目保留", () => {
  const user = [...Object.values(defaults), legacyModel("kimi-k2.5", 128_000)]
  const merged = mergeModels(defaults, user)

  assert.ok(merged["kimi-k2.5"])
  assert.deepEqual(Object.keys(merged).sort(), [...defaultKeys, "kimi-k2.5"].sort())
})

test("kimi-k2.5 不被改写成其他模型，并与额外旧槽位一起保留", () => {
  const [a, b] = LEGACY_REAL_SLOTS
  const user = {
    ...defaults,
    [a]: legacyModel(a),
    [b]: legacyModel(b),
    "kimi-k2.5": legacyModel("kimi-k2.5"),
  }
  const merged = mergeModels(defaults, user)
  assert.ok(merged[a])
  assert.ok(merged[b])
  assert.ok(merged["kimi-k2.5"], "kimi-k2.5 作为默认表外条目保留")
  assert.equal(merged["kimi-k2.5"].id, "kimi-k2.5")
  assert.equal(merged["kimi-k2.5"].name, "kimi-k2.5")
  assert.equal(merged["kimi-k2.5"].apiId, "kimi-k2.5")
  assert.deepEqual(
    Object.keys(merged).sort(),
    [...defaultKeys, a, b, "kimi-k2.5"].sort(),
  )
})

// ── 4. 旧数字下标 0..7 在 0.4.0 不再映射 ─────────────────────────

test("旧数字下标 0..7 不再映射：纯数字键被丢弃，默认 15 条仍补齐", () => {
  const list = Object.values(defaults)
  const user = Object.fromEntries(
    list.map((m, i) => [String(i), { id: String(i), name: String(i), limit: { context: 123_456 } }]),
  )
  const merged = mergeModels(defaults, user)

  assert.deepEqual(Object.keys(merged).filter((k) => /^\d+$/.test(k)), [], "输出不得残留纯数字键")
  assert.deepEqual(Object.keys(merged).sort(), defaultKeys)
  for (const key of defaultKeys) {
    assert.equal(merged[key].id, key, `${key} 的 id 必须是显示名`)
    assert.equal(merged[key].name, key, `${key} 的 name 必须是显示名`)
    assert.equal(merged[key].limit.context, defaults[key].limit.context, "旧数字键不能覆盖默认模型")
  }
  assert.equal(merged["auto"].apiId, "main-auto")
  assert.equal(merged["HY-Vision-2.0-instruct"].apiId, "hunyuan-turbos-vision")
})

test("数字键旧条目若带合法 apiId：按 apiId 归一到显示名，数字 name 回落显示名", () => {
  const user = Object.fromEntries(
    Object.values(defaults).map((m, i) => [String(i), { ...m, id: String(i), name: String(i) }]),
  )
  const merged = mergeModels(defaults, user)

  assert.deepEqual(Object.keys(merged).sort(), defaultKeys)
  for (const key of defaultKeys) {
    assert.equal(merged[key].id, key)
    assert.equal(merged[key].name, key, `${key} 的纯数字 name 不能保留`)
  }
  assert.equal(merged["auto"].apiId, "main-auto")
})

test("槽位名 main-auto 归一成显示名 auto，apiId 保留 main-auto", () => {
  const merged = mergeModels(defaults, {
    "main-auto": { id: "main-auto", name: "main-auto", limit: { context: 2_000_000 } },
  })
  assert.equal(merged["main-auto"], undefined, "不能以槽位名作模型键")
  const model = merged["auto"]
  assert.ok(model, "main-auto 必须归一成 auto")
  assert.equal(model.id, "auto")
  assert.equal(model.name, "auto", "name 不能显示成槽位名")
  assert.equal(model.apiId, "main-auto")
})

// ── 5. main-auto 的 key / id / name 不可见 ────────────────────────

test("mergeModels 输出里 main-auto 只允许出现在 apiId", () => {
  const user = {
    ...defaults,
    "app-auto": legacyModel("app-auto"),
    "main-auto": { id: "main-auto", name: "main-auto" },
  }
  const merged = mergeModels(defaults, user)
  for (const [key, model] of Object.entries(merged)) {
    assert.notEqual(key, "main-auto", "键不能是内部槽位名")
    assert.notEqual(model.id, "main-auto", "id 不能是内部槽位名")
    assert.notEqual(model.name, "main-auto", "name 不能是内部槽位名")
  }
  assert.equal(merged["auto"].apiId, "main-auto", "apiId 才允许是槽位名")
})

test("staticModels() / providerModels() 仍是 15 个真实显示模型且 main-auto 不可见", () => {
  const statics = staticModels()
  const providers = providerModels()
  assert.equal(Object.keys(statics).length, 15, "对外静态目录是 15 条")
  assert.equal(Object.keys(providers).length, 15, "provider 模型目录是 15 条")
  assert.deepEqual(Object.keys(statics).sort(), defaultKeys)

  for (const [key, model] of [...Object.entries(statics), ...Object.entries(providers)]) {
    assert.notEqual(key, "main-auto")
    assert.notEqual(model.id, "main-auto")
    assert.notEqual(model.name, "main-auto")
    assert.ok(LEGACY_REAL_SLOTS.includes(key) === false, "展示目录不包含旧真实槽位")
  }
  assert.ok(
    Object.values(statics).some((m) => m.apiId === "main-auto"),
    "apiId 允许是上游槽位名 main-auto",
  )
  assert.ok(
    Object.values(providers).some((m) => m.api?.id === "main-auto"),
    "api.id 允许是上游槽位名 main-auto",
  )
})

// ── 6. 用户字段优先 ──────────────────────────────────────────────

test("用户字段优先：保留条目的用户值不被默认值覆盖", () => {
  const user = {
    "app-auto": {
      ...legacyModel("app-auto"),
      limit: { context: 640_000, output: 16_000 },
      reasoning: false,
    },
  }
  const merged = mergeModels(defaults, user)
  assert.equal(merged["app-auto"].limit.context, 640_000)
  assert.equal(merged["app-auto"].limit.output, 16_000)
  assert.equal(merged["app-auto"].reasoning, false)
})

test("用户字段优先：默认条目的用户值保留，没改的字段被补缺", () => {
  const merged = mergeModels(defaults, {
    auto: {
      id: "auto",
      name: "我的 V4.1 Flash",
      limit: { context: 2_000_000 },
    },
  })
  const model = merged["auto"]
  assert.equal(model.name, "我的 V4.1 Flash", "自定义 name 保留")
  assert.equal(model.id, "auto")
  assert.equal(model.limit.context, 2_000_000)
  assert.equal(typeof model.limit.output, "number", "用户没改的 output 不能被吃掉")
  assert.equal(model.apiId, "main-auto")
})

test("自定义显示名只去掉首尾空白，不退回模型 id", () => {
  const merged = mergeModels(defaults, {
    hy3: { id: "hy3", name: "  我的模型  " },
  })
  assert.equal(merged.hy3.name, "我的模型")
  assert.equal(merged.hy3.id, "hy3")
})

// ── 7. 首尾空白：归一 + 不泄漏槽位名（F1）────────────────────────

/** 带首尾空白的候选写法：手工配置里最常见的形态 */
const PADDED_MAIN = ["main-auto ", " main-auto", "\tmain-auto\n", "main-auto\t"]

test("带首尾空白的 main-auto 归一成显示名 auto，不露出槽位名", () => {
  for (const key of PADDED_MAIN) {
    const merged = mergeModels(defaults, {
      [key]: { id: key, name: key, limit: { context: 2_000_000 } },
    })
    assert.equal(merged[key], undefined, `键 ${JSON.stringify(key)} 不能保留空白形态`)
    assert.equal(merged["main-auto"], undefined, "不能以 main-auto 作为模型键")
    assert.equal(merged["main-auto "], undefined)

    const model = merged["auto"]
    assert.ok(model, `${JSON.stringify(key)} 必须归一成显示名 auto`)
    assert.equal(model.id, "auto")
    assert.equal(model.name, "auto", "name 不能是 main-auto / 带空白")
    assert.equal(model.apiId, "main-auto", "apiId 才保留上游槽位名")
    assert.equal(model.limit.context, 2_000_000, "用户改过的 context 必须保留")
    assert.equal(typeof model.limit.output, "number", "用户没改的 output 不能被吃掉")
  }
})

test("二次合并幂等：带空白的主观配置不会在第二次合并里漂移", () => {
  const user = {
    "main-auto ": { id: "main-auto ", name: "main-auto ", limit: { context: 2_000_000 } },
    "app-auto ": legacyModel("app-auto "),
    "kimi-k2.5 ": legacyModel("kimi-k2.5 "),
  }
  const once = mergeModels(defaults, user)

  assert.equal(once["main-auto"], undefined, "一次合并后就不能残留 main-auto 键")
  assert.equal(once["main-auto "], undefined, "一次合并后就不能残留带空白的键")
  assert.ok(once["auto"], "main-auto 的空白变体必须已经归一到显示名 auto")
  assert.ok(once["app-auto"], "app-auto 的空白变体按 trim 后的键保留")
  assert.ok(once["kimi-k2.5"], "kimi-k2.5 的空白变体按 trim 后的键保留（名单为空，不再删除）")

  const twice = mergeModels(defaults, once)
  assert.deepEqual(twice, once, "第二次合并必须与第一次完全一致（不许键 / id / name 漂移）")

  const thrice = mergeModels(defaults, twice)
  assert.deepEqual(thrice, twice, "第三次合并同样稳定")
})

// ── 8. denylist 当前为空：空白 / 大小写变体都不再拦（F2）──────────

test("isUnavailableModel：名单为空时任何模型都不判为不可用（含 kimi-k2.5 变体与旧槽位）", () => {
  const variants = [
    "kimi-k2.5 ",
    " kimi-k2.5",
    "\tkimi-k2.5\n",
    "Kimi-K2.5",
    "KIMI-K2.5",
    "Kimi-K2.5 ",
  ]
  for (const model of [...variants, "", "app-auto", "file-auto", "main-auto", "auto", "deepseek-v4.1-flash-external", "HY-Vision-2.0-instruct", "0", "7"]) {
    assert.equal(isUnavailableModel(model), false, `${JSON.stringify(model)} 名单为空时不能被判为不可用`)
  }
})

test("kimi-k2.5 变体（对象形态）：不再删除，按 trim 后的键保留", () => {
  const variants = [
    "kimi-k2.5 ",
    " kimi-k2.5",
    "\tkimi-k2.5\n",
    "Kimi-K2.5",
    "KIMI-K2.5",
    "Kimi-K2.5 ",
  ]
  for (const key of variants) {
    const merged = mergeModels(defaults, { ...defaults, [key]: legacyModel(key) })
    const kimiKeys = Object.keys(merged).filter((k) => /kimi/i.test(k))
    assert.deepEqual(kimiKeys, [key.trim()], `${JSON.stringify(key)} 按 trim 后的键保留`)
    assert.deepEqual(Object.keys(merged).sort(), [...defaultKeys, key.trim()].sort(), `${JSON.stringify(key)} 不影响其余键`)
  }
})

test("kimi-k2.5 变体（数组形态）：不再删除，按 trim 后的键保留", () => {
  for (const variant of ["kimi-k2.5 ", "Kimi-K2.5", "\tKIMI-K2.5\n"]) {
    const user = [...Object.values(defaults), legacyModel(variant)]
    const merged = mergeModels(defaults, user)
    const kimiKeys = Object.keys(merged).filter((k) => /kimi/i.test(k))
    assert.deepEqual(kimiKeys, [variant.trim()], `${JSON.stringify(variant)} 按 trim 后的键保留`)
    assert.deepEqual(Object.keys(merged).sort(), [...defaultKeys, variant.trim()].sort())
  }
})
