// tests/served-meta.test.mjs —— 响应头观测解析（大小写不敏感）离线锁

import test from "node:test"
import assert from "node:assert/strict"
import { parseServedMeta, hasServedMeta, formatServedMeta } from "../src/marvis/served.mjs"

const FULL = {
  "Marvis-Actual-Model": "deepseek-v4.1-flash-external",
  "marvis-model-level": "2",
  "MARVIS-ROUTED-MODEL": "deepseek-v4.1-flash-external",
  "Marvis-Routed": "1",
  "Marvis-Experiment-Id": "exp-42",
}

test("parseServedMeta 解析 Headers / 普通对象 / 数组，字段大小写不敏感", () => {
  const fromHeaders = parseServedMeta(new Headers(FULL))
  const fromObject = parseServedMeta(FULL)
  const fromArray = parseServedMeta(Object.entries(FULL))
  const expected = {
    actualModel: "deepseek-v4.1-flash-external",
    modelLevel: "2",
    routedModel: "deepseek-v4.1-flash-external",
    routed: "1",
    experimentId: "exp-42",
  }
  assert.deepEqual(fromHeaders, expected)
  assert.deepEqual(fromObject, expected)
  assert.deepEqual(fromArray, expected)
})

test("缺失头返回空串，不误抓其它头 / 不泄露其它头", () => {
  const meta = parseServedMeta({
    "content-type": "application/json",
    "x-secret": "should-not-appear",
  })
  assert.deepEqual(meta, {
    actualModel: "",
    modelLevel: "",
    routedModel: "",
    routed: "",
    experimentId: "",
  })
  assert.equal(hasServedMeta(meta), false)
  assert.equal(formatServedMeta(meta), "")
  assert.equal(hasServedMeta(null), false)
  assert.equal(parseServedMeta(null).actualModel, "")
})

test("formatServedMeta 只输出五个模型字段", () => {
  const meta = parseServedMeta({ ...FULL, "x-secret": "mv_secret_token" })
  const text = formatServedMeta(meta)
  assert.equal(
    text,
    "actual=deepseek-v4.1-flash-external routedModel=deepseek-v4.1-flash-external routed=1 level=2 experiment=exp-42",
  )
  assert.equal(text.includes("mv_secret_token"), false)
  assert.equal(hasServedMeta(parseServedMeta({ "Marvis-Routed": "1" })), true)
})
