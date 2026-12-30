// 卡片操作（auth.action）—— 「生成机器凭证」按钮
//
// magpie 的「卡片操作」：auth.usage 返回 actions 列表（按钮），用户点击时调 auth.action。
// 需要 magpie ≥ v0.1.5169 且插件输入里 magpie.cardActions 为 true（旧版/OpenCode 不显示）。
//
// 点击「生成机器凭证」：用整份伪造的自洽真机设备画像（qimei-fullfake.mjs，随机预设）
// 向 snowflake 申请一枚 qimei36 → 写入 ~/.cache/magpie/marvis-qimei36.json（qimei36Of 读它）
// → 返回 message 显示新值。

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { generateFullFakeQimei, PRESET_NAMES } from "../marvis/qimei-fullfake.mjs"
import { saveGeneratedQimei } from "../marvis/fingerprint.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_CONFIG = join(HERE, "..", "marvis", "qimei-default.json")

export const ACTION_GEN_QIMEI = "gen-qimei"
export const PRESETS = PRESET_NAMES

/** 卡片操作按钮列表（只有 magpie 支持 cardActions 时才给） */
export function cardActions(input) {
  if (!input?.magpie?.cardActions) return undefined
  return [
    {
      id: ACTION_GEN_QIMEI,
      label: "生成机器凭证",
      labels: { zh: "生成机器凭证", "zh-TW": "產生機器憑證" },
    },
  ]
}

/**
 * auth.action 钩子。
 * @param {{ generate?: typeof generateFullFakeQimei, configPath?: string }} [deps] 测试注入
 */
export function actionHook(deps = {}) {
  const generate = deps.generate || generateFullFakeQimei
  const configPath = deps.configPath || DEFAULT_CONFIG
  return async (getAuth, provider, { id } = {}) => {
    if (id !== ACTION_GEN_QIMEI) throw new Error(`未知操作: ${String(id)}`)
    const cfg = JSON.parse(readFileSync(configPath, "utf8"))
    const preset = PRESETS[Math.floor(Math.random() * PRESETS.length)]
    const r = await generate(cfg, { preset })
    const qimei36 = saveGeneratedQimei(r.qimei36, { preset, mac: r.mac })
    return {
      message: `已生成机器凭证 ${qimei36}（${preset}）并保存，下一个请求生效。`,
    }
  }
}
