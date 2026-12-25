// tests/browser-linux.test.mjs —— Linux 隔离浏览器登录的离线锁
//
// 背景：Linux 上装了 Google Chrome 仍报「没有找到可用的 Chromium 内核浏览器」。
// 根因是候选路径把 ~/.config/google-chrome（profile 目录）当成了可执行文件，
// 而 Linux 的 Chrome 实际装在 /usr/bin/google-chrome 或 /opt/google/chrome/。
// 另外以 root 运行时 Chrome 必须加 --no-sandbox 才能启动。
//
// 全部离线：不启动真实浏览器。跑法：node --test tests/browser-linux.test.mjs

import test from "node:test"
import assert from "node:assert/strict"

import {
  browserCandidates,
  findBrowser,
  resetBrowserCache,
  linuxRunFlags,
  isolatedLoginArgs,
  _internal,
} from "../src/marvis/browser.mjs"

test("Linux 候选包含 Chrome/Chromium/Edge 的真实可执行路径，而不是 profile 目录", () => {
  const list = browserCandidates({ platform: "linux", env: { HOME: "/root", PATH: "" } })
  const paths = list.map((b) => b.path)
  assert.ok(paths.includes("/usr/bin/google-chrome"), "应包含 /usr/bin/google-chrome")
  assert.ok(paths.includes("/opt/google/chrome/google-chrome"), "应包含 /opt/google/chrome/google-chrome")
  assert.ok(paths.includes("/usr/bin/chromium"), "应包含 /usr/bin/chromium")
  assert.ok(paths.includes("/usr/bin/chromium-browser"), "应包含 /usr/bin/chromium-browser")
  assert.ok(paths.includes("/snap/bin/chromium"), "应包含 snap chromium")
  assert.ok(paths.includes("/usr/bin/microsoft-edge"), "应包含 linux Edge")
  assert.ok(
    !paths.some((p) => p.includes(".config/google-chrome")),
    "~/.config/google-chrome 是 profile 数据目录，不是浏览器可执行文件",
  )
  // Chrome 优先于 Chromium 和 Edge
  assert.equal(list[0].path, "/usr/bin/google-chrome")
})

test("Linux PATH 中的自定义安装位置也纳入候选并去重", () => {
  const list = browserCandidates({
    platform: "linux",
    env: { HOME: "/home/u", PATH: "/usr/local/bin:/usr/bin:/opt/custom" },
  })
  const paths = list.map((b) => b.path)
  assert.ok(paths.includes("/usr/local/bin/google-chrome"), "PATH 中的自定义 chrome 也要能找到")
  assert.ok(paths.includes("/opt/custom/chromium"), "PATH 中的自定义 chromium 也要能找到")
  // /usr/bin/google-chrome 在标准路径和 PATH 各出现一次，只能保留一条
  assert.equal(paths.filter((p) => p === "/usr/bin/google-chrome").length, 1)
})

test("findBrowser 在 Linux 上按存在性选出候选", () => {
  resetBrowserCache()
  try {
    const env = { HOME: "/root", PATH: "/usr/bin" }
    // 模拟只有 /opt/google/chrome/chrome 存在（Chrome .deb/.rpm 常见布局）
    const found = findBrowser({
      platform: "linux",
      env,
      exists: (p) => p === "/opt/google/chrome/chrome",
    })
    assert.deepEqual(found, { name: "Chrome", path: "/opt/google/chrome/chrome" })
  } finally {
    resetBrowserCache()
  }
})

test("findBrowser 在 Linux 上一个都没有时返回 null", () => {
  resetBrowserCache()
  try {
    const found = findBrowser({ platform: "linux", env: { HOME: "/root", PATH: "" }, exists: () => false })
    assert.equal(found, null)
  } finally {
    resetBrowserCache()
  }
})

test("linuxRunFlags：root 才加 --no-sandbox，非 Linux 不加参数", () => {
  const root = linuxRunFlags({ platform: "linux", uid: 0 })
  assert.ok(root.includes("--no-sandbox"), "root 必须加 --no-sandbox（否则 Chrome 拒绝启动）")
  assert.ok(root.includes("--disable-dev-shm-usage"), "小内存 VM 需要 --disable-dev-shm-usage")

  const user = linuxRunFlags({ platform: "linux", uid: 1000 })
  assert.ok(!user.includes("--no-sandbox"), "普通用户运行不需要关闭沙箱")
  assert.ok(user.includes("--disable-dev-shm-usage"))

  assert.deepEqual(linuxRunFlags({ platform: "win32", uid: 0 }), [])
  assert.deepEqual(linuxRunFlags({ platform: "darwin", uid: 0 }), [])
})

test("隔离浏览器启动参数：Linux root 才会带上 --no-sandbox", () => {
  const rootArgs = isolatedLoginArgs({ port: 9222, profile: "/tmp/p", platform: "linux", uid: 0 })
  assert.ok(rootArgs.includes("--remote-debugging-port=9222"))
  assert.ok(rootArgs.includes("--user-data-dir=/tmp/p"))
  assert.ok(rootArgs.includes("--no-sandbox"), "root 启动 Chrome 必须带 --no-sandbox")
  assert.ok(rootArgs.includes("--disable-dev-shm-usage"))
  assert.equal(rootArgs.at(-1), "about:blank", "最后一个参数必须是 about:blank，保证钩子先于导航装好")

  const userArgs = isolatedLoginArgs({ port: 9222, profile: "/tmp/p", platform: "linux", uid: 1000 })
  assert.ok(!userArgs.includes("--no-sandbox"), "普通用户保留 Chrome 沙箱")

  const winArgs = isolatedLoginArgs({ port: 9222, profile: "C:/tmp/p", platform: "win32", uid: 0 })
  assert.ok(!winArgs.includes("--no-sandbox"))
  assert.ok(!winArgs.includes("--disable-dev-shm-usage"))
})

test("内部导出一致（测试/诊断依赖）", () => {
  assert.equal(typeof _internal.linuxRunFlags, "function")
  assert.equal(_internal.linuxRunFlags, linuxRunFlags)
  assert.equal(_internal.isolatedLoginArgs, isolatedLoginArgs)
})