// auth 对象装配 —— 各钩子摆到一起
//
// 数据字段（不是钩子，但决定 UI）：
//   icon           两处必须一致：这里 + package.json 的 magpie.icon
//   maxConcurrency 上游对 uskey 是按次扣的，并发 2 就够（多了只会互相抢配额）
//   maxAccounts    同一时间只让 magpie 用 1 个账号（其余作为 reserve）：In order
//                  在并发占满 lane 时会把请求摊到下一个账号，多账号同时活跃容易触发
//                  4100404；限制为 1 个账号可避免并发分散到多个账号
//   refreshLead    距到期多久开始调 refresh（token 30 天，提前 1 天）

import { PROVIDER, ICON, REFRESH_LEAD_MS, PLUGIN_OPTIONS } from "./context.mjs"
import { methods } from "./hooks/methods.mjs"
import { refreshHook } from "./hooks/refresh.mjs"
import { loaderHook } from "./hooks/loader.mjs"
import { usageHook } from "./hooks/usage.mjs"
import { actionHook } from "./hooks/action.mjs"

export function authHooks(input, options = {}) {
  return {
    provider: PROVIDER,
    icon: ICON,
    maxAccounts: 1,
    maxConcurrency: 2,
    refreshLead: REFRESH_LEAD_MS,
    methods: methods(),
    // provider 卡片里的开关（magpie 渲染成 Off/On，用户在编辑器里点一下即生效）
    options: PLUGIN_OPTIONS,
    refresh: refreshHook(),
    loader: loaderHook(input, options),
    usage: usageHook(input),
    action: actionHook(),
  }
}
