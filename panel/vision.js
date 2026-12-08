// 视觉模型面板（magpie.panels，slot: provider）
//
// 一行选择器 + 内联的「筛选框 + 分组 Tab + 单选 chip」。
// 面板沙箱不能 fetch：读同源脚本 vision-models.js / vision-models.generated.js。
//
// ⚠ options.set 是整份替换：写回时必须展开旧 opts，不能只写一个键。

;(async () => {
  const KEY = "视觉模型"
  const DEFAULT_MODEL = "marvis/HY-Vision-2.0-instruct"
  const $ = (id) => document.getElementById(id)
  const picker = $("picker")
  const tabsEl = $("tabs")
  const list = $("list")
  const search = $("search")
  const manual = $("manual")
  const saved = $("saved")
  const status = $("status")

  const STRINGS = {
    zh: {
      open: "选择…",
      collapse: "收起",
      note: "⚠ 每张图会先多调用一次视觉模型做描述，请求会变慢，并额外消耗一次额度。",
      off: "（关闭 / 不启用）",
      offAction: "关闭视觉桥接",
      offDone: "已关闭视觉桥接",
      loading: "正在读取视觉模型…",
      generatedHint: "当前显示内置 Marvis 视觉槽位；插件启动后会补全完整列表，也可以手动输入 model id。",
      noMatch: "没有匹配的视觉模型",
      done: "已保存 · 下一个请求起生效",
      fail: "保存失败：",
      readFail: "读取插件选项失败：",
      manualSummary: "手动输入 model id",
      manualPlaceholder: "输入 model id，例如 marvis/HY-Vision-2.0-instruct",
      manualEmpty: "请先输入一个 model id",
      use: "使用",
      allTab: "全部",
      autoTab: "Auto",
      searchPlaceholder: "筛选 {n} 个视觉模型…",
    },
    en: {
      open: "Select…",
      collapse: "Hide",
      note: "⚠ Each image costs one extra vision call; requests get slower and use extra quota.",
      off: "(off / not used)",
      offAction: "Disable vision bridge",
      offDone: "Vision bridge turned off",
      loading: "Loading vision models…",
      generatedHint: "Showing built-in Marvis vision slots; the full list is filled when the plugin starts. You can also type a model id.",
      noMatch: "No matching vision models",
      done: "Saved · takes effect on the next request",
      fail: "Could not save: ",
      readFail: "Could not read plugin options: ",
      manualSummary: "Type a model id",
      manualPlaceholder: "Model id, e.g. marvis/HY-Vision-2.0-instruct",
      manualEmpty: "Enter a model id first",
      use: "Use",
      allTab: "All",
      autoTab: "Auto",
      searchPlaceholder: "Filter {n} vision models…",
    },
  }

  // 内置兜底：面板打开时插件可能还没写过快照；这些是 Marvis 自己的原生视觉槽位。
  const FALLBACK = [
    { id: "marvis/HY-Vision-2.0-instruct", name: "HY-Vision 2.0 instruct", provider: "marvis", context: 32000 },
    { id: "marvis/venus-vision-llm", name: "venus-vision-llm", provider: "marvis", context: 32000 },
    { id: "marvis/claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "marvis", context: 200000 },
    { id: "marvis/claude-opus-4-6", name: "Claude Opus 4.6", provider: "marvis", context: 200000 },
    { id: "marvis/gpt-5.4-2026-03-05", name: "gpt-5.4-2026-03-05", provider: "marvis", context: 400000 },
  ]

  const FAMILY_ORDER = [
    "Marvis",
    "Auto",
    "Anthropic",
    "OpenAI",
    "Google",
    "DeepSeek",
    "xAI",
    "月之暗面",
    "智谱",
    "Qwen",
    "MiniMax",
    "腾讯混元",
    "阶跃星辰",
    "小米",
    "Cursor",
    "其他",
  ]
  const familyRank = (name) => {
    const index = FAMILY_ORDER.indexOf(name)
    return index < 0 ? FAMILY_ORDER.length : index
  }

  await magpie.ready

  const lang = String(magpie.theme?.lang || document.documentElement.lang || "en").toLowerCase()
  const t = STRINGS[lang.startsWith("zh") ? "zh" : "en"]
  $("open").textContent = t.open
  $("note").textContent = t.note
  $("off").textContent = t.offAction
  $("manualSummary").textContent = t.manualSummary
  $("use").textContent = t.use
  manual.placeholder = t.manualPlaceholder
  search.placeholder = t.searchPlaceholder.replace("{n}", "…")

  let opts = {}
  let selected = ""
  let models = []
  let generated = false
  let loading = false
  let activeTab = "all"

  const selectedOf = (o) => {
    const keys = [KEY, "visionModel", "vision_model"]
    const present = keys.filter((key) => o && Object.prototype.hasOwnProperty.call(o, key))
    if (!present.length) return DEFAULT_MODEL
    for (const key of present) {
      const value = o[key]
      if (typeof value === "string") return value.trim()
    }
    return ""
  }

  const readOpts = async () => {
    try {
      const got = await magpie.options.get()
      if (got && typeof got === "object" && !Array.isArray(got)) opts = got
    } catch (err) {
      showStatus(t.readFail + (err?.message || err), true)
    }
    selected = selectedOf(opts)
    return opts
  }

  const showStatus = (text, isError = false) => {
    status.textContent = text
    status.classList.toggle("error", Boolean(isError))
  }

  const displayNameOf = (id) => models.find((m) => m.id === id)?.name || id

  const contextLabel = (n) => {
    const value = Number(n) || 0
    if (!value) return ""
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
    if (value >= 1_000) return `${Math.round(value / 1_000)}K`
    return String(value)
  }

  const familyOf = (id, name) => {
    const s = `${id} ${name}`.toLowerCase()
    if (id.startsWith("marvis/")) return "Marvis"
    if (/claude/.test(s)) return "Anthropic"
    if (/gpt|codex/.test(s)) return "OpenAI"
    if (/gemini/.test(s)) return "Google"
    if (/deepseek/.test(s)) return "DeepSeek"
    if (/grok/.test(s)) return "xAI"
    if (/kimi/.test(s)) return "月之暗面"
    if (/glm/.test(s)) return "智谱"
    if (/qwen/.test(s)) return "Qwen"
    if (/minimax/.test(s)) return "MiniMax"
    if (/hy4|hunyuan|hy-vision|混元/.test(s)) return "腾讯混元"
    if (/step/.test(s)) return "阶跃星辰"
    if (/mimo/.test(s)) return "小米"
    if (/muse/.test(s)) return "Cursor"
    if (id === "auto/auto") return "Auto"
    return "其他"
  }

  // 这些 Marvis 槽位实际是 0731 纯文本，不能当视觉模型
  const TEXT_ONLY_IDS = new Set([
    "marvis/main-auto",
    "marvis/deepseek-v4-pro-202606",
    "marvis/deepseek-v4.1-flash-official",
    "marvis/deepseek-v4.1-flash-external",
    "marvis/hy3-preview-agent",
    "marvis/hy3-preview-agent-real",
  ])
  const IMAGE_GEN = /seedream|seedance|hy-image|doubao-seedream|image-3\.5/i

  // 兼容两种形状：/v1/models 原始条目 + 插件快照 {id,name,provider,context}
  function normalizeModels(data) {
    const out = []
    for (const raw of Array.isArray(data) ? data : []) {
      if (!raw || typeof raw !== "object" || typeof raw.id !== "string") continue
      const input = raw.modalities?.input
      const output = raw.modalities?.output
      if (Array.isArray(input) && !input.includes("image")) continue
      if (Array.isArray(output) && !output.includes("text")) continue
      if (TEXT_ONLY_IDS.has(raw.id)) continue
      const name = String(raw.name || raw.display_name || raw.id)
      if (IMAGE_GEN.test(raw.id) || IMAGE_GEN.test(name)) continue
      out.push({
        id: raw.id,
        name,
        provider: familyOf(raw.id, name),
        auto: raw.id.startsWith("auto/"),
        context: Number(raw.context || raw.context_length || raw.context_window || 0) || 0,
      })
    }
    out.sort((a, b) => familyRank(a.provider) - familyRank(b.provider) || a.name.localeCompare(b.name))
    return out
  }

  models = normalizeModels(FALLBACK)

  const paint = () => {
    const value = selected ? displayNameOf(selected) : t.off
    $("value").textContent = value
    $("value").title = selected || ""
    $("open").textContent = picker.hidden ? t.open : t.collapse
    $("off").hidden = !selected
    search.placeholder = t.searchPlaceholder.replace("{n}", String(models.length))
  }

  // 面板沙箱不能 fetch：读静态 <script> 里的同源快照。
  const loadModels = async () => {
    if (loading || generated) return
    loading = true
    showStatus(t.loading)
    const generatedList = Array.isArray(globalThis.MARVIS_VISION_MODELS)
      ? normalizeModels(globalThis.MARVIS_VISION_MODELS)
      : []
    // 插件刚启动时 /v1/models 可能还没来得及列出自己；始终把内置 Marvis 视觉槽位并进去
    const byId = new Map()
    for (const model of normalizeModels(FALLBACK)) byId.set(model.id, model)
    for (const model of generatedList) byId.set(model.id, model)
    models = [...byId.values()].sort(
      (a, b) => familyRank(a.provider) - familyRank(b.provider) || a.name.localeCompare(b.name),
    )
    if (generatedList.length) generated = true
    loading = false
    showStatus(generated ? "" : t.generatedHint)
    renderTabs()
  }

  const renderTabs = () => {
    tabsEl.textContent = ""
    const families = [...new Set(models.map((m) => m.provider))]
      .filter((name) => name !== "Auto")
      .sort((a, b) => familyRank(a) - familyRank(b))
    const tabs = [
      { key: "all", label: t.allTab },
      { key: "__auto", label: t.autoTab },
      ...families.map((name) => ({ key: name, label: name })),
    ]
    for (const tab of tabs) {
      const button = document.createElement("button")
      button.type = "button"
      button.className = "vm-tab"
      button.setAttribute("role", "tab")
      button.setAttribute("aria-selected", String(activeTab === tab.key))
      button.textContent = tab.label
      button.addEventListener("click", () => {
        activeTab = tab.key
        renderTabs()
        render()
        list.scrollTop = 0
      })
      tabsEl.append(button)
    }
  }

  const render = () => {
    list.textContent = ""
    const q = search.value.trim().toLowerCase()
    let base = models
    if (activeTab === "__auto") base = models.filter((m) => m.auto)
    else if (activeTab !== "all") base = models.filter((m) => m.provider === activeTab)
    const filtered = q
      ? base.filter((m) => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q))
      : base

    if (!filtered.length) {
      const empty = document.createElement("div")
      empty.className = "vm-empty"
      empty.textContent = t.noMatch
      list.append(empty)
      return
    }

    const groups = new Map()
    for (const model of filtered) {
      const group = groups.get(model.provider) || []
      group.push(model)
      groups.set(model.provider, group)
    }

    for (const [family, items] of [...groups.entries()].sort(
      (a, b) => familyRank(a[0]) - familyRank(b[0]),
    )) {
      const header = document.createElement("div")
      header.className = "vm-group"
      header.textContent = family
      list.append(header)

      const chips = document.createElement("div")
      chips.className = "vm-chips"
      for (const model of items.sort((a, b) => a.name.localeCompare(b.name))) {
        const chip = document.createElement("button")
        chip.type = "button"
        chip.className = "vm-chip"
        chip.dataset.id = model.id
        chip.title = model.id
        chip.setAttribute("role", "option")
        chip.setAttribute("aria-selected", String(model.id === selected))

        if (model.id === selected) {
          const check = document.createElement("span")
          check.className = "vm-chip-check"
          check.textContent = "✓"
          chip.append(check)
        }
        const name = document.createElement("span")
        name.className = "vm-chip-name"
        name.textContent = model.name
        chip.append(name)
        const ctx = contextLabel(model.context)
        if (ctx) {
          const meta = document.createElement("span")
          meta.className = "vm-chip-ctx"
          meta.textContent = ctx
          chip.append(meta)
        }
        chips.append(chip)
      }
      list.append(chips)
    }
  }

  const save = async (id) => {
    await readOpts()
    const next = { ...opts }
    // 显式写空串表示「关闭」；不要删键，否则 loader 会回到默认视觉模型
    delete next.visionModel
    delete next.vision_model
    next[KEY] = id
    try {
      const back = await magpie.options.set(next)
      opts = back && typeof back === "object" && !Array.isArray(back) ? back : next
      selected = selectedOf(opts)
      paint()
      saved.textContent = id ? t.done : t.offDone
      closePicker()
    } catch (err) {
      showStatus(t.fail + (err?.message || err), true)
    }
  }

  const closePicker = () => {
    picker.hidden = true
    paint()
  }

  const open = async () => {
    if (!picker.hidden) {
      closePicker()
      return
    }
    await readOpts()
    paint()
    showStatus("")
    activeTab = "all"
    if (!generated) await loadModels()
    renderTabs()
    render()
    picker.hidden = false
    paint()
    search.focus()
    list.scrollTop = 0
  }

  $("open").addEventListener("click", open)
  $("off").addEventListener("click", () => save(""))
  search.addEventListener("input", () => {
    render()
    list.scrollTop = 0
  })
  list.addEventListener("click", (ev) => {
    const chip = ev.target?.closest?.(".vm-chip")
    if (!chip) return
    save(String(chip.dataset.id || ""))
  })
  $("use").addEventListener("click", () => {
    const id = manual.value.trim()
    if (!id) {
      showStatus(t.manualEmpty, true)
      manual.focus()
      return
    }
    save(id)
  })
  manual.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault()
      $("use").click()
    }
  })

  await readOpts()
  paint()
  renderTabs()
})()
