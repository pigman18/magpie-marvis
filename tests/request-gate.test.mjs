// tests/request-gate.test.mjs —— 每设备请求闸门（并发锁 + 短窗口限流）离线锁
//
// 用很短的窗口/超时跑真实定时器，避免引入 fake timer；所有测试不触网。

import test from "node:test"
import assert from "node:assert/strict"
import { setTimeout as sleep } from "node:timers/promises"

import {
  createRequestGate,
  GateDrainedError,
  GateTimeoutError,
} from "../src/marvis/request-gate.mjs"

test("5 秒窗口风格：前 2 个立即并发，第 3 个等窗口过期后才启动", async () => {
  const gate = createRequestGate({ burst: 2, windowMs: 120, maxInflight: 2, maxWaitMs: 2000 })
  const t0 = Date.now()
  const r1 = await gate.acquire("dev-a")
  const r2 = await gate.acquire("dev-a")
  // 前两个已出网后立即释放并发槽（模拟收到响应头），只留下窗口计数
  r1()
  r2()
  let thirdAt = 0
  const p3 = gate.acquire("dev-a").then((release) => {
    thirdAt = Date.now()
    return release
  })
  await sleep(40)
  assert.equal(thirdAt, 0, "窗口内的第 3 个请求必须排队")
  const r3 = await p3
  assert.ok(thirdAt - t0 >= 80, `第 3 个至少等窗口大部分时间，实际 ${thirdAt - t0}ms`)
  r3()
  gate.reset()
})

test("并发锁：在途上限 2，释放一个才放行下一个（窗口够大时不限速）", async () => {
  const gate = createRequestGate({ burst: 10, windowMs: 5000, maxInflight: 2, maxWaitMs: 2000 })
  const r1 = await gate.acquire("dev-b")
  const r2 = await gate.acquire("dev-b")
  let third = null
  const p3 = gate.acquire("dev-b").then((release) => {
    third = release
    return release
  })
  await sleep(30)
  assert.equal(third, null, "已满 2 个在途时第 3 个不能启动")
  r1()
  const r3 = await p3
  assert.ok(third, "释放后第 3 个应被放行")
  r2()
  r3()
  gate.reset()
})

test("按设备隔离：不同 guid 各自有并发额度", async () => {
  const gate = createRequestGate({ burst: 1, windowMs: 5000, maxInflight: 1, maxWaitMs: 2000 })
  const a = await gate.acquire("dev-a")
  const b = await gate.acquire("dev-b")
  assert.equal(typeof a, "function")
  assert.equal(typeof b, "function")
  a()
  b()
  gate.reset()
})

test("drain：4100404 时清空等待队列，在途请求不受影响", async () => {
  const gate = createRequestGate({ burst: 1, windowMs: 5000, maxInflight: 1, maxWaitMs: 2000 })
  const active = await gate.acquire("dev-c")
  const waiting = gate.acquire("dev-c")
  gate.drain("dev-c")
  await assert.rejects(waiting, (err) => err instanceof GateDrainedError)
  active()
  gate.reset()
})

test("等待超时：队列等太久抛 GateTimeoutError", async () => {
  const gate = createRequestGate({ burst: 1, windowMs: 5000, maxInflight: 1, maxWaitMs: 60 })
  const active = await gate.acquire("dev-d")
  const waiting = gate.acquire("dev-d")
  await assert.rejects(waiting, (err) => err instanceof GateTimeoutError)
  active()
  gate.reset()
})

test("MARVIS_REQ_GATE=off 或 disabled 选项直接放行", async () => {
  const saved = process.env.MARVIS_REQ_GATE
  process.env.MARVIS_REQ_GATE = "off"
  try {
    const gate = createRequestGate({ burst: 1, windowMs: 5000, maxInflight: 1 })
    const r1 = await gate.acquire("dev-e")
    const r2 = await gate.acquire("dev-e")
    r1()
    r2()
    gate.reset()
  } finally {
    if (saved === undefined) delete process.env.MARVIS_REQ_GATE
    else process.env.MARVIS_REQ_GATE = saved
  }
  const gate = createRequestGate({ disabled: true, burst: 1, windowMs: 5000, maxInflight: 1 })
  const r1 = await gate.acquire("dev-f")
  r1()
  gate.reset()
})
