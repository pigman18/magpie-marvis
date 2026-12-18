// tests/cooldown.test.mjs —— 设备级 4100404 冷却（src/marvis/cooldown.mjs）离线单测
//
// 全部使用独立临时目录里的状态文件，不碰真实系统临时目录里的 magpie-marvis-cooldown.json。

import test, { after, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const COOLDOWN_DIR = mkdtempSync(join(tmpdir(), "magpie-marvis-cooldown-unit-"))
const COOLDOWN_FILE = join(COOLDOWN_DIR, "cooldown.json")
process.env.MARVIS_COOLDOWN_FILE = COOLDOWN_FILE
delete process.env.MARVIS_COOLDOWN_DISABLE

const {
  DEFAULT_RISK_COOLDOWN_MS,
  MAX_RISK_COOLDOWN_MS,
  deviceCooldownKey,
  riskCooldownRemainingMs,
  recordRiskBlock,
  clearRiskCooldown,
  resetCooldownState,
} = await import("../src/marvis/cooldown.mjs")

beforeEach(() => {
  delete process.env.MARVIS_COOLDOWN_DISABLE
  process.env.MARVIS_COOLDOWN_FILE = COOLDOWN_FILE
  resetCooldownState()
})

after(() => {
  rmSync(COOLDOWN_DIR, { recursive: true, force: true })
})

test("常量：首轮 10 分钟，封顶 2 小时", () => {
  assert.equal(DEFAULT_RISK_COOLDOWN_MS, 10 * 60_000)
  assert.equal(MAX_RISK_COOLDOWN_MS, 2 * 60 * 60_000)
})

test("冷却键：优先 guid，其次 qimei36，都空时 device:unknown", () => {
  assert.equal(deviceCooldownKey("g-1", "q-1"), "device:g-1")
  assert.equal(deviceCooldownKey("  g-2  ", ""), "device:g-2")
  assert.equal(deviceCooldownKey("", "q-2"), "qimei:q-2")
  assert.equal(deviceCooldownKey(undefined, undefined), "device:unknown")
  assert.equal(deviceCooldownKey("   ", "  "), "device:unknown")
})

test("同一 guid 的所有账号共享冷却；不同 guid / 不同 qimei 互不影响", () => {
  const t = 1_800_000_000_000
  recordRiskBlock("guid-shared", "", t)
  assert.equal(riskCooldownRemainingMs("guid-shared", "", t), DEFAULT_RISK_COOLDOWN_MS)
  assert.equal(riskCooldownRemainingMs("guid-shared", "another-qimei", t), DEFAULT_RISK_COOLDOWN_MS)
  assert.equal(riskCooldownRemainingMs("guid-other", "", t), 0)

  // guid 为空时按 qimei36 共享
  recordRiskBlock("", "qimei-shared", t)
  assert.equal(riskCooldownRemainingMs("", "qimei-shared", t), DEFAULT_RISK_COOLDOWN_MS)
  assert.equal(riskCooldownRemainingMs("", "qimei-other", t), 0)

  // 都为空归到 device:unknown
  recordRiskBlock("", "", t)
  assert.equal(riskCooldownRemainingMs("", "", t), DEFAULT_RISK_COOLDOWN_MS)
  assert.equal(deviceCooldownKey("", ""), "device:unknown")
})

test("首次记录 10 分钟；同一设备连续触发 20 / 40 / 80 / 120，封顶 120", () => {
  const g = "guid-backoff"
  let now = 1_800_000_000_000

  const first = recordRiskBlock(g, "", now)
  assert.equal(first.remainingMs, 10 * 60_000)
  assert.equal(first.until, now + 10 * 60_000)
  assert.equal(riskCooldownRemainingMs(g, "", now), 10 * 60_000)
  assert.equal(riskCooldownRemainingMs(g, "", now + 10 * 60_000 - 1), 1)

  now = first.until + 1
  for (const minutes of [20, 40, 80, 120, 120]) {
    // 每次都在上一轮冷却结束后触发（仍在 until + MAX 保留窗口内）
    const r = recordRiskBlock(g, "", now)
    assert.equal(r.remainingMs, minutes * 60_000, `退避应为 ${minutes} 分钟`)
    now = r.until + 1
  }
})

test("同一轮冷却期内再次触发（并发首波）不升级、不延长", () => {
  const g = "guid-concurrent"
  const t = 1_800_000_000_000
  const first = recordRiskBlock(g, "", t)
  assert.equal(first.rounds, 1)
  assert.equal(first.persisted, true)

  // 冷却进行中（t + 1 分钟）再次记录：仍是首轮、到期时间不变
  const again = recordRiskBlock(g, "", t + 60_000)
  assert.equal(again.rounds, 1, "冷却期内重复触发不得升级轮次")
  assert.equal(again.until, first.until, "冷却期内重复触发不得延长冷却")
  assert.equal(again.remainingMs, 9 * 60_000)
  assert.equal(riskCooldownRemainingMs(g, "", t + 60_000), 9 * 60_000)
})

test("查询已过保留窗口的键时顺带清理其他过期条目", () => {
  const t = 1_900_000_000_000
  recordRiskBlock("guid-old-a", "", t)
  recordRiskBlock("guid-old-b", "", t)
  const later = t + 10 * 60_000 + MAX_RISK_COOLDOWN_MS + 1
  assert.equal(riskCooldownRemainingMs("guid-old-a", "", later), 0)
  const state = JSON.parse(readFileSync(COOLDOWN_FILE, "utf8"))
  assert.deepEqual(Object.keys(state.devices), [], "同文件里其他过期条目也应被清理")
})

test("到期后 remaining 为 0 但轮次保留；until + MAX 之后键被清理、重新从 10 分钟起算", () => {
  const g = "guid-retain"
  const t = 1_900_000_000_000
  const r1 = recordRiskBlock(g, "", t)
  const until1 = r1.until

  // 冷却已到期：remaining 0，但还没过保留窗口
  assert.equal(riskCooldownRemainingMs(g, "", until1 + 1), 0)
  assert.equal(riskCooldownRemainingMs(g, "", until1 + MAX_RISK_COOLDOWN_MS - 1), 0)

  // 保留窗口内再次触发：轮次还在，翻倍到 20 分钟
  const r2 = recordRiskBlock(g, "", until1 + 60_000)
  assert.equal(r2.remainingMs, 20 * 60_000)
  assert.equal(r2.rounds, 2)

  // 到期后、清理边界之前读：remaining 0 且键仍在（轮次保留）
  const cleanupAt = r2.until + MAX_RISK_COOLDOWN_MS
  assert.equal(riskCooldownRemainingMs(g, "", cleanupAt - 1), 0)
  const beforeCleanup = JSON.parse(readFileSync(COOLDOWN_FILE, "utf8"))
  assert.ok(beforeCleanup.devices[deviceCooldownKey(g, "")], "清理边界前键应保留")

  // 到达 until + MAX：清理键
  assert.equal(riskCooldownRemainingMs(g, "", cleanupAt), 0)
  const afterCleanup = JSON.parse(readFileSync(COOLDOWN_FILE, "utf8"))
  assert.equal(afterCleanup.devices[deviceCooldownKey(g, "")], undefined, "until + MAX 后键应被清理")

  // 清理后再次触发：退避轮次重新从 10 分钟起算
  const r3 = recordRiskBlock(g, "", cleanupAt)
  assert.equal(r3.remainingMs, 10 * 60_000)
  assert.equal(r3.rounds, 1)
})

test("clearRiskCooldown 删除键并归零退避轮次；对不存在的键安全", () => {
  const g = "guid-clear"
  const t = 2_000_000_000_000
  recordRiskBlock(g, "", t)
  recordRiskBlock(g, "", t + 10 * 60_000 + 1)
  assert.equal(riskCooldownRemainingMs(g, "", t + 10 * 60_000 + 2), 20 * 60_000 - 1, "先确认已进入第二轮")

  clearRiskCooldown(g, "")
  assert.equal(riskCooldownRemainingMs(g, "", t + 10 * 60_000 + 2), 0)
  const next = recordRiskBlock(g, "", t + 10 * 60_000 + 2)
  assert.equal(next.remainingMs, 10 * 60_000, "clear 后轮次归零，下一次从 10 分钟起算")
  assert.doesNotThrow(() => clearRiskCooldown("guid-never-recorded", ""))
})

test("文件缺失 / 内容损坏 / 写入失败都安全降级，不抛错", () => {
  // 文件缺失 → 无冷却
  assert.equal(riskCooldownRemainingMs("guid-x", ""), 0)

  // 内容损坏 → 视为无冷却；之后记录可重写出合法状态
  writeFileSync(COOLDOWN_FILE, "{not-valid-json", "utf8")
  assert.equal(riskCooldownRemainingMs("guid-x", ""), 0)
  const rec = recordRiskBlock("guid-x", "", 1_700_000_000_000)
  assert.equal(rec.remainingMs, 10 * 60_000)
  assert.ok(JSON.parse(readFileSync(COOLDOWN_FILE, "utf8")).devices[deviceCooldownKey("guid-x", "")])

  // devices 里的坏条目被忽略；危险键（__proto__ 等）被跳过，不污染原型。
  // 注意：对象字面量里的 __proto__ 不会成为自有键，必须喂原始 JSON 文本才算数。
  writeFileSync(
    COOLDOWN_FILE,
    '{"version":1,"devices":{"bad":"oops","worse":{"rounds":0,"until":0},' +
      '"__proto__":{"rounds":1,"until":9999999999999},' +
      '"constructor":{"rounds":1,"until":9999999999999}}}',
    "utf8",
  )
  assert.equal(riskCooldownRemainingMs("bad", ""), 0)
  assert.equal(riskCooldownRemainingMs("worse", ""), 0)
  assert.equal(riskCooldownRemainingMs("__proto__", ""), 0)
  assert.equal(riskCooldownRemainingMs("constructor", ""), 0)
  assert.equal(({}).rounds, undefined, "不得污染 Object.prototype")

  // 路径本身是目录（写失败）：不抛错，读视为无冷却；返回值标明未持久化
  process.env.MARVIS_COOLDOWN_FILE = COOLDOWN_DIR
  try {
    assert.equal(riskCooldownRemainingMs("guid-dir", ""), 0)
    assert.doesNotThrow(() => {
      const r = recordRiskBlock("guid-dir", "", 1_700_000_000_000)
      assert.equal(r.remainingMs, 10 * 60_000)
      assert.equal(r.persisted, false, "写不进状态文件时必须标明未持久化")
    })
    assert.doesNotThrow(() => clearRiskCooldown("guid-dir", ""))
    assert.doesNotThrow(() => resetCooldownState())
    assert.equal(riskCooldownRemainingMs("guid-dir", ""), 0)
  } finally {
    process.env.MARVIS_COOLDOWN_FILE = COOLDOWN_FILE
  }
})

test("MARVIS_COOLDOWN_DISABLE=1：全部判定放行、不写状态文件", () => {
  const g = "guid-disabled"
  resetCooldownState()
  process.env.MARVIS_COOLDOWN_DISABLE = "1"
  try {
    const r = recordRiskBlock(g, "", 1_700_000_000_000)
    assert.equal(r.disabled, true)
    assert.equal(r.remainingMs, 0)
    assert.equal(riskCooldownRemainingMs(g, "", 1_700_000_000_000), 0)
    assert.doesNotThrow(() => clearRiskCooldown(g, ""))
    assert.equal(existsSync(COOLDOWN_FILE), false, "禁用时不能写状态文件")
  } finally {
    delete process.env.MARVIS_COOLDOWN_DISABLE
  }
})
