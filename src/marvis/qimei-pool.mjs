// 旧机器凭证池（qimei36 history）
//
// 目的：风控后的 4100404 不必总是申请一枚新凭证。
//   · 每次命中原生 4100404 时，把当前凭证和 blockedAt 记录进池；
//   · 需要新凭证时，优先从池里找 blockedAt 超过 24 小时的“最旧”凭证，
//     用当前请求重试来验证；验证成功直接恢复为当前凭证，失败则更新 blockedAt 并申请新凭证。
//   · 旧凭证验证不计入 10 分钟 3 次的自动申请次数（由 loader 控制）。
//
// 池文件默认与当前 qimei 缓存同目录：marvis-qimei36.pool.json；
// 可用 MAGPIE_MARVIS_QIMEI_POOL_FILE 覆盖（测试用）。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { generatedQimeiFile } from "./fingerprint.mjs"

/** 旧凭证至少风控冷却多久后，才可以尝试复用（2026-12-31 实测约 24 小时） */
export const QIMEI_RECYCLE_AFTER_MS = 24 * 60 * 60_000

const QIMEI36_RX = /^[0-9a-f]{36}$/i
const POOL_VERSION = 1
const MAX_POOL_ITEMS = 128

/** 测试/未来调整用：环境变量覆盖 24 小时门槛 */
export function recycleAfterMs() {
  const v = Number(process.env.MARVIS_QIMEI_RECYCLE_MS)
  return Number.isFinite(v) && v >= 0 ? v : QIMEI_RECYCLE_AFTER_MS
}

/** 旧凭证池文件路径：显式 env → 与生成缓存同目录的 *.pool.json */
export function qimeiPoolFile() {
  const custom = String(process.env.MAGPIE_MARVIS_QIMEI_POOL_FILE ?? "").trim()
  if (custom) return custom
  const base = generatedQimeiFile()
  return /\.json$/i.test(base) ? base.replace(/\.json$/i, ".pool.json") : `${base}.pool.json`
}

function validQimei(v) {
  return QIMEI36_RX.test(String(v ?? "").trim())
}

function normGuid(v) {
  return String(v ?? "").trim().toLowerCase()
}

function readPoolFile() {
  const file = qimeiPoolFile()
  if (!existsSync(file)) return { version: POOL_VERSION, items: [] }
  try {
    const doc = JSON.parse(readFileSync(file, "utf8"))
    const raw = Array.isArray(doc) ? doc : Array.isArray(doc?.items) ? doc.items : []
    const items = []
    const seen = new Set()
    for (const entry of raw) {
      const qimei36 = String(entry?.qimei36 ?? "").trim().toLowerCase()
      const blockedAt = Number(entry?.blockedAt)
      if (!validQimei(qimei36) || seen.has(qimei36) || !Number.isFinite(blockedAt) || blockedAt <= 0) continue
      seen.add(qimei36)
      items.push({
        qimei36,
        blockedAt: Math.floor(blockedAt),
        guid: normGuid(entry?.guid),
        preset: typeof entry?.preset === "string" ? entry.preset : null,
        mac: typeof entry?.mac === "string" ? entry.mac : null,
      })
    }
    return { version: POOL_VERSION, items }
  } catch {
    return { version: POOL_VERSION, items: [] }
  }
}

function writePoolFile(items) {
  const file = qimeiPoolFile()
  mkdirSync(dirname(file), { recursive: true })
  // 只保留最近的 MAX_POOL_ITEMS 条，避免文件无限增长；旧的本来也随时可复用。
  const trimmed = [...items].sort((a, b) => b.blockedAt - a.blockedAt).slice(0, MAX_POOL_ITEMS)
  writeFileSync(file, JSON.stringify({ version: POOL_VERSION, items: trimmed }, null, 2) + "\n", "utf8")
}

/** 当前生成缓存里的 meta（preset/mac），仅当缓存 qimei 与传入值一致时使用 */
function currentCacheMeta(qimei36) {
  try {
    const j = JSON.parse(readFileSync(generatedQimeiFile(), "utf8"))
    const v = String(j?.qimei36 ?? "").trim().toLowerCase()
    if (v === qimei36) {
      return {
        preset: typeof j?.preset === "string" ? j.preset : null,
        mac: typeof j?.mac === "string" ? j.mac : null,
      }
    }
  } catch {
    /* 没有缓存或格式不对 */
  }
  return { preset: null, mac: null }
}

/**
 * 记录一枚被 4100404 拒绝的凭证；同一 qimei 只保留一条，重复记录刷新 blockedAt。
 * meta.guid 用于按设备分桶（旧记录无 guid 时仍兼容可用）。
 * @returns {null | {qimei36:string, blockedAt:number, guid:string, preset:string|null, mac:string|null}} | null
 */
export function recordBlockedQimei(qimei36, meta = {}, now = Date.now()) {
  const v = String(qimei36 ?? "").trim().toLowerCase()
  if (!validQimei(v)) return null
  const t = Number.isFinite(Number(now)) && Number(now) > 0 ? Math.floor(Number(now)) : Date.now()
  const pool = readPoolFile()
  const idx = pool.items.findIndex((x) => x.qimei36 === v)
  const fallback = currentCacheMeta(v)
  const entry = {
    qimei36: v,
    blockedAt: t,
    guid: meta.guid !== undefined ? normGuid(meta.guid) : idx >= 0 ? pool.items[idx].guid : "",
    preset: typeof meta.preset === "string" ? meta.preset : idx >= 0 ? pool.items[idx].preset : fallback.preset,
    mac: typeof meta.mac === "string" ? meta.mac : idx >= 0 ? pool.items[idx].mac : fallback.mac,
  }
  if (idx >= 0) pool.items[idx] = entry
  else pool.items.push(entry)
  writePoolFile(pool.items)
  return entry
}

/**
 * 取一枚已超过冷却门槛、最旧的旧凭证；exclude 用于排除当前生效凭证。
 * guid 提供时只匹配同一 guid（无 guid 的旧条目视为兼容全局）。
 */
export function takeRecyclableQimei({ now = Date.now(), exclude = "", guid = "" } = {}) {
  const t = Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now()
  const skip = String(exclude ?? "").trim().toLowerCase()
  const scope = normGuid(guid)
  const minAge = recycleAfterMs()
  const candidates = readPoolFile().items
    .filter((x) => x.qimei36 !== skip && t - x.blockedAt >= minAge)
    .filter((x) => !scope || !x.guid || x.guid === scope)
    .sort((a, b) => a.blockedAt - b.blockedAt || a.qimei36.localeCompare(b.qimei36))
  return candidates[0] ?? null
}

/** 旧凭证验证成功 → 从池中移除（之后若再被风控会重新记录） */
export function removePooledQimei(qimei36, guid = "") {
  const v = String(qimei36 ?? "").trim().toLowerCase()
  if (!validQimei(v)) return false
  const scope = normGuid(guid)
  const pool = readPoolFile()
  const next = pool.items.filter(
    (x) => !(x.qimei36 === v && (!scope || !x.guid || x.guid === scope)),
  )
  if (next.length === pool.items.length) return false
  writePoolFile(next)
  return true
}

/** 测试/调试：读取当前池 */
export function readQimeiPool() {
  return readPoolFile()
}
