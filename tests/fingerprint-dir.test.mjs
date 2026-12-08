// tests/fingerprint-dir.test.mjs —— native 目录解析：稳定根 + 自动取最高版本
//
// 背景：客户端会静默升级，旧版本目录会被删。若 MARVIS_NATIVE_DIR 写死到
// Application\1.60.3700.78\win32-native，升级后就会出票失败。
// 这里锁住三件事：
//   1. 显式旧版本目录 → 自动解析到同根下最高版本；
//   2. MARVIS_CLIENT_ROOT 指安装根 → 取最高版本；
//   3. 非常规 custom/win32-native 目录仍可直接用。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { REQUIRED, resolveNativeDir } from "../src/marvis/fingerprint.mjs"

function makeNative(root, version) {
  const dir = join(root, "Application", version, "win32-native")
  mkdirSync(dir, { recursive: true })
  for (const name of REQUIRED) writeFileSync(join(dir, name), "")
  return dir
}

function withEnv(patch, fn) {
  const old = {}
  for (const [key, value] of Object.entries(patch)) {
    old[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return fn()
  } finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test("MARVIS_NATIVE_DIR 指向旧版本时，自动取同根下最高版本", () => {
  const root = mkdtempSync(join(tmpdir(), "marvis-native-"))
  try {
    const oldDir = makeNative(root, "1.60.3700.78")
    const newDir = makeNative(root, "1.60.3800.92")
    withEnv({ MARVIS_NATIVE_DIR: oldDir, MARVIS_CLIENT_ROOT: undefined }, () => {
      assert.equal(resolveNativeDir(), newDir)
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("MARVIS_CLIENT_ROOT 指安装根时，取最高版本", () => {
  const root = mkdtempSync(join(tmpdir(), "marvis-native-"))
  try {
    makeNative(root, "1.0.0")
    const newDir = makeNative(root, "2.0.0")
    withEnv({ MARVIS_NATIVE_DIR: undefined, MARVIS_CLIENT_ROOT: root }, () => {
      assert.equal(resolveNativeDir(), newDir)
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("MARVIS_NATIVE_DIR 指向 Application 目录也能解析", () => {
  const root = mkdtempSync(join(tmpdir(), "marvis-native-"))
  try {
    makeNative(root, "1.0.0")
    const newDir = makeNative(root, "3.0.0")
    withEnv({ MARVIS_NATIVE_DIR: join(root, "Application"), MARVIS_CLIENT_ROOT: undefined }, () => {
      assert.equal(resolveNativeDir(), newDir)
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("非常规 custom/win32-native 目录仍然直接可用", () => {
  const root = mkdtempSync(join(tmpdir(), "marvis-native-"))
  try {
    const custom = join(root, "custom", "win32-native")
    mkdirSync(custom, { recursive: true })
    for (const name of REQUIRED) writeFileSync(join(custom, name), "")
    withEnv({ MARVIS_NATIVE_DIR: custom, MARVIS_CLIENT_ROOT: undefined }, () => {
      assert.equal(resolveNativeDir(), custom)
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("旧的失效路径会回退到 MARVIS_CLIENT_ROOT", () => {
  const root = mkdtempSync(join(tmpdir(), "marvis-native-"))
  try {
    const newDir = makeNative(root, "4.0.0")
    withEnv(
      {
        MARVIS_NATIVE_DIR: join(root, "Application", "9.9.9", "win32-native"),
        MARVIS_CLIENT_ROOT: root,
      },
      () => {
        assert.equal(resolveNativeDir(), newDir)
      },
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
