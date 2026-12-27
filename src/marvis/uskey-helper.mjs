// 官方 uskey 出票 helper —— 由 plugin 通过官方 sandbox_launcher 以 MarvisAgent.exe 名字启动。
//
// 为什么需要独立进程：
//   · 官方 uskey 模板里带进程名；只有进程名是 MarvisAgent.exe 且运行在官方 sandbox 中，
//     beacon_wrapper 生成的 TLV 才与官方客户端一致（524 字符；非沙箱是 504）。
//   · 官方 MarvisAgent（Python SDK）直接调 beacon_wrapper.dll：beacon_init(NULL) +
//     beacon_get_uskey("7800255", busInfo)。Bun 下用 bun:ffi 走同一条路径；Node 单测环境
//     回落到官方 beacon_napi.node 等价调用。
//   · 插件用虚拟设备 guid（每个账号独立）登录时，必须同步把 SDK common_params.guid 改成
//     账号 guid，否则 uskey 内嵌的设备标识（默认本机 a949…）会和请求头 Ual-Access-Guid /
//     token 绑定的虚拟 guid 不一致，模型网关会返回 4100404。
//   · 本文件只读请求 JSON、离线调用本机官方组件，把结果写回结果 JSON，不访问网络。

import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const [reqFile, resFile] = process.argv.slice(2)
const GUID_RX = /^[0-9a-f]{32}$/i

function writeResult(value) {
  if (!resFile) return
  // 先写临时文件再 rename，避免父进程轮询读到半个 JSON
  const tmp = `${resFile}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(value))
  fs.renameSync(tmp, resFile)
}

/** 官方 Python SDK 的原生调用路径（Bun 用 bun:ffi 调同一套 beacon_wrapper 导出函数） */
async function uskeyViaWrapper(req) {
  const { dlopen, FFIType } = await import("bun:ffi")
  const lib = dlopen(path.join(req.nativeDir, "beacon_wrapper.dll"), {
    beacon_init: { args: [FFIType.ptr], returns: FFIType.int },
    beacon_get_common_params: { args: [FFIType.ptr, FFIType.int], returns: FFIType.int },
    beacon_set_common_params: { args: [FFIType.ptr], returns: FFIType.int },
    beacon_get_qimei: { args: [FFIType.ptr, FFIType.int], returns: FFIType.int },
    beacon_get_uskey: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.int], returns: FFIType.int },
  })
  try {
    const initRc = lib.symbols.beacon_init(null)
    if (initRc !== 0) throw new Error(`beacon_init returned ${initRc}`)

    const guid = String(req.guid || "").trim().toLowerCase()
    if (GUID_RX.test(guid)) {
      const cpBuf = new Uint8Array(65536)
      const n = lib.symbols.beacon_get_common_params(cpBuf, cpBuf.length)
      if (n <= 0) throw new Error(`beacon_get_common_params returned ${n}`)
      const cp = JSON.parse(Buffer.from(cpBuf.subarray(0, n)).toString("utf8"))
      if (String(cp.guid || "").toLowerCase() !== guid) {
        const setRc = lib.symbols.beacon_set_common_params(
          Buffer.from(JSON.stringify({ ...cp, guid }) + "\0"),
        )
        if (setRc !== 0) throw new Error(`beacon_set_common_params returned ${setRc}`)
        const cpAfter = new Uint8Array(65536)
        const n2 = lib.symbols.beacon_get_common_params(cpAfter, cpAfter.length)
        const after = n2 > 0 ? JSON.parse(Buffer.from(cpAfter.subarray(0, n2)).toString("utf8")) : {}
        if (String(after.guid || "").toLowerCase() !== guid) {
          throw new Error(`beacon_set_common_params guid not applied (got ${after.guid || ""})`)
        }
      }
    }

    // qimei36 为空时 getUskey 会返回非 524 的兜底串并被上游判 4100404；稍等异步刷新
    let q36 = ""
    for (let i = 0; i < 3 && !q36; i += 1) {
      const qBuf = new Uint8Array(128)
      const qRc = lib.symbols.beacon_get_qimei(qBuf, qBuf.length)
      if (qRc > 0) q36 = Buffer.from(qBuf.subarray(0, qRc)).toString("utf8").trim()
      if (!q36) await new Promise((r) => setTimeout(r, 100))
    }
    if (!q36) throw new Error("uskey 生成所需的 qimei36 为空（qimei.dll 缓存失效且异步刷新未返回；非请求头 qimei36）")

    const out = new Uint8Array(4096)
    const rc = lib.symbols.beacon_get_uskey(
      Buffer.from(String(req.busiid) + "\0"),
      Buffer.from(String(req.busInfo) + "\0"),
      out,
      out.length,
    )
    if (rc <= 0 || rc > out.length) throw new Error(`beacon_get_uskey returned ${rc}`)
    let uskey = ""
    for (let i = 0; i < rc && i < out.length && out[i]; i += 1) uskey += String.fromCharCode(out[i])
    return { uskey, qimei36: q36 }
  } finally {
    try {
      lib.close?.()
    } catch {
      /* ignore */
    }
  }
}

/** Node（本地单测）没有 bun:ffi，用官方 beacon_napi.node 做等价调用 */
async function uskeyViaNapi(req) {
  const mod = require(path.join(req.nativeDir, "beacon_napi.node"))
  mod.init(String(req.appKey), String(req.appVersion))

  const guid = String(req.guid || "").trim().toLowerCase()
  if (GUID_RX.test(guid)) {
    const cp = JSON.parse(mod.getCommonParams())
    if (String(cp.guid || "").toLowerCase() !== guid) {
      await mod.setCommonParams({ ...cp, guid })
    }
    const after = JSON.parse(mod.getCommonParams())
    if (String(after.guid || "").toLowerCase() !== guid) {
      throw new Error(`setCommonParams guid not applied (got ${after.guid || ""})`)
    }
  }

  let q36 = ""
  for (let i = 0; i < 3 && !q36; i += 1) {
    try {
      q36 = String(mod.getQimei?.() || "").trim()
    } catch {
      q36 = ""
    }
    if (!q36) await new Promise((r) => setTimeout(r, 100))
  }
  if (!q36) throw new Error("uskey 生成所需的 qimei36 为空（qimei.dll 缓存失效且异步刷新未返回；非请求头 qimei36）")

  return { uskey: String(mod.getUskey(String(req.busiid), String(req.busInfo)) || "").trim(), qimei36: q36 }
}

async function main() {
  if (!reqFile || !resFile) throw new Error("usage: uskey-helper.mjs <req.json> <res.json>")
  const req = JSON.parse(fs.readFileSync(reqFile, "utf8"))
  const result = process.versions?.bun ? await uskeyViaWrapper(req) : await uskeyViaNapi(req)
  writeResult({ ok: true, uskey: result.uskey, qimei36: result.qimei36 })
}

main().catch((err) => {
  writeResult({ ok: false, error: String(err?.message || err) })
  process.exitCode = 1
})
