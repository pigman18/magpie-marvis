// 设备级 4100404 风控冷却（0.4.1）
//
// 背景：2026-12-19 本机 0.4.0 触发 4100404 后，宿主仍在 2 分钟内轮换 6 个账号打了 13 次
// 403（每次都重新出网），越打冷却越长。4100404 是**设备级**判定：同一 guid 的所有账号
// 共享同一个设备指纹，换账号没有意义。所以这里按设备记录冷却，冷却期内 loader 直接本地
// 返回 403 risk_blocked，不再向任何上游发请求。
//
// 规则：
//   · 首次 4100404 → 冷却 10 分钟；
//   · 同一设备再次触发（上一轮冷却结束后仍保留退避轮次，保留窗口为 until + MAX_RISK_COOLDOWN_MS）
//     → 10 → 20 → 40 → 80 → 封顶 120 分钟；
//   · 冷却到期后 remaining 返回 0，但退避轮次继续保留，直到 `until + MAX_RISK_COOLDOWN_MS <= now`
//     才清理该键（重新从 10 分钟起算）；
//   · 冷却期内上游成功（2xx）→ clearRiskCooldown 删除该键，退避轮次归零。
//
// 状态文件：默认 `os.tmpdir()/magpie-marvis-cooldown.json`，`MARVIS_COOLDOWN_FILE` 可覆盖。
// `MARVIS_COOLDOWN_DISABLE=1` 时全部判定放行且不写状态（**仅测试用**）。
// 文件缺失 / 损坏 / 无权限时安全降级：视为无冷却，写失败不抛错。
//
// 并发说明：读写都用同步 fs，不做跨进程锁；两个进程同时「读-改-写」可能互相覆盖
// （最坏情况是少记一轮退避或冷却被覆盖，不会抛错也不会误拦），可接受。

import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

/** 首次 4100404 的冷却时长：10 分钟 */
export const DEFAULT_RISK_COOLDOWN_MS = 10 * 60_000
/** 退避封顶：2 小时 */
export const MAX_RISK_COOLDOWN_MS = 2 * 60 * 60_000

/** 自动重新申请凭证：窗口时长与窗口内最多生成次数（用尽即视为真正冷却） */
export const REGEN_WINDOW_MS = 10 * 60_000
export const REGEN_MAX = 3

/** 测试用：环境变量可覆盖窗口/上限 */
function regenWindowMs() {
  const v = Number(process.env.MARVIS_REGEN_WINDOW_MS)
  return Number.isFinite(v) && v > 0 ? v : REGEN_WINDOW_MS
}
export function regenMax() {
  const v = Number(process.env.MARVIS_REGEN_MAX)
  return Number.isFinite(v) && v >= 1 ? Math.floor(v) : REGEN_MAX
}

/** 退避轮次上限：10 / 20 / 40 / 80 / 120 分钟，之后保持 120 分钟 */
const MAX_ROUNDS = 5
const STATE_VERSION = 1

/** 仅测试用：`MARVIS_COOLDOWN_DISABLE=1` 时放行全部判定、不读写状态文件 */
function cooldownDisabled() {
  return String(process.env.MARVIS_COOLDOWN_DISABLE ?? "").trim() === "1"
}

/** 状态文件路径：`MARVIS_COOLDOWN_FILE` 覆盖，默认系统临时目录 */
function stateFile() {
  const custom = String(process.env.MARVIS_COOLDOWN_FILE ?? "").trim()
  return custom || join(tmpdir(), "magpie-marvis-cooldown.json")
}

function nowOf(now) {
  return typeof now === "number" && Number.isFinite(now) ? now : Date.now()
}

function emptyState() {
  return { version: STATE_VERSION, devices: {}, regen: {} }
}

/**
 * 设备冷却键：优先 `device:${guid}`，guid 为空时用 `qimei:${qimei36}`，
 * 都为空时用 `device:unknown`。同一 guid 的所有账号共享。
 *
 * @param {string} [guid]
 * @param {string} [qimei36]
 * @returns {string}
 */
export function deviceCooldownKey(guid, qimei36) {
  const g = String(guid ?? "").trim()
  if (g) return `device:${g}`
  const q = String(qimei36 ?? "").trim()
  if (q) return `qimei:${q}`
  return "device:unknown"
}

/** 读状态文件；缺失 / 损坏 / 无权限一律按空状态处理 */
function readState() {
  let raw
  try {
    raw = readFileSync(stateFile(), "utf8")
  } catch {
    return emptyState()
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyState()
    const devices =
      parsed.devices && typeof parsed.devices === "object" && !Array.isArray(parsed.devices)
        ? parsed.devices
        : {}
    const clean = {}
    for (const [key, value] of Object.entries(devices)) {
      // 状态文件可能被篡改/损坏：跳过会污染原型的键
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue
      if (!value || typeof value !== "object") continue
      const until = Number(value.until)
      const rounds = Number(value.rounds)
      if (!Number.isFinite(until) || until <= 0) continue
      if (!Number.isFinite(rounds) || rounds < 1) continue
      clean[key] = {
        rounds: Math.min(Math.floor(rounds), MAX_ROUNDS),
        until: Math.floor(until),
      }
    }
    const regen = {}
    if (parsed.regen && typeof parsed.regen === "object" && !Array.isArray(parsed.regen)) {
      for (const [key, value] of Object.entries(parsed.regen)) {
        if (key === "__proto__" || key === "constructor" || key === "prototype") continue
        if (!value || typeof value !== "object") continue
        const windowStart = Number(value.windowStart)
        const count = Number(value.count)
        if (!Number.isFinite(windowStart) || windowStart <= 0) continue
        if (!Number.isFinite(count) || count < 1) continue
        regen[key] = { windowStart: Math.floor(windowStart), count: Math.floor(count) }
      }
    }
    return { version: STATE_VERSION, devices: clean, regen }
  } catch {
    return emptyState()
  }
}

/** 写状态文件；失败（只读目录 / 路径是目录 / 权限不足）静默忽略，不抛错 */
function writeState(state) {
  try {
    const file = stateFile()
    try {
      mkdirSync(dirname(file), { recursive: true })
    } catch {
      /* 父目录建不出来就交给下面的 write 报错并被捕获 */
    }
    writeFileSync(file, JSON.stringify(state), "utf8")
    return true
  } catch {
    return false
  }
}

/** 退避轮次 → 冷却时长（10 → 20 → 40 → 80 → 120 封顶） */
function durationForRounds(rounds) {
  const r = Math.max(1, Math.min(Math.floor(rounds), MAX_ROUNDS))
  return Math.min(DEFAULT_RISK_COOLDOWN_MS * 2 ** (r - 1), MAX_RISK_COOLDOWN_MS)
}

/** 该条记录是否仍在「保留退避轮次」的窗口内（until + MAX > now） */
function retained(entry, now) {
  return Boolean(entry) && entry.until + MAX_RISK_COOLDOWN_MS > now
}

/**
 * 当前剩余冷却毫秒数；0 表示不在冷却中（或不保留旧轮次）。
 * 冷却到期但未超过保留窗口时返回 0，且保留退避轮次；超过窗口才清理该键。
 *
 * @param {string} [guid]
 * @param {string} [qimei36]
 * @param {number} [now]
 * @returns {number}
 */
export function riskCooldownRemainingMs(guid, qimei36, now = Date.now()) {
  if (cooldownDisabled()) return 0
  const t = nowOf(now)
  const key = deviceCooldownKey(guid, qimei36)
  const state = readState()
  const entry = state.devices[key]
  if (!entry) return 0
  if (t >= entry.until) {
    // 已到期：退避轮次保留到 until + MAX_RISK_COOLDOWN_MS，超过才清理。
    // 顺手清理同一文件里其他已过保留窗口的条目，避免状态文件无限增长。
    let changed = false
    for (const [k, v] of Object.entries(state.devices)) {
      if (v.until + MAX_RISK_COOLDOWN_MS <= t) {
        delete state.devices[k]
        changed = true
      }
    }
    if (changed) writeState(state)
    return 0
  }
  return entry.until - t
}

/**
 * 记录一次 4100404：为设备开启 / 延长冷却，返回新的冷却信息。
 *
 * 若该设备上一轮记录仍在保留窗口内（含冷却结束后 until + MAX 以内），退避轮次 +1 并翻倍；
 * 否则视为首次，从 10 分钟起算。
 *
 * @param {string} [guid]
 * @param {string} [qimei36]
 * @param {number} [now]
 * 若该设备**仍在当前冷却期内**（并发首波请求同时撞上 4100404）：不升级、不延长，
 * 直接返回当前剩余的冷却信息；避免同一波并发把退避轮次虚增。
 *
 * @returns {{ key: string, until: number, remainingMs: number, durationMs: number, rounds: number, disabled: boolean, persisted: boolean }}
 */
export function recordRiskBlock(guid, qimei36, now = Date.now()) {
  const key = deviceCooldownKey(guid, qimei36)
  if (cooldownDisabled()) {
    return { key, until: 0, remainingMs: 0, durationMs: 0, rounds: 0, disabled: true, persisted: false }
  }
  const t = nowOf(now)
  const state = readState()
  const prev = state.devices[key]
  if (prev && t < prev.until) {
    const remaining = prev.until - t
    return {
      key,
      until: prev.until,
      remainingMs: remaining,
      durationMs: remaining,
      rounds: prev.rounds,
      disabled: false,
      persisted: true,
    }
  }
  const rounds = retained(prev, t) ? Math.min(prev.rounds + 1, MAX_ROUNDS) : 1
  const durationMs = durationForRounds(rounds)
  const until = t + durationMs
  state.devices[key] = { rounds, until }
  const persisted = writeState(state)
  return { key, until, remainingMs: durationMs, durationMs, rounds, disabled: false, persisted }
}

/**
 * 上游成功（2xx）后调用：删除该设备冷却记录并归零退避轮次。
 * 没有该键时不写文件。
 *
 * @param {string} [guid]
 * @param {string} [qimei36]
 */
export function clearRiskCooldown(guid, qimei36) {
  if (cooldownDisabled()) return
  const key = deviceCooldownKey(guid, qimei36)
  const state = readState()
  if (!Object.prototype.hasOwnProperty.call(state.devices, key)) return
  delete state.devices[key]
  writeState(state)
}

/** 测试用：删除状态文件（清空全部冷却与退避轮次） */
export function resetCooldownState() {
  try {
    unlinkSync(stateFile())
  } catch {
    /* 文件不存在 / 无权限都忽略 */
  }
}

/** 窗口内已自动申请新凭证的次数（窗口过期按 0 算） */
export function regenCount(guid, qimei36, now = Date.now()) {
  if (cooldownDisabled()) return 0
  const key = deviceCooldownKey(guid, qimei36)
  const state = readState()
  const e = state.regen?.[key]
  if (!e) return 0
  const t = nowOf(now)
  if (t - e.windowStart >= regenWindowMs()) return 0
  return e.count
}

/**
 * 记一次「4100404 后自动申请新凭证」。窗口过期则重新开窗。
 * @returns {{ count: number, max: number, disabled: boolean, persisted: boolean }}
 */
export function recordRegen(guid, qimei36, now = Date.now()) {
  const max = regenMax()
  if (cooldownDisabled()) return { count: 1, max, disabled: true, persisted: false }
  const key = deviceCooldownKey(guid, qimei36)
  const t = nowOf(now)
  const state = readState()
  if (!state.regen) state.regen = {}
  let e = state.regen[key]
  if (!e || t - e.windowStart >= regenWindowMs()) e = { windowStart: t, count: 0 }
  e.count += 1
  state.regen[key] = e
  const persisted = writeState(state)
  return { count: e.count, max, disabled: false, persisted }
}

/** 上游成功（2xx）后调用：清掉该设备的自动申请计数 */
export function clearRegen(guid, qimei36) {
  if (cooldownDisabled()) return
  const key = deviceCooldownKey(guid, qimei36)
  const state = readState()
  if (!state.regen || !Object.prototype.hasOwnProperty.call(state.regen, key)) return
  delete state.regen[key]
  writeState(state)
}
