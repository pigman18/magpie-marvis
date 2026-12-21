#!/usr/bin/env node
// 发布到 npm；仓库里的 package.json.name 就是 npm 包名（和社区插件一致）。
// magpie 的市场从 GitHub 仓库的 package.json 读 name，再向 npm 查同名包并核对
// repository；两边名字不一致时它会退回从 GitHub 仓库安装（来源不显示 npm）。
// 用法：npm run publish:npm
//
// CI=true 时，npm 报「同版本已存在」（E409 / previously staged）按成功处理：
// 本地 release.mjs --npm 可能已经发过，tag 触发的 workflow 不该因此变红。
// 本地仍报错并提示 bump。

import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"

const PUBLISH_AS = "@pigman18/magpie-marvis"
const file = new URL("../package.json", import.meta.url)
const pkg = JSON.parse(readFileSync(file, "utf8"))
if (pkg.name !== PUBLISH_AS) {
  console.error(`\n✗ package.json 的 name 是 ${pkg.name}，应为 ${PUBLISH_AS}\n`)
  process.exit(1)
}
{
  const r = spawnSync("npm publish --access public --registry https://registry.npmjs.org", { shell: true, encoding: "utf8" })
  if (r.stdout) process.stdout.write(r.stdout)
  if (r.stderr) process.stderr.write(r.stderr)
  if (r.status !== 0) {
    const text = `${r.stdout ?? ""}${r.stderr ?? ""}`
    const exists = /E409|previously staged|EPUBLISHCONFLICT|cannot publish over/i.test(text)
    if (exists && process.env.CI === "true") {
      console.warn(`\n! npm 已有 ${PUBLISH_AS}@${pkg.version}，按已发布处理（CI）\n`)
      process.exitCode = 0
    } else {
      console.error(
        `\n✗ npm 发布失败：${PUBLISH_AS}@${pkg.version}\n` +
          `  如果 npm 说版本已存在（E409 / EPUBLISHCONFLICT / cannot publish over），先 bump version 再重试。\n` +
          `  原始退出码：${r.status ?? "?"}\n`,
      )
      process.exitCode = 1
    }
  }
}
