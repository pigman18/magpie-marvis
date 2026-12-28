// tests/login-init.test.mjs —— 登录后官方 `/v3` 初始化请求的形状锁
//
// 对照 2026-12-27 官方客户端抓包：
//   ① 四个登录态 POST：get_config / get_common_switch / get_record_whitelist / list_custom_llm_config
//   ② 带账号 guid/openid/accessToken/loginType 与 UAL 签名头
//   ③ 请求体顺序与字段照抄官方
//   ④ 初始化失败绝不阻塞登录（由 runLoginInit 吞错，返回摘要）

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runLoginInit } from "../src/marvis/login-init.mjs"

const ACCT = {
  openid: "0123456789abcdef0123456789abcdef",
  accessToken: "mv_test_token",
  guid: "fedcba9876543210fedcba9876543210",
  loginType: "1",
}

const okJson = (payload = { code: 0, ret: 0 }) =>
  new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  })

test("依次发送五个官方登录态初始化请求，body 与 headers 对齐抓包/日志", async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} })
    return okJson()
  }

  const summary = await runLoginInit(ACCT, {
    fetch: fetchImpl,
    platformVersion: "1.60.3800.108",
    diagnosticPath: null,
    log: false,
  })

  assert.equal(summary.ok, true)
  assert.equal(calls.length, 5)
  assert.deepEqual(
    calls.map((c) => new URL(c.url).pathname),
    [
      "/v3/marvis_get_config",
      "/v3/marvis_get_common_switch",
      "/v3/get_account_device_info",
      "/v3/marvis_get_record_whitelist",
      "/v3/marvis_list_custom_llm_config",
    ],
  )
  assert.deepEqual(
    calls.map((c) => JSON.parse(c.init.body)),
    [
      { group_id: "marvis_client_config" },
      { mobile_client_version: "", pc_client_version: "1.60.3800.108" },
      {
        access_token: ACCT.accessToken,
        guid: ACCT.guid,
        login_type: 6,
        open_id: ACCT.openid,
        platform: 2,
      },
      {},
      { since_ts: 0 },
    ],
  )

  calls.forEach((c, i) => {
    assert.equal(c.init.method, "POST")
    const h = new Headers(c.init.headers)
    assert.equal(h.get("ual-access-guid"), ACCT.guid)
    assert.match(h.get("ual-access-signature") ?? "", /^[0-9a-f]{32}$/)
    assert.ok(h.get("ual-access-timestamp"))
    assert.ok(h.get("ual-access-nonce"))
    assert.equal(h.get("content-type"), "application/json")
    if (i === 2) {
      // EasyControl 设备注册：businessid=borderless_space、Requestid=<guid>-<ms>、6 位 nonce
      assert.equal(h.get("ual-access-businessid"), "borderless_space")
      assert.equal(h.get("ual-access-requestid"), `${ACCT.guid}-${h.get("ual-access-timestamp")}`)
      assert.match(h.get("ual-access-nonce") ?? "", /^\d{6}$/)
      // 渲染层 getAuthHeaders() 同款登录头（02:01 实测缺失时返回 403）
      assert.equal(h.get("ual-access-access-token"), ACCT.accessToken)
      assert.equal(h.get("ual-access-openid"), ACCT.openid)
      assert.equal(h.get("ual-access-login-type"), "6")
    } else {
      assert.equal(h.get("ual-access-openid"), ACCT.openid)
      assert.equal(h.get("ual-access-access-token"), ACCT.accessToken)
      assert.equal(h.get("ual-access-login-type"), "6", "官方初始化接口均为 login-type=6")
      assert.equal(h.get("ual-access-businessid"), "marvis_client")
      if (i === 3) {
        // 记录白名单对齐官方渲染层 fetch（不带 cookie）
        assert.match(h.get("user-agent") ?? "", /Marvis\/1\.60\.3800\.108 /)
        assert.equal(h.get("origin"), "https://yybadaccess.3g.qq.com")
        assert.equal(h.get("referer"), "https://marvis-client.yyb.qq.com/")
        assert.equal(h.get("marvis-req-platform"), "win")
        assert.equal(h.get("marvis-req-plat-id"), "0")
        assert.equal(h.get("marvis-req-is-intel-cpu"), "0")
        assert.match(h.get("ual-access-requestid") ?? "", /^\d{4}$/)
      } else {
        // 三个网关接口对齐官方 Rust gateway 扁平请求头
        assert.equal(h.get("marvis-gateway-version"), "0.5.6")
        assert.equal(h.get("user-agent"), null)
      }
    }
  })
})

test("单步返回非 0 业务码记为失败，但不抛错", async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/marvis_get_record_whitelist")) {
      return okJson({ code: -107, msg: "auth failed" })
    }
    return okJson()
  }

  const summary = await runLoginInit(ACCT, {
    fetch: fetchImpl,
    platformVersion: "1.60.3800.108",
    diagnosticPath: null,
    log: false,
  })

  assert.equal(summary.ok, false)
  assert.equal(summary.steps.length, 5)
  const bad = summary.steps.find((s) => s.name === "record_whitelist")
  assert.equal(bad.ok, false)
  assert.equal(bad.status, 200)
  assert.equal(bad.code, -107)
  assert.equal(bad.msg, "auth failed")
  assert.match(String(bad.body), /auth failed/)
})

test("device_register -2107：按官方流程创建设备后重查成功", async () => {
  let deviceCalls = 0
  const calls = []
  const fetchImpl = async (url, init) => {
    const u = String(url)
    calls.push({ url: u, init: init ?? {} })
    if (u.endsWith("/get_account_device_info")) {
      deviceCalls += 1
      if (deviceCalls === 1) {
        return new Response(
          JSON.stringify({ ret: -2107, msg: "设备不存在", account_device_info: { device_id: "" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response(
        JSON.stringify({ ret: 0, msg: "", account_device_info: { device_id: "997222259" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }
    if (u.endsWith("/create_borderless_space_deviceid")) {
      return new Response(JSON.stringify({ ret: 0, msg: "", device_id: "997222259" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    return okJson()
  }
  const summary = await runLoginInit(ACCT, {
    fetch: fetchImpl,
    platformVersion: "1.60.3800.108",
    diagnosticPath: null,
    log: false,
  })
  assert.equal(summary.ok, true)
  const step = summary.steps.find((s) => s.name === "device_register")
  assert.equal(step.ok, true)
  assert.equal(step.code, 0)
  assert.equal(step.created, true)
  assert.equal(step.attempts, 2)
  assert.equal(step.hasDevice, true)

  const createCall = calls.find((c) => c.url.endsWith("/create_borderless_space_deviceid"))
  assert.ok(createCall, "应调用 create_borderless_space_deviceid")
  assert.deepEqual(JSON.parse(createCall.init.body), {
    access_token: ACCT.accessToken,
    device_name: "PC",
    guid: ACCT.guid,
    login_type: 6,
    open_id: ACCT.openid,
    platform: 2,
    token: ACCT.accessToken,
    version: "1.0.0.1",
  })
  const ch = new Headers(createCall.init.headers)
  assert.equal(ch.get("ual-access-businessid"), "borderless_space")
  assert.equal(ch.get("ual-access-requestid"), `${ACCT.guid}-${ch.get("ual-access-timestamp")}`)
  assert.match(ch.get("ual-access-nonce") ?? "", /^\d{6}$/)
  assert.equal(ch.get("ual-access-access-token"), ACCT.accessToken)
  assert.equal(ch.get("ual-access-openid"), ACCT.openid)
  assert.equal(ch.get("ual-access-login-type"), "6")
})

test("device_register -2107 且创建失败：步骤标记失败但不抛错", async () => {
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.endsWith("/get_account_device_info")) {
      return new Response(JSON.stringify({ ret: -2107, msg: "设备不存在" }), { status: 200 })
    }
    if (u.endsWith("/create_borderless_space_deviceid")) {
      return new Response(JSON.stringify({ ret: -1, msg: "create failed" }), { status: 200 })
    }
    return okJson()
  }
  const summary = await runLoginInit(ACCT, {
    fetch: fetchImpl,
    platformVersion: "1.60.3800.108",
    diagnosticPath: null,
    log: false,
  })
  assert.equal(summary.ok, false)
  const step = summary.steps.find((s) => s.name === "device_register")
  assert.equal(step.ok, false)
  assert.equal(step.create.ok, false)
  assert.match(String(step.error), /create_borderless_space_deviceid/)
})

test("失败响应回显凭据时，诊断摘要会脱敏", async () => {
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({ code: -1, msg: `bad ${ACCT.openid} ${ACCT.accessToken} ${ACCT.guid}` }),
      { status: 403 },
    )

  const summary = await runLoginInit(ACCT, {
    fetch: fetchImpl,
    platformVersion: "1.60.3800.108",
    diagnosticPath: null,
    log: false,
  })

  const raw = JSON.stringify(summary)
  assert.ok(!raw.includes(ACCT.openid), "不得回显 openid")
  assert.ok(!raw.includes(ACCT.accessToken), "不得回显 accessToken")
  assert.ok(!raw.includes(ACCT.guid), "不得回显 guid")
  assert.equal(summary.steps[0].status, 403)
  assert.match(String(summary.steps[0].body), /<redacted>/)
})

test("网络错误后剩余步骤标 skipped，总耗时只受单次超时约束", async () => {
  let calls = 0
  const summary = await runLoginInit(ACCT, {
    fetch: async () => {
      calls += 1
      throw new Error("connect ECONNREFUSED")
    },
    platformVersion: "1.60.3800.108",
    diagnosticPath: null,
    log: false,
  })

  assert.equal(calls, 1, "第一个网络错误后不再继续发")
  assert.equal(summary.ok, false)
  assert.equal(summary.steps.length, 5)
  assert.equal(summary.steps[0].ok, false)
  assert.match(String(summary.steps[0].error), /ECONNREFUSED/)
  assert.equal(summary.steps[1].skipped, true)
  assert.equal(summary.steps[4].skipped, true)
})

test("缺凭据时直接跳过，不调用 fetch", async () => {
  let calls = 0
  const summary = await runLoginInit(
    { openid: "", accessToken: "", guid: "" },
    {
      fetch: async () => {
        calls += 1
        return okJson()
      },
      diagnosticPath: null,
      log: false,
    },
  )
  assert.equal(calls, 0)
  assert.equal(summary.skipped, true)
  assert.equal(summary.reason, "missing_credentials")
})

test("诊断文件只含步骤状态，不含 token/openid/guid", async () => {
  const dir = mkdtempSync(join(tmpdir(), "marvis-login-init-test-"))
  const file = join(dir, "state.json")
  try {
    await runLoginInit(ACCT, {
      fetch: async () => okJson(),
      platformVersion: "1.60.3800.108",
      diagnosticPath: file,
      log: false,
    })
    const raw = readFileSync(file, "utf8")
    assert.ok(!raw.includes(ACCT.accessToken), "不得写 accessToken")
    assert.ok(!raw.includes(ACCT.openid), "不得写 openid")
    assert.ok(!raw.includes(ACCT.guid), "不得写 guid")
    const parsed = JSON.parse(raw)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.steps.length, 5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
