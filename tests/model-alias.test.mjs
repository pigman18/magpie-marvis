process.env.MARVIS_REQ_GATE_DISABLE = "1"
// tests/model-alias.test.mjs —— 0.4.0 模型 ID 归一（显示名 ↔ 槽位，不再有旧别名）
//
// 旧 numeric 下标 `"0"…"7"` 与旧显示名别名已按 0.4.0 删除：
// 只认当前 15 条（14 对话 + marvis-image）槽位的槽位名与显示名，未知 ID 原样返回。

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { canonicalModelId, displayModelId, DISPLAY_BY_SLOT } from "../src/context.mjs"

test("当前显示名归一到槽位；槽位名与未知 ID 原样返回", () => {
  assert.equal(canonicalModelId("auto"), "main-auto")
  assert.equal(canonicalModelId("HY-Vision-2.0-instruct"), "hunyuan-turbos-vision")
  assert.equal(canonicalModelId("qwen3-vision"), "venus-vision-llm")
  assert.equal(canonicalModelId("deepseek-v4.1-flash-external"), "deepseek-v4.1-flash-external")
  assert.equal(canonicalModelId("main-auto"), "main-auto")
  assert.equal(canonicalModelId("not-a-model"), "not-a-model")
  assert.equal(canonicalModelId(undefined), "")
})

test("旧数字下标与旧显示名不再映射（0.4.0 breaking）", () => {
  assert.equal(canonicalModelId("0"), "0")
  assert.equal(canonicalModelId("7"), "7")
  assert.equal(canonicalModelId("deepseek-v4-1-flash-261017"), "deepseek-v4-1-flash-261017")
  assert.equal(canonicalModelId("deepseek-v4-pro-202606"), "deepseek-v4-pro-202606")
  assert.equal(canonicalModelId("deepseek-v4-pro-external"), "deepseek-v4-pro-external")
  assert.equal(canonicalModelId("hy3-preview-agent"), "hy3-preview-agent")
})

test("槽位 → 显示名映射", () => {
  assert.equal(displayModelId("main-auto"), "auto")
  assert.equal(displayModelId("hunyuan-turbos-vision"), "HY-Vision-2.0-instruct")
  assert.equal(displayModelId("venus-vision-llm"), "qwen3-vision")
  assert.equal(displayModelId("hy4"), "hy4")
  assert.equal(displayModelId("unknown"), "unknown")
  assert.equal(Object.keys(DISPLAY_BY_SLOT).length, 15)
})

test("loader 确实调用了归一函数（显示名必须归一成槽位）", () => {
  const source = readFileSync(new URL("../src/hooks/loader.mjs", import.meta.url), "utf8")
  assert.match(source, /canonicalModelId/)
  assert.match(source, /json\.model = canonical/)
})

test("模型显示名必须是纯 ASCII —— 非 ASCII 会让部分客户端（Copilot）在回复阶段卡死", () => {
  // issue #15：显示名带全角括号与空格时，VS Code Copilot 选它会一直停在回复中，DSH 下正常。
  for (const [slot, name] of Object.entries(DISPLAY_BY_SLOT)) {
    assert.match(name, /^[\x20-\x7e]+$/, `槽位 ${slot} 的显示名含非 ASCII 字符：${name}`)
  }
})
