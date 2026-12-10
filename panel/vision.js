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
      autoTab: "路由组",
      autoBadge: "路由组",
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
      autoTab: "Route groups",
      autoBadge: "route group",
      searchPlaceholder: "Filter {n} vision models…",
    },
  }

  // 内置兜底：面板打开时插件可能还没写过快照；这些是 Marvis 自己的原生视觉槽位。
  const FALLBACK = [
    { id: "marvis/HY-Vision-2.0-instruct", name: "HY-Vision 2.0 instruct", provider: "marvis", label: "HY-Vision 2.0 instruct · 腾讯 Marvis", context: 32000 },
    { id: "marvis/venus-vision-llm", name: "venus-vision-llm", provider: "marvis", label: "venus-vision-llm · 腾讯 Marvis", context: 32000 },
    { id: "marvis/claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "marvis", label: "Claude Sonnet 4.6 · 腾讯 Marvis", context: 200000 },
    { id: "marvis/claude-opus-4-6", name: "Claude Opus 4.6", provider: "marvis", label: "Claude Opus 4.6 · 腾讯 Marvis", context: 200000 },
    { id: "marvis/gpt-5.4-2026-03-05", name: "gpt-5.4-2026-03-05", provider: "marvis", label: "gpt-5.4-2026-03-05 · 腾讯 Marvis", context: 400000 },
  ]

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

  const displayNameOf = (id) => {
    const model = models.find((m) => m.id === id)
    if (!model) return id
    const provider = model.auto
      ? `${t.autoBadge} · ${model.provider}`
      : providerNameOf(model)
    return provider ? `${model.name} · ${provider}` : model.name
  }

  const contextLabel = (n) => {
    const value = Number(n) || 0
    if (!value) return ""
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
    if (value >= 1_000) return `${Math.round(value / 1_000)}K`
    return String(value)
  }

  // 实际供应商名：优先用 magpie_label 的「模型 · 供应商」后半段，退回 owned_by
  const providerNameOf = (model) => {
    const label = String(model.label || "")
    const at = label.lastIndexOf(" · ")
    const suffix = at > 0 ? label.slice(at + 3).trim() : ""
    if (suffix && !/^(routing|route) group$/i.test(suffix)) return suffix
    return model.provider || ""
  }

  // 非 auto 的供应商列表；marvis 固定第一，其余按数量、名字排
  const providerIds = () => {
    const count = (pid) => models.filter((m) => !m.auto && m.provider === pid).length
    return [...new Set(models.filter((m) => !m.auto).map((m) => m.provider))].sort(
      (a, b) => Number(b === "marvis") - Number(a === "marvis") || count(b) - count(a) || a.localeCompare(b),
    )
  }

  const providerNameFor = (pid) => {
    const sample = models.find((m) => m.provider === pid && !m.auto)
    return sample ? providerNameOf(sample) : pid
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
      // provider 是真正接的供应商（/v1/models 的 owned_by）；auto/* 是路由组
      const provider = String(raw.owned_by || raw.provider || raw.id.split("/")[0] || "other")
      out.push({
        id: raw.id,
        name,
        provider,
        // magpie 自己拼的可读标签：「GLM-5.3-Flash · Loomy（讯飞）」「… · routing group」
        label: String(raw.magpie_label || raw.label || ""),
        auto: raw.id.startsWith("auto/"),
        context: Number(raw.context || raw.context_length || raw.context_window || 0) || 0,
      })
    }
    out.sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name))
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
      (a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name),
    )
    if (generatedList.length) generated = true
    loading = false
    showStatus(generated ? "" : t.generatedHint)
    renderTabs()
  }

  const renderTabs = () => {
    tabsEl.textContent = ""
    const providers = providerIds()
    const tabs = [
      { key: "all", label: t.allTab },
      { key: "__auto", label: t.autoTab },
      ...providers.map((pid) => ({ key: `p:${pid}`, label: providerNameFor(pid) })),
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
    else if (activeTab.startsWith("p:")) {
      const pid = activeTab.slice(2)
      base = models.filter((m) => !m.auto && m.provider === pid)
    }
    const filtered = q
      ? base.filter(
          (m) =>
            m.name.toLowerCase().includes(q) ||
            m.id.toLowerCase().includes(q) ||
            m.provider.toLowerCase().includes(q) ||
            String(m.label || "").toLowerCase().includes(q),
        )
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
      const key = model.auto ? "__auto" : model.provider
      const group = groups.get(key) || []
      group.push(model)
      groups.set(key, group)
    }

    const order = ["__auto", ...providerIds()]
    for (const [key, items] of [...groups.entries()].sort(
      (a, b) => order.indexOf(a[0]) - order.indexOf(b[0]),
    )) {
      const header = document.createElement("div")
      header.className = "vm-group"
      header.textContent = key === "__auto" ? t.autoTab : providerNameFor(key)
      list.append(header)

      const chips = document.createElement("div")
      chips.className = "vm-chips"
      for (const model of items.sort((a, b) => a.name.localeCompare(b.name))) {
        const chip = document.createElement("button")
        chip.type = "button"
        chip.className = "vm-chip"
        chip.dataset.id = model.id
        chip.title = model.label || model.id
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
        // 具体模型由分组头/Tab 显示 provider；路由组没有单一 provider，
        // 在 chip 上标「路由组」并显示网关默认落点
        if (model.auto) {
          const badge = document.createElement("span")
          badge.className = "vm-chip-badge"
          badge.textContent = t.autoBadge
          chip.append(badge)
          if (model.provider) {
            const prov = document.createElement("span")
            prov.className = "vm-chip-prov"
            prov.textContent = model.provider
            chip.append(prov)
          }
        }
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
