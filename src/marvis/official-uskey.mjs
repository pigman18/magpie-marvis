// Marvis 官方 524 字符 uskey —— 纯 JS 离线生成（不调用 DLL、不访问网络）
//
// 2026-12-27 逆向结论（有实测对拍）：
//   · 官方客户端 524 与旧 504 只差 TLV 布局，外层加密/编码完全一致：
//       stream = head8 + flag + TLV + 0~7 字节补零
//       TEA dual-feedback → 与 dev18[2:18] XOR C_CONST 循环 XOR → AES-128-CBC →
//       header(03 00 57 04 01 11 + dev18) → 自定义 base64
//   · 官方 524 的 TLV 336 字节：1 字节随机 + u16be(333) + 以下字段（按顺序）：
//       u32 0x459 | u16len appKey | u16len appVersion | u16len busiid |
//       u16len qimei36 | u16len md5(busInfo) | u32 3 | u64 nowMs |
//       u16len blob15 | u16len rnd8 | u16len sdkVersion |
//       u32len processName | u16len qimei36 | u32len deviceModel |
//       u32 2 | u16len weekJson | u16len md5("")
//   · 用抓包样本的 qimei36/busInfo/随机量逐字节复现官方 uskey 通过（样例值不入库）。
//
// 字段含义（实测/推断分开标注）：
//   · 已实测：appVersion = 客户端产品版本（注册表 HKCU\Software\Tencent\Marvis\Version，
//     2026-12-27 = 1.60.38.12）；processName = MarvisAgent.exe；
//     sdkVersion = 5.1.4.2；deviceModel 在官方 sandbox 里 = "Default string"。
//   · 已实测：blob 前 5 字节是进程/session 起始秒的 BCD，后 10 字节随机；同一进程内
//     blob 与周 JSON 的 "2" 固定不变，requests 跨 77 分钟仍是同一个值。
//   · 推断：周 JSON 的 "1" / "15" 是 beacon 日志版本与 sandbox 标记（官方 sandbox 下
//     恒为 16 / 8），"8" 是 launcher 进程名。它们不影响外层解密，按官方值写死。
//   · 推断：TLV 首字节与 stream flag 是随机量（93 个官方样本无固定规律，且不参与长度解析）。
//
// ⚠ 这是设备指纹签名，不是 UAL 业务签名。上游是否接受完全取决于服务端校验；
//   仓库内只做了“同输入逐字节复现官方 524”的离线验证，未在此文件里发任何请求。

import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { sealUskeyStream } from "./uskey-crypto.mjs";

export const OFFICIAL_USKEY_LENGTH = 524;
export const OFFICIAL_TLV_LENGTH = 336;

/** 官方 uskey TLV 里的固定常量（2026-12-27 抓包实测） */
export const OFFICIAL_APP_KEY = "0WIN06Y06DKV1IUQ";
export const OFFICIAL_BUS_ID = "7800255";
export const OFFICIAL_SDK_VERSION = "5.1.4.2";
export const OFFICIAL_PROCESS_NAME = "MarvisAgent.exe";
export const OFFICIAL_DEVICE_MODEL = "Default string";
export const OFFICIAL_LAUNCHER_NAME = "sandbox_launcher.exe";
export const OFFICIAL_LOG_VERSION = 16;
export const OFFICIAL_SANDBOX_FLAG = 8;
export const OFFICIAL_APP_VERSION_FALLBACK = "1.60.38.12";

const MD5_EMPTY = createHash("md5").update("").digest();
const APP_VERSION_CACHE_MS = 5 * 60 * 1000;

let appVersionCache = { at: 0, value: "" };
let session = null;

function u16(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n >>> 0, 0);
  return b;
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function u64(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n), 0);
  return b;
}

function len16(buf) {
  return Buffer.concat([u16(buf.length), buf]);
}

function len32(buf) {
  return Buffer.concat([u32(buf.length), buf]);
}

function bcdSeconds(sec) {
  const s = String(Math.trunc(sec)).padStart(10, "0");
  if (s.length !== 10) throw new Error(`秒数必须是 10 位: ${sec}`);
  const out = Buffer.alloc(5);
  for (let i = 0; i < 10; i += 2) out[i / 2] = (parseInt(s[i], 10) << 4) | parseInt(s[i + 1], 10);
  return out;
}

function readRegistryVersion() {
  if (process.platform !== "win32") return "";
  const keys = [
    "HKCU\\Software\\Tencent\\Marvis",
    "HKLM\\Software\\Tencent\\Marvis",
    "HKLM\\Software\\WOW6432Node\\Tencent\\Marvis",
  ];
  for (const key of keys) {
    try {
      const out = execFileSync("reg", ["query", key, "/v", "Version"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const m = /Version\s+REG_SZ\s+([0-9][0-9.]*)/i.exec(out);
      if (m) return m[1];
    } catch {
      /* 没装客户端 / 键不存在 / reg 不可用：继续下一个 */
    }
  }
  return "";
}

/**
 * 官方 TLV 里的客户端产品版本。
 *
 * 优先级：MARVIS_APP_VERSION → 注册表 HKCU/HKLM 的 Tencent\Marvis\Version →
 * 已知最近实测版本 1.60.38.12。只在 Windows 读注册表，结果缓存 5 分钟。
 *
 * @returns {string}
 */
export function officialAppVersion() {
  const env = String(process.env.MARVIS_APP_VERSION || "").trim();
  if (env) return env;
  const now = Date.now();
  if (appVersionCache.value && now - appVersionCache.at < APP_VERSION_CACHE_MS) {
    return appVersionCache.value;
  }
  const value = readRegistryVersion() || OFFICIAL_APP_VERSION_FALLBACK;
  appVersionCache = { at: now, value };
  return value;
}

/** 测试/诊断：清掉版本与 session 缓存 */
export function resetOfficialUskeyCache() {
  appVersionCache = { at: 0, value: "" };
  session = null;
}

function sessionState() {
  if (!session) {
    const sec = Math.floor(Date.now() / 1000);
    session = {
      sec,
      blob: Buffer.concat([bcdSeconds(sec), randomBytes(10)]),
    };
  }
  return session;
}

function buildWeekJson({ sec, logVersion, sandboxFlag, launcher }) {
  return Buffer.from(
    `{"1":${logVersion},"10":0,"11":0,"12":0,"13":0,"14":"","15":${sandboxFlag},` +
      `"2":${Math.trunc(sec)},"3":3,"4":1,"5":0,"6":0,"7":0,"8":"${launcher}"}`,
    "utf8",
  );
}

function buildOfficialTlv(busInfo, qimei36, opts) {
  const qb = Buffer.from(qimei36, "hex");
  if (qb.length !== 18) throw new Error(`qimei36 必须是 36 个 hex 字符: ${qimei36}`);
  const busInfoHash = createHash("md5").update(String(busInfo), "utf8").digest();

  const nowMs = opts.nowMs ?? Date.now();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error("nowMs 必须是非负安全整数");
  const sessionSec = opts.sessionSec ?? sessionState().sec;
  if (!Number.isSafeInteger(sessionSec) || sessionSec < 0) throw new Error("sessionSec 必须是非负安全整数");
  const blob =
    opts.blob ??
    (opts.sessionSec === undefined
      ? sessionState().blob
      : Buffer.concat([bcdSeconds(sessionSec), randomBytes(10)]));
  if (blob.length !== 15) throw new Error(`blob 必须 15 字节，收到 ${blob.length}`);
  const rnd8 = opts.rnd8 ?? randomBytes(8);
  if (rnd8.length !== 8) throw new Error(`rnd8 必须 8 字节，收到 ${rnd8.length}`);

  const appVersion = String(opts.appVersion || officialAppVersion()).trim();
  if (!appVersion) throw new Error("官方 uskey 需要客户端产品版本（MARVIS_APP_VERSION）");
  const processName = String(opts.processName || OFFICIAL_PROCESS_NAME);
  const deviceModel = String(opts.deviceModel || OFFICIAL_DEVICE_MODEL);
  const launcher = String(opts.launcher || OFFICIAL_LAUNCHER_NAME);
  const logVersion = opts.logVersion ?? OFFICIAL_LOG_VERSION;
  const sandboxFlag = opts.sandboxFlag ?? OFFICIAL_SANDBOX_FLAG;

  const weekJson = buildWeekJson({ sec: sessionSec, logVersion, sandboxFlag, launcher });

  const body = Buffer.concat([
    u32(0x459),
    len16(Buffer.from(OFFICIAL_APP_KEY, "ascii")),
    len16(Buffer.from(appVersion, "ascii")),
    len16(Buffer.from(OFFICIAL_BUS_ID, "ascii")),
    len16(qb),
    len16(busInfoHash),
    u32(3),
    u64(nowMs),
    len16(blob),
    len16(rnd8),
    len16(Buffer.from(OFFICIAL_SDK_VERSION, "ascii")),
    len32(Buffer.from(processName, "ascii")),
    len16(qb),
    len32(Buffer.from(deviceModel, "utf8")),
    u32(2),
    len16(weekJson),
    len16(MD5_EMPTY),
  ]);

  const first = opts.tlvFirst ?? randomBytes(1)[0];
  if (body.length > 0xffff) throw new Error(`官方 uskey TLV 过长: ${body.length}`);
  const tlv = Buffer.concat([Buffer.from([first]), u16(body.length), body]);
  return tlv;
}

function buildStream(tlv, opts) {
  const head = Buffer.from(opts.head8 ?? randomBytes(8));
  if (head.length !== 8) throw new Error(`head8 必须 8 字节，收到 ${head.length}`);
  // 93 个官方样本的 head8[0] 低 3 位恒为 0b111（旧 504 模板是 0b110）。
  head[0] = (head[0] & 0xf8) | 0x07;
  const flag = opts.flag ?? randomBytes(1)[0];
  const pad = (8 - ((9 + tlv.length) % 8)) % 8;
  return Buffer.concat([head, Buffer.from([flag]), tlv, Buffer.alloc(pad)]);
}

/**
 * 生成官方形状的 524 字符 uskey。
 *
 * @param {string} qimei36 36 位 hex（大小写不敏感）
 * @param {string} busInfo `marvisAgentTag=...&...&originOpenID=...`（与请求头同一份）
 * @param {{
 *   nowMs?: number, sessionSec?: number, blob?: Buffer, rnd8?: Buffer,
 *   dev18?: Buffer, head8?: Buffer, flag?: number, tlvFirst?: number,
 *   appVersion?: string, processName?: string, deviceModel?: string,
 *   launcher?: string, logVersion?: number, sandboxFlag?: number
 * }} [opts] 仅测试/固定向量使用；正常调用只传前两个参数
 * @returns {string} 默认输入（10 字符产品版本）为 524 字符；版本字符串长度变化时长度会随之变化
 */
export function mintOfficialUskey(qimei36, busInfo, opts = {}) {
  if (typeof qimei36 !== "string" || !/^[0-9a-f]{36}$/i.test(qimei36.trim())) {
    throw new Error("官方 uskey 需要 36 位 hex 的 qimei36");
  }
  if (typeof busInfo !== "string" || !busInfo) {
    throw new Error("官方 uskey 需要 busInfo");
  }
  const qimei = qimei36.trim().toLowerCase();
  const dev18 = opts.dev18 ?? randomBytes(18);
  if (dev18.length !== 18) throw new Error(`dev18 必须 18 字节，收到 ${dev18.length}`);

  const tlv = buildOfficialTlv(busInfo, qimei, opts);
  const stream = buildStream(tlv, opts);
  return sealUskeyStream(stream, dev18);
}
