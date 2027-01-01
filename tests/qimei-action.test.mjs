// 卡片操作「生成机器凭证」按钮 + qimei 缓存读取的单元测试（不联网）

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { actionHook, cardActions, ACTION_GEN_QIMEI } from "../src/hooks/action.mjs"
import { usageHook } from "../src/hooks/usage.mjs"
import { qimei36Of, clearQimeiCache } from "../src/marvis/fingerprint.mjs"
process.env.MAGPIE_MARVIS_QIMEI_POOL_FILE = join(tmpdir(), `magpie-marvis-test-${process.pid}.qimei.pool.json`)

test("cardActions 只在 magpie.cardActions 为 true 时给出按钮", () => {
  assert.equal(cardActions(undefined), undefined)
  assert.equal(cardActions({}), undefined)
  assert.equal(cardActions({ magpie: {} }), undefined)
  const a = cardActions({ magpie: { cardActions: true } })
  assert.ok(Array.isArray(a) && a.length === 1)
  assert.equal(a[0].id, ACTION_GEN_QIMEI)
  assert.match(a[0].id, /^[a-z0-9_-]{1,40}$/)
  assert.ok(a[0].label.length <= 40)
})

test("actionHook：未知 id 抛错", async () => {
  const fn = actionHook({ generate: async () => ({ qimei36: "x" }) })
  await assert.rejects(() => fn(async () => ({}), "marvis", { id: "nope" }), /未知操作/)
})

test("actionHook：gen-qimei 生成并保存，qimei36Of 读到新值", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-qimei-"))
  const file = join(dir, "marvis-qimei36.json")
  const prevEnv = process.env.MARVIS_QIMEI36
  const prevFile = process.env.MAGPIE_MARVIS_QIMEI_FILE
  delete process.env.MARVIS_QIMEI36
  process.env.MAGPIE_MARVIS_QIMEI_FILE = file
  clearQimeiCache()
  try {
    const q = "0123456789abcdef0123456789abcdef1234"
    let called = 0
    const fn = actionHook({
      generate: async (cfg, opts) => {
        called += 1
        return { qimei36: q, preset: opts.preset, mac: "aabbccddeeff" }
      },
    })
    const res = await fn(async () => ({ access: "x" }), "marvis", { id: ACTION_GEN_QIMEI })
    assert.equal(called, 1)
    assert.ok(res.message.includes(q))
    assert.ok(res.message.length <= 300)
    assert.equal(qimei36Of(), q)
  } finally {
    if (prevEnv === undefined) delete process.env.MARVIS_QIMEI36
    else process.env.MARVIS_QIMEI36 = prevEnv
    if (prevFile === undefined) delete process.env.MAGPIE_MARVIS_QIMEI_FILE
    else process.env.MAGPIE_MARVIS_QIMEI_FILE = prevFile
    clearQimeiCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("usageHook：未登录时也带 actions（仅 cardActions 为真时）", async () => {
  const r = await usageHook({ magpie: { cardActions: true } })(async () => ({ access: "", metadata: {} }))
  assert.equal(r.error, "尚未登录 Marvis")
  assert.ok(Array.isArray(r.actions) && r.actions[0].id === ACTION_GEN_QIMEI)
  const r2 = await usageHook({})(async () => ({ access: "", metadata: {} }))
  assert.equal(r2.actions, undefined)
})
