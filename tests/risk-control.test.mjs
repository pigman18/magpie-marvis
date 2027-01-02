// 设备级请求闸门（纯逻辑，不联网）

import test from "node:test"
import assert from "node:assert/strict"

import { createRequestGate, gateConfig } from "../src/marvis/request-gate.mjs"

test("gateConfig：默认 2 并发 / 5 秒 2 次，环境变量可覆盖", () => {
  const cfg = gateConfig()
  assert.equal(cfg.maxConcurrent, 2)
  assert.equal(cfg.windowMs, 5_000)
  assert.equal(cfg.maxStarts, 2)
  assert.equal(cfg.waitMs, 10_000)
})

test("闸门：同一设备最多 2 并发 + 5 秒 2 个发起点，后续 FIFO 排队", async () => {
  const gate = createRequestGate({ maxConcurrent: 2, windowMs: 300, maxStarts: 2, waitMs: 2_000 })
  const order = []
  const run = async (n) => {
    await gate.acquire("dev-a")
    order.push(`start:${n}`)
    await new Promise((r) => setTimeout(r, 20))
    order.push(`end:${n}`)
    gate.release("dev-a")
  }
  await Promise.all([run(1), run(2), run(3)])
  assert.equal(order.filter((x) => x.startsWith("start:")).length, 3)
  assert.deepEqual(order.slice(4), ["start:3", "end:3"], "第 3 个请求须等窗口过去后才发车")
})

test("闸门：不同设备互不阻塞", async () => {
  const gate = createRequestGate({ maxConcurrent: 2, windowMs: 5_000, maxStarts: 2, waitMs: 2_000 })
  const order = []
  const run = async (key, n) => {
    await gate.acquire(key)
    order.push(`start:${n}`)
    await new Promise((r) => setTimeout(r, 30))
    order.push(`end:${n}`)
    gate.release(key)
  }
  await Promise.all([run("dev-a", 1), run("dev-a", 2), run("dev-b", 3), run("dev-b", 4)])
  assert.ok(order.indexOf("start:3") < order.indexOf("end:1"), "另一台设备应立刻发车")
})

test("闸门：等待超时返回错误且不泄漏许可", async () => {
  const gate = createRequestGate({ maxConcurrent: 1, windowMs: 5_000, maxStarts: 2, waitMs: 80 })
  await gate.acquire("dev-a")
  await assert.rejects(() => gate.acquire("dev-a"), /等待超时/)
  gate.release("dev-a")
  await gate.acquire("dev-a")
  gate.release("dev-a")
})
