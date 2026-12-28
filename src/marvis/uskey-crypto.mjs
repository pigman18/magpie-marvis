// uskey 共用的加密/编码原语（504 与 524 两种 TLV 都走这一套）
//
// 结论来源与验证：
//   · 算法来自 MiraiHub（MIT）的纯 JS 504 实现（src/marvis/local-uskey.mjs 的历史来源）。
//   · 2026-12-27 用官方客户端抓到的 524 uskey 反向解密后，发现只有 TLV 布局不同，
//     外层加密完全一致；按官方字段重建 TLV 后，同一组随机量可逐字节复现官方 524。
//   · 外层 key 由 uskey 自带的 18 字节 dev18 派生，服务端不需要额外的设备密钥；
//     所以离线生成时 dev18 可以随机，只要 header 与密文使用同一份 dev18。
//
// 这是设备指纹签名算法，不访问网络；不要把它和 UAL 业务签名混用。

import { createCipheriv, createDecipheriv } from "node:crypto";

export const K_AES = Buffer.from("b3641ea93bf54cf4338bcd6c20121641", "hex");
export const K_TEA = Buffer.from("b3641ea93bf54cf4338bcd6c20164178", "hex");
export const C_CONST = Buffer.from("b3641e533bf54534358bcd6520111645", "hex");

/** uskey 的自定义 base64 字母表。注意 J/H/G 的顺序：`IJHG`，不是 `IJGH`。 */
export const ALPHA = "CDABEFIJHGKLOPMNQRSTWXUVYZabecdfighlmjpqknouyzvrstwx0312546978+/";
const STD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const ENCODE = {};
const DECODE = {};
for (let i = 0; i < 64; i += 1) {
  ENCODE[STD[i]] = ALPHA[i];
  DECODE[ALPHA[i]] = STD[i];
}

const DELTA = 0x9e3779b9;

function teaEncryptBlock(w0, w1, k) {
  let s = DELTA >>> 0;
  for (let i = 0; i < 16; i += 1) {
    w0 = (w0 + ((((w1 << 4) >>> 0) + k[0]) ^ ((w1 + s) >>> 0) ^ (((w1 >>> 5) + k[1]) >>> 0))) >>> 0;
    w1 = (w1 + ((((w0 << 4) >>> 0) + k[2]) ^ ((w0 + s) >>> 0) ^ (((w0 >>> 5) + k[3]) >>> 0))) >>> 0;
    s = (s + DELTA) >>> 0;
  }
  return [w0 >>> 0, w1 >>> 0];
}

function teaDecryptBlock(w0, w1, k) {
  let s = (DELTA * 16) >>> 0;
  for (let i = 0; i < 16; i += 1) {
    w1 = (w1 - ((((w0 << 4) >>> 0) + k[2]) ^ ((w0 + s) >>> 0) ^ (((w0 >>> 5) + k[3]) >>> 0))) >>> 0;
    w0 = (w0 - ((((w1 << 4) >>> 0) + k[0]) ^ ((w1 + s) >>> 0) ^ (((w1 >>> 5) + k[1]) >>> 0))) >>> 0;
    s = (s - DELTA) >>> 0;
  }
  return [w0 >>> 0, w1 >>> 0];
}

function teaBlock(block8, key, decrypt = false) {
  const k = [key.readUInt32BE(0), key.readUInt32BE(4), key.readUInt32BE(8), key.readUInt32BE(12)];
  const fn = decrypt ? teaDecryptBlock : teaEncryptBlock;
  const [w0, w1] = fn(block8.readUInt32BE(0), block8.readUInt32BE(4), k);
  const out = Buffer.alloc(8);
  out.writeUInt32BE(w0 >>> 0, 0);
  out.writeUInt32BE(w1 >>> 0, 4);
  return out;
}

export function xorBuf(a, b) {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i += 1) out[i] = a[i] ^ b[i % b.length];
  return out;
}

/** TEA dual-feedback：每块先用上一块密文 XOR，再 TEA，再用上一块明文 XOR。 */
export function teaDualfeedback(data, key = K_TEA) {
  if (data.length % 8) throw new Error(`tea_dualfeedback 需 8 字节对齐: ${data.length}`);
  const out = Buffer.alloc(data.length);
  let sPrev = Buffer.alloc(8);
  let cPrev = Buffer.alloc(8);
  for (let i = 0; i < data.length; i += 8) {
    const chunk = data.subarray(i, i + 8);
    const s = xorBuf(chunk, cPrev);
    const c = xorBuf(teaBlock(s, key), sPrev);
    c.copy(out, i);
    sPrev = s;
    cPrev = c;
  }
  return out;
}

export function teaDualfeedbackDecrypt(data, key = K_TEA) {
  if (data.length % 8) throw new Error(`tea_dualfeedback 需 8 字节对齐: ${data.length}`);
  const out = Buffer.alloc(data.length);
  let sPrev = Buffer.alloc(8);
  let cPrev = Buffer.alloc(8);
  for (let i = 0; i < data.length; i += 8) {
    const chunk = data.subarray(i, i + 8);
    const s = teaBlock(xorBuf(chunk, sPrev), key, true);
    xorBuf(s, cPrev).copy(out, i);
    sPrev = s;
    cPrev = chunk;
  }
  return out;
}

export function customBase64Encode(raw) {
  const std = raw.toString("base64");
  let out = "";
  for (const ch of std) out += ENCODE[ch] ?? ch;
  return out;
}

export function customBase64Decode(text) {
  let std = "";
  for (const ch of String(text)) std += DECODE[ch] ?? ch;
  return Buffer.from(std, "base64");
}

/**
 * 把明文 stream 封成 uskey：TEA → 与 dev18 派生的密钥循环 XOR → AES-128-CBC → header+base64。
 *
 * @param {Buffer} stream 8 字节头 + 1 字节 flag + TLV + 0~7 字节对齐补零
 * @param {Buffer} dev18 18 字节随机设备串（同时写进 header）
 * @returns {string}
 */
export function sealUskeyStream(stream, dev18) {
  if (dev18.length !== 18) throw new Error(`dev18 必须 18 字节，收到 ${dev18.length}`);
  if (stream.length % 8) throw new Error(`uskey stream 需 8 字节对齐，收到 ${stream.length}`);
  const raw = teaDualfeedback(stream);
  const ks = xorBuf(dev18.subarray(2, 18), C_CONST);
  const mixed = xorBuf(raw, ks);
  const cipher = createCipheriv("aes-128-cbc", K_AES, K_AES);
  const enc = Buffer.concat([cipher.update(mixed), cipher.final()]);
  const header = Buffer.concat([Buffer.from("030057040111", "hex"), dev18]);
  return customBase64Encode(Buffer.concat([header, enc]));
}

/**
 * `sealUskeyStream` 的逆操作（测试/诊断用）。
 *
 * @param {string} uskey
 * @returns {{ header: Buffer, dev18: Buffer, stream: Buffer }}
 */
export function openUskey(uskey) {
  const text = String(uskey || "").trim()
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new Error("uskey 含非法字符");
  if (text.length % 4) throw new Error(`uskey base64 长度不是 4 的倍数: ${text.length}`);
  const raw = customBase64Decode(text);
  if (raw.length < 25 || (raw.length - 24) % 16) {
    throw new Error(`uskey 原始长度非法: ${raw.length}`);
  }
  const header = raw.subarray(0, 6);
  if (header.toString("hex") !== "030057040111") {
    throw new Error(`uskey header 非法: ${header.toString("hex")}`);
  }
  const dev18 = raw.subarray(6, 24);
  const body = raw.subarray(24);
  const d = createDecipheriv("aes-128-cbc", K_AES, K_AES);
  // 关掉 Node 的自动去 padding：外层可能不是标准 PKCS#7，且这里要按原字节校验。
  d.setAutoPadding(false);
  let padded;
  try {
    padded = Buffer.concat([d.update(body), d.final()]);
  } catch (err) {
    throw new Error(`uskey AES 解密失败: ${err?.message ?? err}`);
  }
  const pad = padded[padded.length - 1];
  if (pad < 1 || pad > 16 || !padded.subarray(-pad).every((b) => b === pad)) {
    throw new Error(`uskey padding 非法: ${pad}`);
  }
  const mixed = padded.subarray(0, padded.length - pad);
  if (mixed.length % 8) throw new Error(`uskey stream 长度非法: ${mixed.length}`);
  const ks = xorBuf(dev18.subarray(2, 18), C_CONST);
  const stream = teaDualfeedbackDecrypt(xorBuf(mixed, ks));
  return { header, dev18, stream };
}
