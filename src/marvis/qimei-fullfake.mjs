#!/usr/bin/env node
// qimei-fullfake.mjs —— 用「整份伪造的自洽真机设备画像」申请 qimei36
//
// 背景（2026-12-30 实测）：
//   · 官方 qimei.dll 申请时发 55 个字段的真实硬件画像（device payload），服务端按画像发 qimei36；
//   · 协议默认的合成模板（8 个字段、Synthetic SSD 等）生成的 qimei 只能用 1~2 次（之后 4100404）；
//   · 只改真机画像里的单个字段（如主板 UUID）生成的 qimei 第一次用就 4100404；
//   · 把整份画像换成一套自洽的假真机数据（品牌/机型/CPU/磁盘/网卡/UUID 互相匹配）→ 申请到的 qimei
//     实测连续 4 次请求 200（真机级）。
//
// 用法:
//   node qimei-fullfake.mjs [--preset lenovo|dell|hp|lenovo-m920q|hp-elitedesk-800-g6|asus-d500sa|dell-optiplex-3080|hp-prodesk-400-g8] [--json]
//
// 输出:
//   默认输出 qimei36；--json 输出 { ok, qimei36, preset, device, elapsedMs }

import { randomBytes, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { encodeHeader, encodeDevicePayload, encodeInnerFrame } from "./qimei-wire.mjs"
import { encodePacket } from "./qimei-packet.mjs"
import { decodeResponse } from "./qimei-protocol.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const QIMEI36_RX = /^[0-9a-f]{36}$/i

/** 假真机预设：每个预设的字段互相自洽（CPU 描述/型号/签名、厂商/机型/主板、磁盘/网卡） */
const PRESETS = {
  lenovo: {
    vendor: "LENOVO",
    model: "ThinkCentre M720t-D252",
    cpuDesc: "Intel64 Family 6 Model 158 Stepping 10, GenuineIntel",
    cpuModel: "Intel(R) Core(TM) i5-9500 CPU @ 3.00GHz",
    cpuSig: "BFEBFBFF000906EA",
    diskModel: "SAMSUNG MZVLB256HBHQ-000L7",
    diskSn: "S4ELNX0M123456",
    nicName: "Intel(R) Ethernet Connection (7) I219-LM",
    oui: "a4bb6d",
    boardSn: "PF2X9K3A",
    gpu: "Intel(R) UHD Graphics 630",
    gpupci: "PCI\\VEN_8086&DEV_3E92&SUBSYS_313017AA&REV_00",
    biosDate: "2020-11-25 15:12:40",
    biosDay: "11/25/2020",
    user: "LENOVOPC",
    ip: "192.168.1.23",
  },
  dell: {
    vendor: "Dell Inc.",
    model: "OptiPlex 7090",
    cpuDesc: "Intel64 Family 6 Model 165 Stepping 5, GenuineIntel",
    cpuModel: "Intel(R) Core(TM) i7-10700 CPU @ 2.90GHz",
    cpuSig: "BFEBFBFF000A0655",
    diskModel: "SK hynix PC711 NVMe SK hynix 512GB",
    diskSn: "S6HYNX0M654321",
    nicName: "Intel(R) Ethernet Connection (14) I219-LM",
    oui: "3c970e",
    boardSn: "0000_0000_0000_0000_0026_B728_39B2_5D35.",
    gpu: "Intel(R) UHD Graphics 630",
    gpupci: "PCI\\VEN_8086&DEV_9BC5&SUBSYS_0A1B1028&REV_05",
    biosDate: "2021-06-18 10:22:31",
    biosDay: "06/18/2021",
    user: "DESKTOP-8K2M1A",
    ip: "192.168.1.45",
  },
  hp: {
    vendor: "HP",
    model: "HP ProDesk 600 G6 Desktop Mini PC",
    cpuDesc: "Intel64 Family 6 Model 165 Stepping 3, GenuineIntel",
    cpuModel: "Intel(R) Core(TM) i5-10500T CPU @ 2.30GHz",
    cpuSig: "BFEBFBFF000A0653",
    diskModel: "WDC PC SN530 SDBPNPZ-512G-1006",
    diskSn: "S6WCNX0M987654",
    nicName: "Intel(R) Ethernet Connection (11) I219-LM",
    oui: "d0c637",
    boardSn: "CZC0123456",
    gpu: "Intel(R) UHD Graphics 630",
    gpupci: "PCI\\VEN_8086&DEV_9BC8&SUBSYS_8757103C&REV_05",
    biosDate: "2021-03-10 09:15:00",
    biosDay: "03/10/2021",
    user: "HP-PC",
    ip: "192.168.1.77",
  },
  "lenovo-m920q": {
    vendor: "LENOVO",
    model: "ThinkCentre M920q",
    cpuDesc: "Intel64 Family 6 Model 158 Stepping 10, GenuineIntel",
    cpuModel: "Intel(R) Core(TM) i7-9700T CPU @ 2.00GHz",
    cpuSig: "BFEBFBFF000906EA",
    diskModel: "SAMSUNG MZVLB256HAHQ-000L7",
    diskSn: "S3G8NX0M234567",
    nicName: "Intel(R) Ethernet Connection (7) I219-LM",
    oui: "a4bb6d",
    boardSn: "PF1X8L2B",
    gpu: "Intel(R) UHD Graphics 630",
    gpupci: "PCI\\VEN_8086&DEV_3E92&SUBSYS_313017AA&REV_00",
    biosDate: "2019-08-14 11:30:22",
    biosDay: "08/14/2019",
    user: "TINYPC",
    ip: "192.168.1.31",
  },
  "hp-elitedesk-800-g6": {
    vendor: "HP",
    model: "HP EliteDesk 800 G6 Tower PC",
    cpuDesc: "Intel64 Family 6 Model 165 Stepping 5, GenuineIntel",
    cpuModel: "Intel(R) Core(TM) i7-10700 CPU @ 2.90GHz",
    cpuSig: "BFEBFBFF000A0655",
    diskModel: "WDC PC SN730 SDBPNTY-512G-1006",
    diskSn: "WEDLX0M345678",
    nicName: "Intel(R) Ethernet Connection (11) I219-LM",
    oui: "d0c637",
    boardSn: "CZC0123ABC",
    gpu: "Intel(R) UHD Graphics 630",
    gpupci: "PCI\\VEN_8086&DEV_9BC5&SUBSYS_8757103C&REV_05",
    biosDate: "2021-01-20 09:05:11",
    biosDay: "01/20/2021",
    user: "ELITEDESK",
    ip: "192.168.1.52",
  },
  "asus-d500sa": {
    vendor: "ASUS",
    model: "ExpertCenter D500SA",
    cpuDesc: "Intel64 Family 6 Model 165 Stepping 3, GenuineIntel",
    cpuModel: "Intel(R) Core(TM) i5-10400 CPU @ 2.90GHz",
    cpuSig: "BFEBFBFF000A0653",
    diskModel: "WDC PC SN530 SDBPNPZ-256G-1002",
    diskSn: "WDX6NX0M456789",
    nicName: "Realtek PCIe GbE Family Controller",
    oui: "00e04c",
    boardSn: "M2N0CV123456",
    gpu: "Intel(R) UHD Graphics 630",
    gpupci: "PCI\\VEN_8086&DEV_9BC8&SUBSYS_86941043&REV_05",
    biosDate: "2020-12-08 14:42:00",
    biosDay: "12/08/2020",
    user: "ASUS-PC",
    ip: "192.168.1.64",
  },
  "dell-optiplex-3080": {
    vendor: "Dell Inc.",
    model: "OptiPlex 3080",
    cpuDesc: "Intel64 Family 6 Model 165 Stepping 3, GenuineIntel",
    cpuModel: "Intel(R) Core(TM) i5-10500 CPU @ 3.10GHz",
    cpuSig: "BFEBFBFF000A0653",
    diskModel: "Micron 2300 NVMe 512GB",
    diskSn: "2020E1M567890",
    nicName: "Intel(R) Ethernet Connection (11) I219-LM",
    oui: "3c970e",
    boardSn: "0000_0000_0000_0000_0018_C4D1_2A7E_9F12.",
    gpu: "Intel(R) UHD Graphics 630",
    gpupci: "PCI\\VEN_8086&DEV_9BC8&SUBSYS_0A1B1028&REV_05",
    biosDate: "2021-04-02 16:20:45",
    biosDay: "04/02/2021",
    user: "OFFICE-PC",
    ip: "192.168.1.88",
  },
  "hp-prodesk-400-g8": {
    vendor: "HP",
    model: "HP ProDesk 400 G8 SFF",
    cpuDesc: "Intel64 Family 6 Model 167 Stepping 1, GenuineIntel",
    cpuModel: "Intel(R) Core(TM) i5-11400 CPU @ 2.60GHz",
    cpuSig: "BFEBFBFF000A0671",
    diskModel: "KIOXIA KBG40ZNV256G",
    diskSn: "54LX0M678901",
    nicName: "Intel(R) Ethernet Connection (14) I219-LM",
    oui: "d0c637",
    boardSn: "CZC0234DEF",
    gpu: "Intel(R) UHD Graphics 730",
    gpupci: "PCI\\VEN_8086&DEV_4C8A&SUBSYS_8812103C&REV_04",
    biosDate: "2021-09-15 10:10:00",
    biosDay: "09/15/2021",
    user: "HP-400G8",
    ip: "192.168.1.99",
  },
}

function rnd(n) {
  return Math.floor(Math.random() * 10 ** n).toString()
}

/** 全部假真机预设名（供调用方随机选一个） */
export const PRESET_NAMES = Object.keys(PRESETS)

function fmtDate(d) {
  return d.toISOString().replace("T", " ").slice(0, 19)
}

function randomMac(oui) {
  const tail = randomBytes(3)
  const b = Buffer.from(oui + tail.toString("hex"), "hex")
  b[0] = (b[0] & 0xfe) // 单播
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("")
}

/** 构造整份假真机 device payload（55 个字段） */
export function buildDeviceFields(presetName) {
  const p = PRESETS[presetName] || PRESETS.lenovo
  const now = new Date()
  const mac = randomMac(p.oui)
  const guid32 = randomBytes(16).toString("hex").toUpperCase()
  const t0 = fmtDate(now)
  const edgeid = randomBytes(16).toString("hex").toUpperCase()

  const f = {}
  const str = (n, v) => { f[n] = Buffer.from(String(v), "utf8") }
  str(1, String(40000 + Math.floor(Math.random() * 20000)))
  str(2, "C:\\Program Files\\Tencent\\Marvis\\Application\\1.60.3901.313\\MarvisAgent.exe")
  str(3, "0")
  str(4, p.user)
  str(5, "Administrator")
  str(6, "AMD64")
  str(7, p.cpuDesc)
  str(8, "6")
  str(9, "a701")
  str(10, p.biosDate)
  str(11, p.vendor)
  str(12, p.model)
  str(13, p.vendor)
  str(14, "1.42.0")
  str(15, p.biosDay)
  str(16, "Chinese (Simplified) - US Keyboard;US;")
  str(17, "中国标准时间")
  str(18, rnd(11))
  str(19, rnd(15))
  str(20, mac)
  str(21, p.boardSn)
  str(22, p.diskModel)
  str(23, p.diskSn)
  str(24, p.cpuModel)
  str(25, p.cpuSig)
  str(26, "00330-80000-00000-AA" + rnd(3))
  str(27, randomUUID())
  str(28, randomUUID().toUpperCase())
  str(29, randomBytes(4).toString("hex").toUpperCase().slice(0, 7))
  str(30, randomUUID().toUpperCase())
  str(32, guid32)
  str(33, randomUUID().toUpperCase())
  str(34, randomUUID().toUpperCase())
  str(35, fmtDate(new Date(now.getTime() - 86400000 * 30)))
  str(36, `6,${t0};3,${t0};7000,${t0};7009,${t0};4000,${t0};15300,${t0};`)
  str(38, "0")
  str(40, "0")
  str(41, rnd(13))
  str(42, `${p.nicName},6,${mac};`)
  str(43, p.diskModel)
  str(44, rnd(18))
  str(45, `k1:${rnd(10)};k2:${rnd(10)};k3:${rnd(10)};k4:${rnd(10)};k5:${rnd(10)};k6:${rnd(10)};`)
  str(46, "C:/Program Files/Tencent/Marvis/Application/1.60.3901.313/win32-native/qimei.dll")
  str(48, p.ip)
  f[49] = 2 // uint32
  const webJson = {
    edgeid,
    gpudn: p.gpu,
    gpupci: p.gpupci,
    ov: "5.1.4.2",
    war: "1920x1040",
    wcv: "159.0.8154.113",
    wdl: 45056,
    wev: "159.0.4402.78",
    wex: "",
    wlr: "1920x1080",
    wlt: 0,
    wmc: 1,
    wnp: 16,
    wot: 0,
    wpr: "1920x1080",
    wul: "zh-CN",
  }
  str(50, JSON.stringify(webJson))
  str(54, "{}")
  str(55, "{}")
  return { fields: f, preset: presetName in PRESETS ? presetName : "lenovo", guid32, mac }
}

function buildHeader(config, guid32, model) {
  const h = {}
  for (let i = 1; i <= 13; i += 1) h[i] = Buffer.alloc(0)
  h[1] = 1
  h[2] = Buffer.from(String(Date.now()) + randomBytes(8).toString("hex"), "ascii")
  h[3] = 3
  h[4] = Buffer.from(config.app_key, "ascii")
  h[5] = Buffer.from("5.1.4.2", "ascii")
  h[6] = Buffer.from(config.app_version, "ascii")
  h[7] = Buffer.from("Windows Windows 10 Pro,level 10.0.19045", "utf8")
  h[8] = Buffer.from(model, "utf8")
  h[9] = Buffer.alloc(0)
  h[10] = Buffer.from(guid32, "ascii")
  h[11] = Buffer.from("MarvisAgent.exe", "ascii")
  h[12] = Buffer.from("net_6", "ascii")
  h[13] = 1
  return h
}

/** 生成假真机画像并申请 qimei36。返回 { qimei36, fields, ... } */
export async function generateFullFakeQimei(config, opts = {}) {
  const preset = PRESETS[opts.preset] ? opts.preset : "lenovo"
  const { fields, guid32, mac } = buildDeviceFields(preset)
  const deviceBuf = encodeDevicePayload(fields)
  const innerKey = Buffer.from(config.inner_key_hex, "hex")
  const inner = encodeInnerFrame(encodeHeader(buildHeader(config, guid32, PRESETS[preset].model)), deviceBuf, {
    version: config.inner_version ?? 1,
    key: innerKey,
  })
  const key = randomBytes(16)
  const iv = randomBytes(16)
  const nonce = randomBytes(8)
  const rsaPadding = Buffer.alloc(221)
  for (let i = 0; i < 221; i += 1) {
    let b = 0
    while (b === 0) b = randomBytes(1)[0]
    rsaPadding[i] = b
  }
  const nowNs = BigInt(Date.now()) * 1000000n + (process.hrtime.bigint() % 1000000n)
  const signingCfg = config.signing || {}
  const body = encodePacket(inner, {
    appKey: Buffer.from(config.app_key, "ascii"),
    rsaPublicKeyPem: config.rsa_public_key_pem,
    key,
    iv,
    nonce,
    timestampMs: Number(nowNs / 1000000n),
    ticks100ns: nowNs / 100n,
    signing: {
      version: signingCfg.version ?? 0,
      seed8: Buffer.from(signingCfg.seed8_hex || "0000000000000000", "hex"),
      tail4: Buffer.from(signingCfg.tail4_hex || "00000000", "hex"),
      enabled: signingCfg.enabled !== false,
    },
    rsaPadding,
  })
  const res = await fetch(config.endpoint, {
    method: "POST",
    headers: { ...(config.headers || {}), "Accept-Encoding": "identity" },
    body,
    signal: AbortSignal.timeout(opts.timeoutMs ?? 8000),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`qimei 上游 HTTP ${res.status}: ${text.slice(0, 200)}`)
  const r = decodeResponse(text, { key, iv })
  return { qimei36: r.qimei36.toLowerCase(), preset, guid32, mac, deviceBytes: deviceBuf.length }
}

async function main() {
  const argv = process.argv.slice(2)
  const opts = {}
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--preset") opts.preset = argv[++i]
    else if (argv[i] === "--json") opts.json = true
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log(`用法: node qimei-fullfake.mjs [--preset ${Object.keys(PRESETS).join("|")}] [--json]`)
      return
    }
  }
  const cfg = JSON.parse(readFileSync(join(HERE, "qimei-default.json"), "utf8"))
  const started = Date.now()
  const r = await generateFullFakeQimei(cfg, opts)
  if (!QIMEI36_RX.test(r.qimei36)) throw new Error(`返回的 qimei36 不合法: ${JSON.stringify(r.qimei36)}`)
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, via: "fullfake", ...r, elapsedMs: Date.now() - started }, null, 2))
  } else {
    console.log(r.qimei36)
  }
}

if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("qimei-fullfake.mjs")) {
  main().catch((err) => {
    console.error(`qimei-fullfake: ${err?.message ?? err}`)
    process.exit(1)
  })
}
