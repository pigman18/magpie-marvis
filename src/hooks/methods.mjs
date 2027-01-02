// ② auth.methods —— 两条登录路
//
//   A. QQ / 微信 授权：自己起一个**隔离浏览器**（一次性 profile、伪装客户端 UA、
//      抹掉 navigator.webdriver），用户在窗口里授权，插件在 CDP 的**请求阶段**拦下回调，
//      再带本机 guid 把 code 换一次。
//      → `{ url, opened: true, method: "auto", callback }`
//        `opened: true` 让 magpie **不要**再开系统默认浏览器（否则弹两个窗口）。
//
//   B. 从本机 Marvis 导入：装了客户端且登录过的人，直接读进程内存里的登录态。
//      → 同样 `opened: true` + `method: "auto"`，整个登录就是「点一下 → 读内存 → 成功」。
//
// ⚠ `authorize()` 必须**立刻**返回 —— 真正等用户的是 `callback()`。
//   在这里 await 登录会和 magpie 双向死锁（HOOKS §四·陷阱1）。
//   `findBrowser()` 要查十几次注册表（实测 1.4 秒），必须放在 callback 里。
//
// ⚠⚠ `-109 RC_PARAMS_INVALID` 的根因（已修）：`marvis_oauth` 是**参数检查**失败，
//   最常见的是**缺设备 guid**。实测：缺 guid → 恒定 -109；带 `Ual-Access-Guid`
//   （或 `.qq.com` 的 `guid` cookie）后，假 code / 已消费 code 变成 `-107 RC_NO_AUTH_ERR`。
//   官方成功路径是「回调 → 302 + Set-Cookie 写入登录态」，不是 JSON 响应体。
//
//   所以现在：`browser.mjs` 用 CDP `Fetch.requestPaused` 在 **Request 阶段**拦下回调
//   （请求不出网，code 保持未使用），再 `Fetch.fulfillRequest` 一张静态完成页，
//   把回调地址交回来；这里只调 `parseCallback(callbackUrl, body, { loginType, guid })`，
//   由 Node 带 guid 换**唯一那一次**。`body` 恒为空 —— 没有「回调页正文」这回事。

import { PROVIDER, LOGIN_TYPE } from "../context.mjs"
import { authorizeUrl, parseCallback, deviceGuid, pastedInputOf, stateOf, extractCode } from "../marvis/login.mjs"
import { createDeviceRegistry, newDeviceGuid, stateOfUrl } from "../marvis/device.mjs"
import { openIsolatedLogin, findBrowser } from "../marvis/browser.mjs"
import { resolveAccount } from "../account-name.mjs"
import { importFromDesktop, desktopAvailable } from "../marvis/desktop.mjs"
import { fetchUserProfile, accountLabel } from "../marvis/profile.mjs"
import { runLoginInit } from "../marvis/login-init.mjs"
import { getClientAccount, resolveClientAccount, maskOpenid } from "../marvis/client-login.mjs"
import { generateNasState, buildNasAuthorizeUrl, extractNasToken, claimNasLogin } from "../marvis/nas.mjs"

/**
 * 登录过程中的 state → 虚拟设备 guid。
 *
 * ⚠ 不能用一个模块级 `currentGuid`：宿主在同一进程里同时服务多个账号，
 *   两个登录窗口并行时就会串号。按 OAuth state 分开存，天然隔离。
 */
const pendingDevices = createDeviceRegistry()

/**
 * 手动粘贴那条路的 state → guid。
 *
 * 它比自动流程慢（用户要扫码、再把地址栏复制回来），10 分钟不够，给 30 分钟。
 * 仍然一次性：同一条回调地址换过一次就作废。
 */
const pendingManual = createDeviceRegistry({ ttlMs: 30 * 60_000 })

/** 回调地址判据：跳到 marvis_oauth 且带 code= */
const CALLBACK = /marvis_client_login\/marvis_oauth\?[^#]*\bcode=/i

/**
 * CDP `Fetch.enable` 的拦截模式（`*` = 任意长度）。
 * ⚠ 故意放松到「路径里含 marvis_oauth」：判据漏一个只会让 code 被浏览器消费（之后换成 `-107`），
 *   而授权页自己的地址里虽然也带这个字样，路径却是百分号编码的 —— 由 `isCallbackUrl` 再筛一次。
 */
const CALLBACK_PATTERN = "*marvis_oauth*"

/** `-109` 的可执行提示：参数检查没通过，最常见是缺 guid */
const PARAM_HINT =
  "  [提示] 服务端参数检查未通过（最常见是缺设备 guid）。这不是 code 过期，" +
  "请把这条提示带到 https://github.com/pigman18/magpie-marvis 反馈；也可以改用「从本机 Marvis 导入」——装了客户端并在里面登录过就能一键导入。"

/** 拦截没生效（浏览器自己把回调请求发了出去）时的追加提示 */
const NOT_INTERCEPTED_HINT =
  "（本次未能在请求发出前拦下回调，code 很可能已被浏览器消费 —— 换个 Chromium 内核浏览器再试）"

/**
 * 登录成功时给宿主的字段。
 * `accountId` 是**名字**（卡片上显示），`uid` 是身份（HOOKS §八）。
 * ⚠ `refresh` 必须有 —— 缺了它 magpie 不会把账号写进 plugin-auth.json，
 *   表现是「登录显示成功，但界面说无法列出账号」。
 */
export function authOf(acct) {  const { accountId, uid } = resolveAccount({
    name: acct.nickname ?? "",
    phone: "",
    urn: acct.openid,
  })
  // 卡片名带登录方式：QQ·昵称 / 微信·昵称
  // platform 只在 NAS 登录（loginType=6）时由扫码方式决定（QQ→"1" / 微信→"2"），否则跟随 loginType
  const label = accountLabel(acct.nickname, acct.platform ?? acct.loginType) || accountId
  return {
    type: "success",
    access: acct.accessToken,
    // token 30 天有效，refresh 会成对轮换 —— 这里存自己，refresh 钩子负责换新
    refresh: acct.refreshToken || acct.accessToken,
    expires: acct.expiresAt ?? 0,
    ...(label ? { accountId: label } : {}),
    ...(uid ? { uid } : {}),
    // 落盘的额外字段：模型请求随时要用
    metadata: {
      openid: acct.openid,
      guid: acct.guid ?? deviceGuid(),
      loginType: acct.loginType ?? "1",
      nickname: acct.nickname ?? "",
      ...(acct.nas === true ? { nas: true } : {}),
      ...(acct.platform ? { platform: acct.platform } : {}),
    },
  }
}

/**
 * 补昵称/头像：拿不到就用原值，**绝不阻塞登录**。
 * QQ 号拿不到（Marvis 只给 openid），这里只取 `nick_name`。
 *
 * @param {any} acct
 * @param {"QC" | "WX"} loginType
 */
async function withProfile(acct, loginType) {
  try {
    const profile = await fetchUserProfile(acct, { loginType })
    if (!profile) return acct
    return {
      ...acct,
      nickname: profile.nickname || acct.nickname,
      avatar: profile.avatar || acct.avatar,
    }
  } catch {
    return acct
  }
}

/**
 * 登录成功后补发官方客户端同款 `/v3` 初始化请求（配置/开关/记录白名单/自定义模型列表）。
 * 失败绝不阻塞登录；结果摘要见 `~/.cache/magpie/marvis-login-init.json`。
 *
 * @param {any} acct
 * @param {"QC" | "WX"} loginType
 */
async function withLoginInit(acct, loginType) {
  const loginTypeCode = String(acct.loginType ?? LOGIN_TYPE[loginType] ?? "1")
  try {
    await runLoginInit({ ...acct, loginType: loginTypeCode })
  } catch {
    // runLoginInit 自身已吞掉错误，这里只是双保险
  }
  return acct
}

/** 授权页登录（QQ / 微信），走隔离浏览器 */
function oauthLogin(loginType, label, instructions) {  return {
    type: "oauth",
    label,
    async authorize() {
      // ⚠ 每个账号一个独立 guid，而不是共用本机 svid —— 否则新号登录会把旧号顶掉
      const guid = newDeviceGuid()
      const url = authorizeUrl(loginType, guid)
      // 用 QQ/微信 回传的 state 关联这次登录与 guid（WX 的 state 本身就是 guid）
      const state = stateOfUrl(url) || guid
      pendingDevices.remember(state, guid)

      return {
        url,
        // 我们自己开隔离浏览器，magpie 不要再开系统默认浏览器
        opened: true,
        method: "auto",
        instructions,
        async callback(_url, _input, signal) {
          const browser = findBrowser()
          if (!browser) {
            throw new Error(
              process.platform === "linux"
                ? "没有找到可用的 Chromium 内核浏览器（Google Chrome / Chromium / Edge）。" +
                    "Linux 请先安装 Google Chrome 或 Chromium（或改用「QQ / 微信登录（粘贴回调地址）」）。"
                : "没有找到可用的 Chromium 内核浏览器（Chrome / Edge / 360 / QQ 浏览器都行）。" +
                    "请装一个，或改用「从本机 Marvis 导入」。",
            )
          }

          // 起隔离浏览器 → 在**请求阶段**拦下回调（请求不出网，code 不会被消费）
          const { url: callbackUrl, body, intercepted } = await openIsolatedLogin({
            browser,
            url,
            match: CALLBACK,
            pattern: CALLBACK_PATTERN,
            timeoutMs: 5 * 60_000,
            signal,
          })

          // 取回这次登录专属的虚拟设备 guid
          const callbackState = stateOfUrl(callbackUrl)
          const virtualGuid = pendingDevices.take(callbackState) || (loginType === "WX" ? callbackState : "")
          if (!virtualGuid) {
            throw new Error(
              "登录流程已失效（找不到这次登录的设备标识）。请重新点一次登录，" +
                "或改用「从本机 Marvis 导入」。",
            )
          }

          /** @type {any} */
          let acct
          try {
            // ⚠ guid 必须是**这次登录生成的那个**：token 会绑定到它
            acct = await parseCallback(callbackUrl, body, { loginType, guid: virtualGuid })
            acct = await withProfile({ ...acct, guid: virtualGuid }, loginType)
            acct = await withLoginInit(
              { ...acct, guid: virtualGuid, loginType: acct.loginType ?? LOGIN_TYPE[loginType] ?? "1" },
              loginType,
            )
          } catch (err) {
            const msg = String(err?.message ?? err)
            // -109 = 参数检查没过（不该再出现；出现就是真 bug，别让用户误以为是 code 过期）
            const paramHint = /-109|RC_PARAMS_INVALID/.test(msg) ? PARAM_HINT : ""
            throw new Error(msg + paramHint + (intercepted ? "" : NOT_INTERCEPTED_HINT))
          }
          return authOf({ ...acct, guid: virtualGuid, loginType: acct.loginType ?? LOGIN_TYPE[loginType] ?? "1" })
        },
      }
    },
  }
}

/**
 * 手动粘贴回调地址（无头 / NAS 场景）。
 *
 * 与 `oauthLogin` 的区别只有两点：
 *   1. **不**自己开浏览器 —— 返回 `method: "code"`，宿主把授权页交给用户自己的浏览器，
 *      登录完由宿主收一段粘贴进来的文本；
 *   2. guid 从**粘贴回来的 state** 反查（QQ 的 state 是随机小数，微信的 state 就是 guid）。
 *
 * ⚠ guid 必须与授权那次同一个：缺 → `-109`，不是授权那台设备 → `-107`。
 * ⚠ 不设 `opened: true` —— 设了宿主就不会弹页，用户看不到二维码。
 * ⚠ `callback` 的参数形态两种都认（见 `pastedInputOf`）。
 */
function manualPasteLogin(loginType, label, instructions) {
  return {
    type: "oauth",
    label,
    async authorize() {
      const guid = newDeviceGuid()
      const url = authorizeUrl(loginType, guid)
      pendingManual.remember(stateOfUrl(url) || guid, guid)
      return {
        url,
        method: "code",
        instructions,
        async callback(a, b) {
          const pasted = pastedInputOf(a, b)
          if (!pasted) {
            throw new Error(
              "没有收到回调地址：登录完请把浏览器地址栏里那条 `…marvis_oauth?code=…&state=…` 整条粘贴回来。",
            )
          }
          // ⚠ 先确认里面真有 code，再动 registry：空输入/贴错东西时不许把这次登录作废，
          //   否则用户连一次重试的机会都没有（维护者 #9 评审第 1 点）
          if (!extractCode(pasted)) {
            throw new Error(
              "粘贴的内容里没有 code：请把地址栏里那条 `…marvis_oauth?login_type=…&code=…&state=…` 整条复制。",
            )
          }
          const state = stateOf(pasted)
          if (!state) {
            throw new Error("粘贴的内容里没有 state：请重新复制地址栏里那条回调地址。")
          }
          // 微信的 state 本身就是 guid，QQ 的只能靠 authorize() 那次暂存
          const guid =
            pendingManual.take(state) || (loginType === "WX" && /^[0-9a-f]{32}$/i.test(state) ? state : "")
          if (!guid) {
            throw new Error("登录流程已失效（找不到这次登录的设备标识）。请重新点一次登录。")
          }
          try {
            const acct = await withProfile(await parseCallback(pasted, "", { loginType, guid }), loginType)
            const withType = { ...acct, guid, loginType: acct.loginType ?? LOGIN_TYPE[loginType] ?? "1" }
            await withLoginInit(withType, loginType)
            return authOf(withType)
          } catch (err) {
            // 换取失败（网络/上游抖动/上游临时错误）：把 state→guid 放回去，允许同一条回调地址重试
            pendingManual.remember(state, guid)
            throw err
          }
        },
      }
    },
  }
}

/** 最近一次手动粘贴 NAS 登录的 guid（30 分钟有效，claim 成功即清空） */
let lastNas = { guid: "", at: 0 }
const NAS_LOGIN_TTL_MS = 30 * 60_000

/** NAS 回调地址判据：`oauth.html?nas_token=…`（页面本身 404 正常） */
export const NAS_CALLBACK = /oauth\.html\?[^#]*\bnas_token=/i
export const NAS_CALLBACK_PATTERN = "*oauth.html*"

/** 领取 NAS token 后的统一收尾：补资料、生成 authOf 结果 */
async function finishNasLogin(nasToken, guid, loginType) {
  const acct = await claimNasLogin(nasToken, guid)
  const prof = await withProfile(
    { ...acct, loginType: "6" },
    loginType === "QC" ? "QC" : "WX",
  ).catch(() => acct)
  return authOf({
    ...acct,
    nickname: prof.nickname || acct.nickname,
    avatar: prof.avatar || acct.avatar,
    guid,
    loginType: "6",
    nas: true,
    platform: loginType === "WX" ? "2" : "1",
    refreshToken: "",
  })
}

/**
 * NAS 扫码登录（loginType=6）—— 自动浏览器抓取。
 * authorize → 授权页 URL（含 callback_url 密文 + sha256 sign）
 * 用户在隔离浏览器里扫码确认 → CDP 在 Request 阶段拦下 oauth.html?nas_token=…
 * → claimNasLogin → /v3/marvis_nas_login_claim
 */
function nasBrowserLogin(loginType, label, instructions) {
  return {
    type: "oauth",
    label,
    async authorize() {
      const guid = newDeviceGuid()
      const state = generateNasState()
      const url = buildNasAuthorizeUrl(loginType, guid, state)
      return {
        url,
        opened: true,
        method: "auto",
        instructions,
        async callback(_url, _input, signal) {
          const browser = findBrowser()
          if (!browser) {
            throw new Error(
              "没有找到可用的 Chromium 内核浏览器（Chrome / Edge / 360 / QQ 浏览器都行）。" +
                "请装一个，或改用「QQ / 微信 扫码登录（NAS 方式 · 粘贴回调地址）」。",
            )
          }
          const { url: callbackUrl, intercepted } = await openIsolatedLogin({
            browser,
            url,
            match: NAS_CALLBACK,
            pattern: NAS_CALLBACK_PATTERN,
            timeoutMs: 5 * 60_000,
            signal,
          })
          const nasToken = extractNasToken(callbackUrl)
          if (!nasToken) {
            throw new Error("没有从回调地址里拿到 nas_token：请重新扫码，或改用粘贴回调地址。")
          }
          try {
            return await finishNasLogin(nasToken, guid, loginType)
          } catch (err) {
            throw new Error(
              `NAS 方式登录失败：${String(err?.message ?? err)}` +
                (intercepted ? "" : "（回调未被浏览器拦截，nas_token 可能已失效）"),
            )
          }
        },
      }
    },
  }
}

/**
 * NAS 扫码登录（loginType=6）—— 手动粘贴回调地址（无浏览器 / 无头环境兜底）。
 * authorize → 授权页 URL；用户扫码后粘贴 `oauth.html?nas_token=…` → claimNasLogin。
 */
function nasManualLogin(loginType, label, instructions) {
  return {
    type: "oauth",
    label,
    async authorize() {
      const guid = newDeviceGuid()
      const state = generateNasState()
      const url = buildNasAuthorizeUrl(loginType, guid, state)
      lastNas = { guid, at: Date.now() }
      return {
        url,
        method: "code",
        instructions,
        async callback(a, b) {
          const pasted = pastedInputOf(a, b)
          const nasToken = extractNasToken(pasted)
          if (!nasToken) {
            throw new Error(
              "粘贴的内容里没有 nas_token：扫码确认后请把浏览器地址栏那条 `…oauth.html?nas_token=…` 整条粘贴回来（或只贴 nas_token 本身）。",
            )
          }
          const guid =
            lastNas.guid && Date.now() - lastNas.at <= NAS_LOGIN_TTL_MS ? lastNas.guid : newDeviceGuid()
          let result
          try {
            result = await finishNasLogin(nasToken, guid, loginType)
          } catch (err) {
            throw new Error(`NAS 方式登录失败：${String(err?.message ?? err)}`)
          }
          lastNas = { guid: "", at: 0 }
          return result
        },
      }
    },
  }
}

export function methods() {
  return [
    // ── 优先：NAS 扫码登录（loginType=6，不用 qimei/uskey，浏览器自动抓取回调） ──
    nasBrowserLogin(
      "QC",
      "QQ 扫码登录（NAS 方式 · 自动抓取）",
      "1) 会打开一个独立的浏览器窗口并显示 QQ 授权二维码\n" +
        "2) 用手机 QQ 扫码并确认授权\n" +
        "3) 插件会在浏览器里自动拦下 nas_token，窗口关闭后回到 magpie 即可",
    ),
    nasBrowserLogin(
      "WX",
      "微信扫码登录（NAS 方式 · 自动抓取）",
      "1) 会打开一个独立的浏览器窗口并显示微信授权二维码\n" +
        "2) 用手机微信扫码并确认授权\n" +
        "3) 插件会在浏览器里自动拦下 nas_token，窗口关闭后回到 magpie 即可",
    ),
    oauthLogin(
      "QC",
      "QQ 登录",
      "1) 会打开一个**独立的**浏览器窗口（不碰你日常浏览器）\n" +
        "2) 用你的 QQ 登录并确认授权\n" +
        "3) 授权完成后窗口会自己关掉，回到 magpie 即可",
    ),
    oauthLogin(
      "WX",
      "微信登录",
      "1) 会打开一个**独立的**浏览器窗口（不碰你日常浏览器）\n" +
        "2) 用微信扫码并确认\n" +
        "3) 授权完成后窗口会自己关掉，回到 magpie 即可",
    ),
    {
      type: "oauth",
      label: "从本机 Marvis 导入（需已安装并登录）",
      async authorize() {
        const ok = await desktopAvailable()
        return {
          // ⚠ 必须 opened: true + method: "auto"，否则 magpie 会去开这个 url
          //   （之前给 about:blank 弹了一次「没有可打开此链接的应用」）
          url: "",
          opened: true,
          method: "auto",
          instructions: ok
            ? "已检测到本机 Marvis 客户端，正在读取登录态…"
            : "本机没找到运行中的 Marvis 客户端。请先打开 Marvis 并登录，或改用 QQ / 微信 登录。",
          async callback() {
            const acct = await importFromDesktop()
            const loginType = acct.loginType === "2" ? "WX" : "QC"
            const base = authOf(await withProfile(acct, loginType))
            // 客户端里的 token 是 Marvis 客户端会话，模型网关按 single 实测的 login-type=6 发；
            // 卡片名仍保留 QQ·/微信· 前缀（accountId 已在上一步算好）。
            return { ...base, metadata: { ...base.metadata, loginType: "6" } }
          },
        }
      },
    },
    {
      // single 的导入路径：不要求客户端进程正在运行，直接读客户端日志/缓存。
      // 适合「客户端登录过、但 magpie 运行时客户端没开」的场景。
      type: "oauth",
      label: "从本机 Marvis 登录日志导入（无需运行客户端）",
      async authorize() {
        let found = null
        try {
          found = resolveClientAccount()
        } catch {
          found = null
        }
        return {
          url: "",
          opened: true,
          method: "auto",
          instructions: found
            ? `已找到本机 Marvis 登录态（Marvis · ${maskOpenid(found.openid)}），点完成后导入。`
            : "本机没找到 Marvis 登录态。请先打开 Marvis 客户端并登录一次（之后可以关掉），再回来点完成。",
          async callback() {
            const acct = await getClientAccount()
            const base = authOf({ ...acct, loginType: acct.loginType ?? "6" })
            return {
              ...base,
              accountId: `Marvis · ${maskOpenid(acct.openid)}`,
              metadata: { ...base.metadata, loginType: "6" },
            }
          },
        }
      },
    },
    // 无头 / NAS：没有浏览器也没有 Windows 客户端时走这两条
    manualPasteLogin(
      "QC",
      "QQ 登录（粘贴回调地址）",
      "1) 会用你自己的浏览器打开 QQ 授权页（手机扫码也行）\n" +
        "2) 登录并确认授权后，浏览器停在 `yybadaccess.3g.qq.com/…marvis_oauth?login_type=QC&code=…`\n" +
        "3) 把地址栏那条地址整条复制，粘贴到下面的输入框",
    ),
    manualPasteLogin(
      "WX",
      "微信登录（粘贴回调地址）",
      "1) 会用你自己的浏览器打开微信扫码页（手机扫码即可）\n" +
        "2) 扫码确认后，浏览器停在 `yybadaccess.3g.qq.com/…marvis_oauth?login_type=WX&code=…`\n" +
        "3) 把地址栏那条地址整条复制，粘贴到下面的输入框",
    ),
    // 无浏览器 / 无头环境：NAS 方式手动粘贴回调地址兜底
    nasManualLogin(
      "QC",
      "QQ 扫码登录（NAS 方式 · 粘贴回调地址）",
      "1) 用浏览器打开授权页，手机 QQ 扫码并确认\n" +
        "2) 确认后浏览器会停在 `yybadaccess.3g.qq.com/oauth.html?nas_token=…`（404 正常）\n" +
        "3) 把地址栏那条地址整条复制粘贴回来（或只贴 nas_token）",
    ),
    nasManualLogin(
      "WX",
      "微信扫码登录（NAS 方式 · 粘贴回调地址）",
      "1) 用浏览器打开授权页，手机微信扫码并确认\n" +
        "2) 确认后浏览器会停在 `yybadaccess.3g.qq.com/oauth.html?nas_token=…`（404 正常）\n" +
        "3) 把地址栏那条地址整条复制粘贴回来（或只贴 nas_token）",
    ),
  ]
}

export { PROVIDER, CALLBACK }
