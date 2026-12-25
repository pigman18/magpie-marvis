// Marvis provider 设置面板（magpie.panels，slot: provider）
//
// 两行：首行文本 / 设备凭证（qimei36）；点各自「设置…」弹出原生 <dialog>。
// 开关是 magpie 原生渲染的（`auth.options`，只支持布尔），文本没有原生控件，所以走面板。
//
// ⚠ options.set 是**整份替换**（一秒最多一次）：
//   每次都要把读到的 opts 展开再写回，否则会把别的键抹掉。只在按「保存」时写一次。

(async () => {
  const FALLBACK = "You are a helpful assistant."
  const $ = (id) => document.getElementById(id)
  const row = $("value")
  const dlg = $("dlg")
  const form = $("form")
  const input = $("text")
  const saved = $("saved")

  const deviceRow = $("device-value")
  const deviceDlg = $("device-dlg")
  const deviceForm = $("device-form")
  const deviceInput = $("device-text")
  const deviceSaved = $("device-saved")
  const deviceCurrent = $("device-current")

  const STRINGS = {
    zh: {
      label: "首行文本",
      open: "设置…",
      title: "首行文本",
      hint: "「每个请求都改写首行」打开时，system 提示词的第一行会换成下面这句。",
      note: `留空 = ${FALLBACK}（不含任何 agent 产品名）`,
      empty: "（内置兜底句）",
      cancel: "取消",
      save: "保存",
      done: "已保存 · 下一个请求起生效",
      fail: "保存失败：",
      readFail: "读数失败，先按默认显示：",
      deviceLabel: "设备凭证",
      deviceOpen: "设置…",
      deviceTitle: "设备凭证（qimei36）",
      deviceHint: "留空 = 自动从本机 Marvis 客户端读取；没有安装客户端（如 Linux / Docker）时可以填写 36 位 hex 的 qimei36。",
      deviceNote: "只用于纯 JS 本地 uskey 签名；环境变量 MARVIS_QIMEI36 优先级更高。",
      deviceAuto: "自动读取客户端",
      deviceBad: "已填写格式无效的值",
      deviceCurrentAuto: "当前：未检测到本机客户端凭证，留空则请求时自动读取客户端；没有客户端的环境请手动填写 36 位 hex。",
      deviceCurrentLocal: "当前：已自动填入本机客户端的 qimei36（仅用于查看/复制；不改动直接保存会继续使用自动读取）。",
      deviceCurrentSet: "当前：手动覆盖（环境变量 MARVIS_QIMEI36 存在时仍以环境变量为准）。",
      deviceAutoSaved: "已保存 · 继续使用本机自动读取的凭证",
      devicePlaceholder: "留空 = 自动读取；手动覆盖填 36 位 hex",
      deviceDone: "已保存 · 下一个请求起生效",
      deviceCleared: "已清空 · 改为自动读取客户端",
      deviceInvalid: "格式不对：需要 36 位十六进制字符（0-9 / a-f）",
      deviceFail: "保存失败：",
    },
    en: {
      label: "First line",
      open: "Edit…",
      title: "First line text",
      hint: "With “every request” on, the system prompt's first line becomes this one.",
      note: `Empty = ${FALLBACK} (no agent product name in it)`,
      empty: "(the built-in fallback)",
      cancel: "Cancel",
      save: "Save",
      done: "Saved · takes effect on the next request",
      fail: "Could not save: ",
      readFail: "Could not read the options; showing defaults: ",
      deviceLabel: "Device credential",
      deviceOpen: "Edit…",
      deviceTitle: "Device credential (qimei36)",
      deviceHint: "Empty = read automatically from the local Marvis client; without the client (Linux / Docker) enter the 36-hex qimei36.",
      deviceNote: "Used only for the pure-JS local uskey; MARVIS_QIMEI36 env overrides it.",
      deviceAuto: "auto from client",
      deviceBad: "invalid value saved",
      deviceCurrentAuto: "Current: no local client credential detected; leaving it empty reads the client automatically. Without the client, enter the 36-hex value manually.",
      deviceCurrentLocal: "Current: prefilled with the local Marvis client's qimei36 (for viewing/copying; saving it unchanged keeps automatic mode).",
      deviceCurrentSet: "Current: manual override (MARVIS_QIMEI36 env still takes precedence).",
      deviceAutoSaved: "Saved · still reading the local client credential automatically",
      devicePlaceholder: "Empty = auto from client; 36-hex to override",
      deviceDone: "Saved · takes effect on the next request",
      deviceCleared: "Cleared · back to reading from the client",
      deviceInvalid: "Invalid format: 36 hex characters (0-9 / a-f) required",
      deviceFail: "Could not save: ",
    },
  }

  await magpie.ready

  const lang = String(magpie.theme?.lang || document.documentElement.lang || "en").toLowerCase()
  const t = STRINGS[lang.startsWith("zh") ? "zh" : "en"]
  $("label").textContent = t.label
  $("open").textContent = t.open
  $("title").textContent = t.title
  $("hint").textContent = t.hint
  $("fallback-note").textContent = t.note
  $("cancel").textContent = t.cancel
  $("save").textContent = t.save
  input.placeholder = FALLBACK

  $("device-label").textContent = t.deviceLabel
  $("open-device").textContent = t.deviceOpen
  $("device-title").textContent = t.deviceTitle
  $("device-hint").textContent = t.deviceHint
  $("device-note").textContent = t.deviceNote
  deviceInput.placeholder = t.devicePlaceholder
  $("device-cancel").textContent = t.cancel
  $("device-save").textContent = t.save

  /** 读到的整份选项 —— 写回时必须原样带上 */
  let opts = {}

  const readOpts = async () => {
    try {
      const got = await magpie.options.get()
      if (got && typeof got === "object" && !Array.isArray(got)) opts = got
    } catch (err) {
      saved.textContent = t.readFail + (err?.message || err)
    }
    return opts
  }

  // 插件选项里两个键，键名就是给人看的字段名（loader 里同名字符串）
  const KEY = "提示词首行替换"
  const DEVICE_KEY = "机器凭证"
  const firstLineOf = (o) => (o.firstLine && typeof o.firstLine === "object" ? o.firstLine : {})
  const textOf = (o) => {
    const v = typeof o[KEY] === "string" ? o[KEY] : typeof o.text === "string" ? o.text : firstLineOf(o).text
    return typeof v === "string" ? v : ""
  }
  const deviceOf = (o) => {
    const v = typeof o[DEVICE_KEY] === "string" ? o[DEVICE_KEY] : typeof o.qimei36 === "string" ? o.qimei36 : ""
    return typeof v === "string" ? v.trim() : ""
  }
  const QIMEI_RX = /^[0-9a-f]{36}$/i
  const maskQimei = (v) => (QIMEI_RX.test(v) ? `${v.slice(0, 6)}…${v.slice(-4)}` : "")
  const localAutoQimei = () => {
    const v = String(window.__MARVIS_LOCAL_QIMEI__ || "").trim().toLowerCase()
    return QIMEI_RX.test(v) ? v : ""
  }

  const paint = () => {
    const v = textOf(opts)
    row.textContent = v || t.empty
    row.title = v || ""
    const d = deviceOf(opts)
    const auto = localAutoQimei()
    if (!d) {
      if (auto) {
        deviceRow.textContent = maskQimei(auto)
        deviceRow.title = "本机客户端自动读取的 qimei36（设置里可复制/覆盖）"
      } else {
        deviceRow.textContent = t.deviceAuto
        deviceRow.title = ""
      }
    } else if (QIMEI_RX.test(d)) {
      deviceRow.textContent = maskQimei(d)
      deviceRow.title = maskQimei(d)
    } else {
      deviceRow.textContent = t.deviceBad
      deviceRow.title = d
    }
  }

  await readOpts()
  paint()

  const closeDlg = (d) => {
    if (typeof d.close === "function") d.close()
    else d.removeAttribute("open")
  }

  const openDlg = (d) => {
    if (typeof d.showModal === "function") d.showModal()
    else d.setAttribute("open", "")
  }

  const open = async () => {
    // 每次打开都重新读一次：别的窗口/CLI 可能刚改过
    await readOpts()
    paint()
    input.value = textOf(opts)
    saved.textContent = ""
    openDlg(dlg)
    input.focus()
    input.select()
  }

  $("open").addEventListener("click", open)

  form.addEventListener("submit", async (ev) => {
    const action = ev.submitter?.value || "cancel"
    ev.preventDefault()
    if (action !== "save") {
      closeDlg(dlg)
      return
    }
    // 写回一个键；老形状（text / firstLine）一并收掉，不留下两份文本
    const { firstLine: _legacy, text: _old, ...rest } = opts
    const next = { ...rest, [KEY]: input.value }
    try {
      const back = await magpie.options.set(next)
      opts = back && typeof back === "object" && !Array.isArray(back) ? back : next
      paint()
      saved.textContent = t.done
      closeDlg(dlg)
    } catch (err) {
      saved.textContent = t.fail + (err?.message || err)
    }
  })

  const openDevice = async () => {
    await readOpts()
    paint()
    const d = deviceOf(opts)
    const auto = localAutoQimei()
    deviceInput.value = d || auto
    deviceCurrent.textContent = d ? t.deviceCurrentSet : auto ? t.deviceCurrentLocal : t.deviceCurrentAuto
    deviceSaved.textContent = ""
    openDlg(deviceDlg)
    deviceInput.focus()
    deviceInput.select()
  }

  $("open-device").addEventListener("click", openDevice)

  deviceForm.addEventListener("submit", async (ev) => {
    const action = ev.submitter?.value || "cancel"
    ev.preventDefault()
    if (action !== "save") {
      closeDlg(deviceDlg)
      return
    }
    const raw = deviceInput.value.trim().toLowerCase()
    if (raw && !QIMEI_RX.test(raw)) {
      deviceSaved.textContent = t.deviceInvalid
      deviceInput.focus()
      return
    }
    const auto = localAutoQimei()
    // 与自动读取的本机值相同 = 不固定成手动覆盖，继续跟随本机客户端
    const isAuto = !!raw && raw === auto
    const { qimei36: _legacyDevice, ...rest } = opts
    const next = { ...rest }
    if (raw && !isAuto) next[DEVICE_KEY] = raw
    else delete next[DEVICE_KEY]
    try {
      const back = await magpie.options.set(next)
      opts = back && typeof back === "object" && !Array.isArray(back) ? back : next
      paint()
      deviceSaved.textContent = isAuto ? t.deviceAutoSaved : raw ? t.deviceDone : t.deviceCleared
      closeDlg(deviceDlg)
    } catch (err) {
      deviceSaved.textContent = t.deviceFail + (err?.message || err)
    }
  })

  // 点背景关掉（dialog 的默认行为是点遮罩不关）
  dlg.addEventListener("click", (ev) => {
    if (ev.target === dlg) dlg.close?.()
  })
  deviceDlg.addEventListener("click", (ev) => {
    if (ev.target === deviceDlg) deviceDlg.close?.()
  })
})()
