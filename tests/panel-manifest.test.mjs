// tests/panel-manifest.test.mjs —— 设备凭证面板已移除
//
// 原先的「Marvis 设置」面板（panel/first-line.html）只提供「设备凭证（qimei36）」输入框，
// 已隐藏/移除；qimei36 改由 生成缓存 / 本地客户端 / 自动生成 提供。

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync, existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))

test("设备凭证面板已移除：magpie.panels 不再声明，panel/ 目录已删", () => {
  assert.equal(pkg.magpie?.panels, undefined, "不应再声明 magpie.panels")
  assert.equal(existsSync(join(ROOT, "panel")), false, "panel/ 目录应已删除")
})
