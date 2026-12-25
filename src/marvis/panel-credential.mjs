// 面板预填用：把本机客户端的 qimei36 写进插件自己的 panel/local-qimei.js。
//
// provider 面板运行在 sandbox="allow-scripts" 的 iframe 里（connect-src 'none'），
// 不能读本机文件；但面板静态文件由 magpie 从插件目录现读现发，所以宿主启动时把
// 本机读到的 qimei36 写成同目录下一个极小的脚本，面板设置框就能默认填入它，
// 方便用户复制到 Linux / Docker 环境手动填写。
//
// 该文件是运行时产物（.gitignore 忽略，也不在 npm 包里），只含设备标识 qimei36，
// 不含登录 token/cookie；写失败（只读安装目录等）不影响插件运行。

import { writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { qimei36Of } from "./fingerprint.mjs"

const OUT = fileURLToPath(new URL("../../panel/local-qimei.js", import.meta.url))

export function syncPanelLocalCredential() {
  let qimei = ""
  try {
    const v = String(qimei36Of() || "").trim().toLowerCase()
    if (/^[0-9a-f]{36}$/.test(v)) qimei = v
  } catch {
    qimei = ""
  }
  const body = `// generated at runtime by magpie-marvis (gitignored); local qimei36 for panel prefill\nwindow.__MARVIS_LOCAL_QIMEI__ = ${JSON.stringify(qimei)};\n`
  try {
    writeFileSync(OUT, body, "utf8")
    return true
  } catch {
    return false
  }
}
