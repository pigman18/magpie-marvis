// tests/request-identity.test.mjs —— 0.4.0 请求形状的离线锁
//
// 对齐 Marvis 1.60.3800.x 客户端：
//   scene=agent_chat、busInfo 七段、MarvisExt 11 键（+可选 subScene，在 isIoa 前）、
//   不含 originOpenID、login-type 恒 6；Marvis-Model-Level 默认不发（仅显式给值时带），
//   Marvis-Experiment-Id 有值才带。
// 全部离线字符串断言；不加载 native、不发网络请求。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// 必须在 import 协议模块之前设置：fingerprint 在模块加载时解析 NATIVE_DIR
process.env.MARVIS_USKEY_MODE = "offline"
process.env.MARVIS_NATIVE_DIR = "Z:\\__no_such_marvis_native__"
process.env.MARVIS_QIMEI36 = "0123456789abcdef0123456789abcdef0123"
process.env.MAGPIE_MARVIS_QIMEI_FILE = join(tmpdir(), `magpie-marvis-test-${process.pid}.qimei.json`)
process.env.MAGPIE_MARVIS_QIMEI_POOL_FILE = join(tmpdir(), `magpie-marvis-test-${process.pid}.qimei.pool.json`)
process.env.MARVIS_CLIENT_VERSION = "1.60.3800.870"
process.env.MARVIS_PLATFORM_VERSION = "1.60.3800.92"
for (const key of [
  "MARVIS_OS_VERSION",
  "MARVIS_CLIENT_PLATFORM",
  "MARVIS_TASK_TYPE",
  "MARVIS_REQ_SCENE",
  "MARVIS_IS_IOA",
  "MARVIS_SUB_SCENE",
  "MARVIS_AGENT_TAG",
  "MARVIS_SCENE",
  "MARVIS_LOGIN_TYPE",
  "MARVIS_MODEL_LEVEL",
  "MARVIS_EXPERIMENT_ID",
  "MARVIS_ALLOW_RANDOM_USKEY",
]) {
  delete process.env[key]
}

const { requestIdentity, llmHeaders } = await import("../src/marvis/protocol.mjs")
const {
  clientVersion,
  clientPlatformVersion,
  osVersion,
  DEFAULT_AGENT_VERSION,
  DEFAULT_PLATFORM_VERSION,
  DEFAULT_OS_VERSION,
} = await import("../src/marvis/fingerprint.mjs")

const acct = Object.freeze({
  openid: "o_test",
  accessToken: "mv_test",
  guid: "a".repeat(32),
  loginType: "1",
})

test("requestIdentity 按固定顺序拼出 7 段 bus_info，scene=agent_chat", () => {
  const id = requestIdentity(acct, { model: "main-auto" })
  const parts = id.busInfo.split("&")
  assert.equal(parts.length, 7)
  assert.match(parts[0], /^marvisAgentTag=main$/)
  assert.match(parts[1], /^marvisConversationID=conv_[0-9a-f]{32}$/)
  assert.match(parts[2], /^marvisResponseID=resp_[0-9a-f]{32}$/)
  assert.match(parts[3], /^marvisScene=agent_chat$/)
  assert.match(parts[4], /^model=main-auto$/)
  assert.match(parts[5], /^nonce=[0-9a-f-]{36}$/)
  assert.match(parts[6], /^originOpenID=o_test$/)
  assert.equal(id.loginType, "6", "聊天请求 login_type 恒 6，不能被账号 loginType 覆盖")
  assert.equal(id.modelLevel, "", "默认不兜底 Model-Level=1")
  assert.equal(id.experimentId, "")
})

test("llmHeaders 的 Marvis-* 头与 bus_info 使用同一组 id", async () => {
  const h = await llmHeaders(acct, { model: "main-auto", loginType: "1" })
  assert.equal(h["Marvis-AgentTag"], "main")
  assert.equal(h["Marvis-Scene"], "agent_chat")
  assert.equal(h["Ual-Access-Login-Type"], "6", "聊天恒 6，忽略 acct.loginType / opts.loginType")
  assert.equal("Marvis-Model-Level" in h, false, "默认不发送 Marvis-Model-Level")
  assert.equal(h["Marvis-Experiment-Id"], undefined)
  assert.equal(h["Marvis-Protocol-Version"], "1000")
  assert.match(h["Marvis-Conversation-ID"], /^conv_[0-9a-f]{32}$/)
  assert.match(h["Marvis-Response-ID"], /^resp_[0-9a-f]{32}$/)
  assert.equal(h["Ual-Access-Requestid"], h["Marvis-Response-ID"])
  assert.equal(h["Ual-Access-Openid"], "o_test")
  assert.equal(h["Ual-Access-Guid"], acct.guid)
  const ext = JSON.parse(h["Ual-Access-MarvisExt"])
  assert.match(ext.nonce, /^[0-9a-f-]{36}$/)
  assert.equal(ext.uskey.length, 524)
  assert.equal(ext.qimei36, process.env.MARVIS_QIMEI36)
})

test("MarvisExt 是 0.4.0 的 11 键固定顺序，不含 originOpenID", async () => {
  const h = await llmHeaders(acct, { model: "main-auto" })
  const extText = h["Ual-Access-MarvisExt"]
  // 紧凑 JSON：不能有空格
  assert.equal(/\s/.test(extText), false)
  const ext = JSON.parse(extText)
  assert.deepEqual(Object.keys(ext), [
    "qimei36",
    "osVersion",
    "guid",
    "uskey",
    "nonce",
    "reqScene",
    "taskType",
    "clientVersion",
    "clientPlatform",
    "clientPlatformVersion",
    "isIoa",
  ])
  assert.equal(ext.qimei36, process.env.MARVIS_QIMEI36)
  assert.equal(ext.osVersion, osVersion())
  assert.equal(ext.guid, acct.guid)
  assert.equal(ext.uskey.length, 524, "运行时输出纯 JS 524 字符 uskey")
  assert.equal(ext.reqScene, 0)
  assert.equal(ext.taskType, "user")
  assert.equal(ext.clientVersion, "1.60.3800.870")
  assert.equal(ext.clientPlatform, "Windows")
  assert.equal(ext.clientPlatformVersion, "1.60.3800.92")
  assert.equal(ext.isIoa, false)
  assert.equal("originOpenID" in ext, false, "originOpenID 只允许出现在 busInfo")
  assert.equal("subScene" in ext, false, "未设置 subScene 时不出现该键")
})

test("subScene 插在 isIoa 前；版本 / 平台 / os / task / reqScene / isIoa 可覆盖", async () => {
  const h = await llmHeaders(acct, {
    model: "main-auto",
    subScene: "desktop",
    isIoa: true,
    taskType: "agent",
    reqScene: 2,
    clientPlatform: "Windows",
    osVersion: "Windows-11-10.0.26100",
    clientVersion: "1.60.9999.1",
    clientPlatformVersion: "1.60.9999.2",
  })
  const ext = JSON.parse(h["Ual-Access-MarvisExt"])
  assert.deepEqual(Object.keys(ext), [
    "qimei36",
    "osVersion",
    "guid",
    "uskey",
    "nonce",
    "reqScene",
    "taskType",
    "clientVersion",
    "clientPlatform",
    "clientPlatformVersion",
    "subScene",
    "isIoa",
  ])
  assert.equal(ext.subScene, "desktop")
  assert.equal(ext.isIoa, true)
  assert.equal(ext.taskType, "agent")
  assert.equal(ext.reqScene, 2)
  assert.equal(ext.osVersion, "Windows-11-10.0.26100")
  assert.equal(ext.clientVersion, "1.60.9999.1")
  assert.equal(ext.clientPlatformVersion, "1.60.9999.2")
})

test("MarvisExt 的环境变量覆盖生效", async () => {
  const saved = {
    MARVIS_REQ_SCENE: process.env.MARVIS_REQ_SCENE,
    MARVIS_IS_IOA: process.env.MARVIS_IS_IOA,
    MARVIS_SUB_SCENE: process.env.MARVIS_SUB_SCENE,
    MARVIS_TASK_TYPE: process.env.MARVIS_TASK_TYPE,
    MARVIS_CLIENT_PLATFORM: process.env.MARVIS_CLIENT_PLATFORM,
    MARVIS_OS_VERSION: process.env.MARVIS_OS_VERSION,
  }
  Object.assign(process.env, {
    MARVIS_REQ_SCENE: "3",
    MARVIS_IS_IOA: "true",
    MARVIS_SUB_SCENE: "env-sub",
    MARVIS_TASK_TYPE: "env-task",
    MARVIS_CLIENT_PLATFORM: "WindowsEnv",
    MARVIS_OS_VERSION: "Windows-Env",
  })
  try {
    const h = await llmHeaders(acct, { model: "main-auto" })
    const ext = JSON.parse(h["Ual-Access-MarvisExt"])
    assert.equal(ext.reqScene, 3)
    assert.equal(ext.isIoa, true)
    assert.equal(ext.subScene, "env-sub")
    assert.equal(ext.taskType, "env-task")
    assert.equal(ext.clientPlatform, "WindowsEnv")
    assert.equal(ext.osVersion, "Windows-Env")
    assert.deepEqual(Object.keys(ext).slice(-2), ["subScene", "isIoa"])
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test("opts.qimei36 覆盖设备凭证（面板填写值）并用于 uskey", async () => {
  const other = "fedcba9876543210fedcba9876543210abcd"
  const h = await llmHeaders(acct, { model: "main-auto", qimei36: other.toUpperCase() })
  const ext = JSON.parse(h["Ual-Access-MarvisExt"])
  assert.equal(ext.qimei36, other)
  assert.equal(ext.uskey.length, 524)
  const id = requestIdentity(acct, { model: "main-auto", qimei36: other })
  assert.equal(id.qimei36, other)
  const hBad = await llmHeaders(acct, { model: "main-auto", qimei36: "not-a-qimei" })
  const extBad = JSON.parse(hBad["Ual-Access-MarvisExt"])
  assert.equal(extBad.qimei36, process.env.MARVIS_QIMEI36, "无效覆盖值回落到 qimei36Of()")
})

test("Marvis-Model-Level 默认不发；opts / 环境变量给值时发送且保持在 Scene 与 Protocol-Version 之间", async () => {
  const h0 = await llmHeaders(acct, { model: "main-auto" })
  assert.equal("Marvis-Model-Level" in h0, false)
  assert.equal("Marvis-Experiment-Id" in h0, false)

  const h1 = await llmHeaders(acct, { model: "main-auto", modelLevel: 2, experimentId: "exp-abc" })
  assert.equal(h1["Marvis-Model-Level"], "2")
  assert.equal(h1["Marvis-Experiment-Id"], "exp-abc")
  const keys = Object.keys(h1)
  const sceneIdx = keys.indexOf("Marvis-Scene")
  const levelIdx = keys.indexOf("Marvis-Model-Level")
  const protoIdx = keys.indexOf("Marvis-Protocol-Version")
  assert.ok(sceneIdx >= 0 && levelIdx > sceneIdx && levelIdx < protoIdx, "Model-Level 键顺序位置不变")

  const saved = {
    MARVIS_MODEL_LEVEL: process.env.MARVIS_MODEL_LEVEL,
    MARVIS_EXPERIMENT_ID: process.env.MARVIS_EXPERIMENT_ID,
  }
  process.env.MARVIS_MODEL_LEVEL = "3"
  process.env.MARVIS_EXPERIMENT_ID = "env-exp"
  try {
    const h2 = await llmHeaders(acct, { model: "main-auto" })
    assert.equal(h2["Marvis-Model-Level"], "3")
    assert.equal(h2["Marvis-Experiment-Id"], "env-exp")

    const h3 = await llmHeaders(acct, { model: "main-auto", modelLevel: "4", experimentId: "opt-exp" })
    assert.equal(h3["Marvis-Model-Level"], "4", "opts 优先于环境变量")
    assert.equal(h3["Marvis-Experiment-Id"], "opt-exp")

    const h4 = await llmHeaders(acct, { model: "main-auto", modelLevel: "  " })
    assert.equal("Marvis-Model-Level" in h4, false, "空白值按不发处理")
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test("scene / agentTag 可配置，且 busInfo 与头共用", async () => {
  const id = requestIdentity(acct, { model: "hy4", scene: "custom_scene", agentTag: "sub" })
  assert.match(id.busInfo, /^marvisAgentTag=sub&.*&marvisScene=custom_scene&model=hy4&/)
  const h = await llmHeaders(acct, { model: "hy4", scene: "custom_scene", agentTag: "sub" })
  assert.equal(h["Marvis-Scene"], "custom_scene")
  assert.equal(h["Marvis-AgentTag"], "sub")
  const ext = JSON.parse(h["Ual-Access-MarvisExt"])
  assert.equal(ext.uskey.length, 524)
})

test("每次请求的 conv / resp / nonce / uskey 都不同（uskey 不可复用）", async () => {
  const a = await llmHeaders(acct, { model: "main-auto" })
  const b = await llmHeaders(acct, { model: "main-auto" })
  assert.notEqual(a["Marvis-Conversation-ID"], b["Marvis-Conversation-ID"])
  assert.notEqual(a["Marvis-Response-ID"], b["Marvis-Response-ID"])
  const ea = JSON.parse(a["Ual-Access-MarvisExt"])
  const eb = JSON.parse(b["Ual-Access-MarvisExt"])
  assert.notEqual(ea.nonce, eb.nonce)
  assert.notEqual(ea.uskey, eb.uskey)
})

test("版本 / osVersion 默认常量对齐 1.60.3800.x，且可被环境变量覆盖", () => {
  assert.equal(DEFAULT_AGENT_VERSION, "1.60.3800.870")
  assert.equal(DEFAULT_PLATFORM_VERSION, "1.60.3800.108")
  assert.equal(DEFAULT_OS_VERSION, "Windows-10-10.0.20348")
  assert.equal(clientVersion(), "1.60.3800.870")
  assert.equal(clientPlatformVersion(), "1.60.3800.92", "测试环境变量 MARVIS_PLATFORM_VERSION 覆盖默认值")
  assert.equal(osVersion(), DEFAULT_OS_VERSION)
})

test("llmHeaders 带上 Accept-Encoding（按运行时 zstd 能力）", async () => {
  const h = await llmHeaders(acct, { model: "main-auto" })
  assert.match(h["Accept-Encoding"], /^gzip, deflate, br/)
})

test("clientVersion 从 MarvisAgent 目录读取，不采用 MarvisHost 的应用版本", () => {
  const root = mkdtempSync(join(tmpdir(), "marvis-agent-version-"))
  const versionDir = join(root, "MarvisAgent", "1.60.9999.1")
  mkdirSync(versionDir, { recursive: true })
  writeFileSync(join(versionDir, "MarvisAgent.exe"), "")
  const savedVersion = process.env.MARVIS_CLIENT_VERSION
  const savedRoot = process.env.MARVIS_CLIENT_ROOT
  try {
    delete process.env.MARVIS_CLIENT_VERSION
    process.env.MARVIS_CLIENT_ROOT = root
    assert.equal(clientVersion(), "1.60.9999.1")
  } finally {
    if (savedVersion === undefined) delete process.env.MARVIS_CLIENT_VERSION
    else process.env.MARVIS_CLIENT_VERSION = savedVersion
    if (savedRoot === undefined) delete process.env.MARVIS_CLIENT_ROOT
    else process.env.MARVIS_CLIENT_ROOT = savedRoot
    rmSync(root, { recursive: true, force: true })
  }
})
