// qimei 设备画像预设（JSON）的结构校验：不联网，只验证配置完整、机型多样且能构造 payload。

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { PRESETS, PRESET_NAMES, buildDeviceFields } from "../src/marvis/qimei-fullfake.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const PRESETS_FILE = join(HERE, "..", "src", "marvis", "qimei-presets.json")
const REQUIRED = [
  "vendor", "model", "cpuDesc", "cpuModel", "cpuSig",
  "diskModel", "diskSn", "nicName", "oui", "boardSn",
  "gpu", "gpupci", "biosDate", "biosDay", "user", "ip",
]

test("预设 JSON 至少覆盖 28 个机型，字段完整且机型/序列号不重复", () => {
  const doc = JSON.parse(readFileSync(PRESETS_FILE, "utf8"))
  assert.equal(doc.schema, 1)
  const presets = doc.presets ?? doc
  const names = Object.keys(presets)
  assert.ok(names.length >= 28, `presets=${names.length}`)
  assert.equal(names.length, PRESET_NAMES.length)
  assert.deepEqual(new Set(names), new Set(PRESET_NAMES))

  for (const [name, preset] of Object.entries(presets)) {
    for (const key of REQUIRED) {
      assert.equal(typeof preset[key], "string", `${name}.${key} 应为字符串`)
      assert.ok(preset[key].trim(), `${name}.${key} 不能为空`)
    }
    assert.match(preset.cpuSig, /^[0-9A-F]{16}$/i, `${name}.cpuSig`)
    assert.match(preset.oui, /^[0-9a-f]{6}$/i, `${name}.oui`)
    assert.match(preset.biosDay, /^\d{2}\/\d{2}\/\d{4}$/, `${name}.biosDay`)
  }

  const models = Object.values(presets).map((p) => p.model)
  const boards = Object.values(presets).map((p) => p.boardSn)
  const disks = Object.values(presets).map((p) => p.diskSn)
  assert.equal(new Set(models).size, names.length, "model 必须唯一")
  assert.equal(new Set(boards).size, names.length, "boardSn 必须唯一")
  assert.equal(new Set(disks).size, names.length, "diskSn 必须唯一")

  const vendors = new Set(Object.values(presets).map((p) => p.vendor))
  for (const vendor of ["LENOVO", "Dell Inc.", "HP", "ASUS", "Acer"]) {
    assert.ok(vendors.has(vendor), `缺少厂商 ${vendor}`)
  }
})

test("每个预设都能构造完整设备画像，且使用该预设的厂商/机型", () => {
  for (const name of PRESET_NAMES) {
    const { fields, preset } = buildDeviceFields(name)
    assert.equal(preset, name)
    assert.equal(Object.keys(fields).length, 48)
    assert.equal(fields[11].toString("utf8"), PRESETS[name].vendor)
    assert.equal(fields[12].toString("utf8"), PRESETS[name].model)
    assert.equal(fields[24].toString("utf8"), PRESETS[name].cpuModel)
    assert.equal(fields[25].toString("utf8"), PRESETS[name].cpuSig)
  }
})
