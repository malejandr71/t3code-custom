/* AI 模型供应商切换台：CC-Switch 风格线路卡片、卡片内联编辑、预设弹窗、智能粘贴识别与批量测速。 */
const ProviderHub = (() => {
  const hub = {
    dirty: false,
    testing: new Set(),
    speedAll: false,
    flashId: "",
    parseTimer: 0,
    parseSeq: 0,
    parsed: null,
  };

  const CATEGORY_LABELS = { official: "官方", relay: "中转", local: "本地", custom: "自定义" };

  /* Official brand marks (MIT, @lobehub/icons-static-svg) served offline from /assets/ai-providers/. */
  const PRESET_LOGOS = {
    deepseek: "deepseek", openai: "openai", anthropic: "claude", gemini: "gemini", qwen: "qwen",
    volcengine: "doubao", moonshot: "kimi", zhipu: "zhipu", xai: "grok", openrouter: "openrouter",
    siliconflow: "siliconcloud", aihubmix: "aihubmix", "302ai": "ai302", openai_relay: "newapi",
    anthropic_relay: "claude", ollama: "ollama", lmstudio: "lmstudio", vllm: "vllm",
  };
  const MONO_LOGOS = new Set(["openai", "grok", "ollama", "lmstudio"]);
  const HOST_LOGOS = [
    ["deepseek.com", "deepseek"], ["openai.com", "openai"], ["anthropic.com", "claude"],
    ["googleapis.com", "gemini"], ["aliyuncs.com", "qwen"], ["volces.com", "doubao"], ["moonshot.cn", "kimi"],
    ["bigmodel.cn", "zhipu"], ["x.ai", "grok"], ["openrouter.ai", "openrouter"], ["siliconflow.cn", "siliconcloud"],
    ["aihubmix.com", "aihubmix"], ["302.ai", "ai302"], [":11434", "ollama"], [":1234", "lmstudio"],
  ];
  const MODEL_FAMILY_LOGOS = [
    [/^(gpt|o[1-9]|chatgpt|codex)/, "openai"], [/claude/, "claude"], [/gemini/, "gemini"], [/deepseek/, "deepseek"],
    [/qwen|qwq/, "qwen"], [/glm/, "zhipu"], [/kimi|moonshot/, "kimi"], [/grok/, "grok"], [/doubao/, "doubao"],
  ];

  function logoKeyFor(p) {
    if (!p) return "";
    const direct = PRESET_LOGOS[p.preset_id] || PRESET_LOGOS[p.id] || PRESET_LOGOS[p.builtin_id];
    const isGenericRelay = !p.preset_id || p.preset_id === "openai_relay" || p.preset_id === "anthropic_relay" || p.id === "custom";
    if (direct && !(isGenericRelay && p.base_url !== undefined)) return direct;
    const url = String(p.base_url || p.default_base_url || "").toLowerCase();
    const hostHit = HOST_LOGOS.find(([needle]) => url.includes(needle));
    if (hostHit) return hostHit[1];
    if (p.protocol === "anthropic") return "claude";
    const model = String(p.selected_model || p.models?.[0]?.id || "").toLowerCase().split("/").pop();
    const fam = MODEL_FAMILY_LOGOS.find(([rx]) => rx.test(model));
    if (fam) return fam[1];
    return direct || (p.is_custom || p.deletable ? "newapi" : "");
  }

  function avatarHtml(p, extraCls = "") {
    const key = logoKeyFor(p);
    if (key) {
      return `<span class="ai-pcard-avatar is-logo ${extraCls}" aria-hidden="true"><img class="ai-logo${MONO_LOGOS.has(key) ? " is-mono" : ""}" src="/assets/ai-providers/${key}.svg" alt="" width="20" height="20" loading="lazy" decoding="async"></span>`;
    }
    const badgeTxt = p.badge || (p.name || "AI").slice(0, 2).toUpperCase();
    return `<span class="ai-pcard-avatar ${extraCls}" aria-hidden="true">${esc(badgeTxt)}</span>`;
  }

  function hostLabel(rawUrl) {
    const u = String(rawUrl || "").trim();
    if (!u) return "待填接口地址";
    try {
      const parsed = new URL(u);
      const path = parsed.pathname && !["/", "/v1"].includes(parsed.pathname) ? parsed.pathname.replace(/\/+$/, "") : "";
      return parsed.host + path;
    } catch (_) {
      return u.replace(/^https?:\/\//i, "").slice(0, 40);
    }
  }

  function relTime(sec) {
    if (!sec) return "";
    const diff = Math.max(0, Date.now() / 1000 - Number(sec));
    if (diff < 60) return "刚刚";
    if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
    if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
    return `${Math.floor(diff / 86400)} 天前`;
  }

  const isUsable = (p) => Boolean(p && (p.has_api_key || p.is_local));
  const presetList = () => (Array.isArray(agentState.presets) && agentState.presets.length ? agentState.presets : FALLBACK_AGENT_PRESETS);

  function visibleProviders() {
    return getAgentProviders().filter((p) => (
      isUsable(p)
      || Boolean(p.deletable)
      || Boolean(p.custom_base_url)
      || p.id === agentState.provider
      || (agentState.editorExpanded && p.id === agentState.editingProviderId)
    ));
  }

  function protoMeta(p) {
    const isAnthropic = p.protocol === "anthropic";
    const isLocal = Boolean(p.is_local) || p.category === "local";
    return {
      avatarCls: isAnthropic ? "proto-anthropic" : (isLocal ? "cat-local" : ""),
      tagCls: isAnthropic ? "anthropic" : (isLocal ? "local" : ""),
      tag: isAnthropic ? "Anthropic" : (isLocal ? "本地 OpenAI" : "OpenAI"),
      isLocal,
    };
  }

  function latencyHtml(p) {
    if (hub.testing.has(p.id)) {
      return `<span class="ai-lat-pill testing" role="status"><span class="ai-spin" aria-hidden="true"></span>测速中</span>`;
    }
    if (!isUsable(p)) return "";
    const when = relTime(p.last_test_at);
    if (p.last_test_ok === true && typeof p.last_latency_ms === "number") {
      const ms = p.last_latency_ms;
      const tier = ms < 2000 ? "ok" : (ms < 6000 ? "slow" : "bad");
      return `<button type="button" class="ai-lat-pill ${tier}" data-pcard-act="test" title="${esc(`${when}测速 · 点击重新测速`)}">${ms} ms</button>`;
    }
    if (p.last_test_ok === false) {
      return `<button type="button" class="ai-lat-pill err" data-pcard-act="test" title="${esc(`${p.last_test_error || "连接失败"} · ${when} · 点击重试`)}">连接失败</button>`;
    }
    return `<button type="button" class="ai-lat-pill idle" data-pcard-act="test" title="测试该线路连通性与响应延迟">${icon("bolt")}测速</button>`;
  }

  function cardHtml(p, editingId) {
    const isActive = p.id === agentState.provider;
    const isEditing = Boolean(agentState.editorExpanded && p.id === editingId);
    const meta = protoMeta(p);
    const curModel = isActive ? (agentState.model || p.selected_model) : (p.selected_model || p.models?.[0]?.id || "");
    const models = Array.isArray(p.models) ? [...p.models] : [];
    if (curModel && !models.some((m) => m.id === curModel)) models.unshift({ id: curModel, label: curModel });
    const modelOpts = models.map((m) => `<option value="${esc(m.id)}"${m.id === curModel ? " selected" : ""}>${esc(m.label || m.id)}</option>`).join("");
    const showLocalKeyless = meta.isLocal && (!p.has_api_key || p.masked_key === "••••");
    const keyHtml = showLocalKeyless
      ? `<span class="ai-pcard-key local-tag">本地免密</span>`
      : (p.has_api_key
        ? `<span class="ai-pcard-key">${esc(p.masked_key)}</span>`
        : `<span class="ai-pcard-key missing">待填密钥</span>`);
    const canRemove = Boolean(p.deletable || p.has_api_key || p.custom_base_url);
    const removeLabel = p.deletable ? "删除线路" : "清空密钥";
    const classes = [
      "ai-pcard",
      isActive ? "is-active" : "",
      isEditing ? "is-editing" : "",
      isEditing && hub.dirty ? "is-dirty" : "",
      !isUsable(p) ? "is-incomplete" : "",
      hub.flashId === p.id ? "is-flash" : "",
    ].filter(Boolean).join(" ");
    return `<div class="${classes}" role="listitem" data-pcard-id="${esc(p.id)}">
      <div class="ai-pcard-top">
        <div class="ai-pcard-main">
          ${avatarHtml(p, meta.avatarCls)}
          <div class="ai-pcard-info">
            <div class="ai-pcard-row1">
              <span class="ai-pcard-name" title="${esc(p.name)}">${esc(p.name)}</span>
              <span class="ai-proto-tag ${meta.tagCls}">${esc(meta.tag)}</span>
              ${isActive ? `<span class="ai-active-badge">当前使用</span>` : ""}
              <span class="ai-dirty-badge">未保存</span>
            </div>
            <div class="ai-pcard-row2">
              <select class="ai-pcard-model-sel" data-pcard-model="${esc(p.id)}" aria-label="切换该线路默认模型" title="直接切换该线路使用的模型"${models.length ? "" : " disabled"}>${modelOpts}</select>
              <span class="ai-pcard-meta">
                <span class="ai-pcard-host" title="${esc(p.base_url || p.default_base_url || "")}">${esc(hostLabel(p.base_url || p.default_base_url))}</span>
                <span class="ai-pcard-sep" aria-hidden="true">·</span>
                ${keyHtml}
              </span>
            </div>
          </div>
        </div>
        <div class="ai-pcard-actions">
          ${latencyHtml(p)}
          ${isActive ? "" : `<button type="button" class="ai-pcard-btn enable" data-pcard-act="activate" title="一键切换为当前 AI 中控默认线路">启用</button>`}
          <button type="button" class="ai-pcard-icon${isEditing ? " on" : ""}" data-pcard-act="edit" aria-expanded="${isEditing}" aria-label="编辑线路参数" title="编辑线路参数">${icon("edit")}</button>
          <div class="ai-pcard-more">
            <button type="button" class="ai-pcard-icon" data-pcard-act="menu" aria-haspopup="menu" aria-expanded="false" aria-label="更多操作" title="更多操作">${icon("more")}</button>
            <div class="ai-pcard-menu" role="menu" hidden>
              <button type="button" role="menuitem" data-pcard-act="fetch">${icon("refresh")}<span>拉取模型列表</span></button>
              <button type="button" role="menuitem" data-pcard-act="dup">${icon("copy")}<span>复制为新线路</span></button>
              ${canRemove ? `<button type="button" role="menuitem" class="danger" data-pcard-act="remove">${icon("trash")}<span>${removeLabel}</span></button>` : ""}
            </div>
          </div>
        </div>
      </div>
      <div class="ai-pcard-editor-slot"></div>
    </div>`;
  }

  function render() {
    const list = $("sProviderCardsList");
    if (!list) return;
    const editor = $("sProviderEditorWrap");
    const holder = $("sProviderEditorHolder");
    const focused = document.activeElement;
    const refocus = editor && focused && editor.contains(focused) && focused.id
      ? { id: focused.id, start: focused.selectionStart, end: focused.selectionEnd }
      : null;
    if (editor && holder && editor.parentNode !== holder) holder.appendChild(editor);

    const all = getAgentProviders();
    const usable = all.filter(isUsable);
    const failing = usable.filter((p) => p.last_test_ok === false).length;
    if ($("sProviderCountBadge")) {
      $("sProviderCountBadge").textContent = usable.length
        ? `${usable.length} 条可用线路${failing ? ` · ${failing} 条异常` : ""}`
        : "尚未配置密钥";
      $("sProviderCountBadge").classList.toggle("warn", !usable.length || failing > 0);
    }
    if ($("sSpeedtestAllBtn")) {
      $("sSpeedtestAllBtn").disabled = hub.speedAll || !usable.length;
    }

    const editingId = agentState.editingProviderId || agentState.provider;
    const showEmpty = !usable.length && !agentState.editorExpanded;
    list.hidden = showEmpty;
    if ($("sProviderEmpty")) $("sProviderEmpty").hidden = !showEmpty;
    list.innerHTML = showEmpty ? "" : visibleProviders().map((p) => cardHtml(p, editingId)).join("");

    if (agentState.editorExpanded && editor) {
      const slot = list.querySelector(`.ai-pcard[data-pcard-id="${CSS.escape(editingId)}"] .ai-pcard-editor-slot`);
      if (slot) slot.appendChild(editor);
    }
    if (refocus) {
      const el = $(refocus.id);
      el?.focus({ preventScroll: true });
      try { if (refocus.start != null) el.setSelectionRange(refocus.start, refocus.end); } catch (_) { /* select/checkbox */ }
    }

    const editingOther = editingId !== agentState.provider;
    if ($("sSaveOnlyProviderBtn")) $("sSaveOnlyProviderBtn").hidden = !editingOther;
    const saveLabel = $("sSaveDeepseekBtn")?.querySelector("span");
    if (saveLabel) saveLabel.textContent = editingOther ? "保存并启用" : "保存";
  }

  function setDirty(on) {
    hub.dirty = Boolean(on);
    const card = document.querySelector(`#sProviderCardsList .ai-pcard[data-pcard-id="${CSS.escape(agentState.editingProviderId || "")}"]`);
    card?.classList.toggle("is-dirty", hub.dirty);
  }

  function flash(pid) {
    hub.flashId = pid || "";
    setTimeout(() => {
      if (hub.flashId !== pid) return;
      hub.flashId = "";
      document.querySelector(`#sProviderCardsList .ai-pcard[data-pcard-id="${CSS.escape(pid)}"]`)?.classList.remove("is-flash");
    }, 1600);
  }

  async function confirmDiscard() {
    if (!hub.dirty) return true;
    const ok = await askConfirm({
      title: "放弃未保存的修改？",
      text: "当前线路参数还有未保存的修改，继续操作会丢失这些内容。",
      okText: "放弃修改",
      danger: true,
    });
    if (ok) hub.dirty = false;
    return ok;
  }

  function focusEditorField(pid, focus = "auto") {
    const prov = findAgentProvider(pid);
    let target = null;
    if (focus === "name") target = $("sAgentCustomName");
    else if (focus === "url" || (focus === "auto" && !prov.base_url && !prov.default_base_url)) target = $("sAgentBaseUrl");
    else if (focus === "key" || (focus === "auto" && !isUsable(prov))) target = $("sDeepseekKey");
    requestAnimationFrame(() => {
      const card = document.querySelector(`#sProviderCardsList .ai-pcard[data-pcard-id="${CSS.escape(pid)}"]`);
      card?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      if (target && !target.closest("[hidden]")) {
        target.focus({ preventScroll: true });
        target.select?.();
      }
    });
  }

  async function openEditor(pid, { focus = "auto" } = {}) {
    const target = pid || agentState.provider;
    if (agentState.editorExpanded && agentState.editingProviderId === target) {
      focusEditorField(target, focus);
      return;
    }
    if (!(await confirmDiscard())) return;
    agentState.editorExpanded = true;
    if ($("sAgentTestResult")) $("sAgentTestResult").textContent = "切换服务商不会覆盖其他厂商已存密钥，亦支持填写中转或本地 Ollama 地址";
    syncProviderFormScope("settings", target);
    focusEditorField(target, focus);
  }

  async function closeEditor() {
    if (!(await confirmDiscard())) return;
    agentState.editorExpanded = false;
    syncProviderFormScope("settings", agentState.provider, agentState.model);
  }

  function closeMenus(except = null) {
    document.querySelectorAll("#sProviderCardsList .ai-pcard-menu:not([hidden])").forEach((menu) => {
      if (menu === except) return;
      menu.hidden = true;
      menu.parentElement?.querySelector('[data-pcard-act="menu"]')?.setAttribute("aria-expanded", "false");
    });
  }

  async function refreshConfig(cfg = null) {
    try {
      applyAgentConfigPayload(cfg || await api("/agent/config"));
    } catch (_) { /* offline */ }
  }

  async function testLine(pid) {
    const prov = findAgentProvider(pid);
    if (!isUsable(prov)) {
      toast(`请先填写「${prov.name}」的 API Key`, true);
      openEditor(pid, { focus: "key" });
      return;
    }
    hub.testing.add(pid);
    render();
    try {
      const res = await api("/agent/test", { method: "POST", body: JSON.stringify({ provider: pid }) });
      hub.testing.delete(pid);
      await refreshConfig(res?.config);
      toast(`✓ ${prov.name} 连通正常（${res.latency_ms} ms）`);
    } catch (err) {
      hub.testing.delete(pid);
      await refreshConfig();
      toast(err.message, true);
    }
  }

  async function speedtestAll() {
    const targets = getAgentProviders().filter(isUsable);
    if (!targets.length) {
      toast("请先至少为一条线路配置 API Key", true);
      return;
    }
    hub.speedAll = true;
    targets.forEach((p) => hub.testing.add(p.id));
    render();
    try {
      const res = await api("/agent/providers/speedtest", { method: "POST", body: JSON.stringify({}) });
      hub.testing.clear();
      hub.speedAll = false;
      await refreshConfig(res?.config);
      const failed = (res.results || []).filter((r) => !r.ok).map((r) => r.name);
      toast(
        failed.length
          ? `测速完成：${res.ok_count}/${res.total} 条正常，异常：${failed.join("、")}`
          : `测速完成：${res.total} 条线路全部连通正常`,
        res.ok_count === 0,
      );
    } catch (err) {
      hub.testing.clear();
      hub.speedAll = false;
      render();
      toast(err.message, true);
    }
  }

  async function activateLine(pid) {
    const prov = findAgentProvider(pid);
    if (!isUsable(prov)) {
      toast(`请先填写「${prov.name}」的 API Key 后再启用`, true);
      openEditor(pid, { focus: "key" });
      return;
    }
    try {
      const cfg = await api("/agent/config", { method: "PUT", body: JSON.stringify({ provider: pid, activate: true }) });
      flash(pid);
      await refreshConfig(cfg);
      toast(`已切换至 ${cfg.provider_name}（${cfg.model_label || cfg.model}）`);
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function fetchModels(pid) {
    const prov = findAgentProvider(pid);
    toast(`正在拉取「${prov.name}」的模型列表…`);
    try {
      const res = await api("/agent/fetch-models", { method: "POST", body: JSON.stringify({ provider: pid }) });
      await refreshConfig(res?.config);
      toast(`✓ ${prov.name} 已拉取 ${res.count} 个可用模型`);
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function duplicateLine(pid) {
    if (!(await confirmDiscard())) return;
    try {
      const res = await api(`/agent/providers/${encodeURIComponent(pid)}/duplicate`, {
        method: "POST",
        body: JSON.stringify({ activate: false }),
      });
      agentState.editingProviderId = res.id;
      agentState.editorExpanded = true;
      flash(res.id);
      await refreshConfig(res?.config);
      focusEditorField(res.id, "name");
      toast(`已复制线路：${res?.provider?.name || ""}`);
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function removeLine(pid) {
    const prov = findAgentProvider(pid);
    const ok = await askConfirm({
      title: prov.deletable ? `删除线路「${prov.name}」？` : `清空「${prov.name}」的密钥？`,
      text: prov.deletable
        ? "删除后该线路的接口地址、加密密钥与已拉取的模型列表都会被移除，此操作无法撤销。"
        : "将清空该内置厂商已保存的 API Key、自定义接口地址与测速记录，厂商本身仍保留在预设中。",
      okText: prov.deletable ? "删除" : "清空",
      danger: true,
    });
    if (!ok) return;
    try {
      const res = prov.deletable
        ? await api(`/agent/providers/${encodeURIComponent(pid)}`, { method: "DELETE" })
        : await api(`/agent/providers/${encodeURIComponent(pid)}/clear`, { method: "POST" });
      if (agentState.editingProviderId === pid) {
        hub.dirty = false;
        agentState.editorExpanded = false;
      }
      await refreshConfig(res?.config);
      toast(prov.deletable ? `已删除线路：${prov.name}` : `已清空 ${prov.name} 的密钥`);
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function changeCardModel(pid, model, label) {
    try {
      const cfg = await api("/agent/config", {
        method: "PUT",
        body: JSON.stringify({ provider: pid, model, activate: pid === agentState.provider }),
      });
      await refreshConfig(cfg);
      toast(`${findAgentProvider(pid).name} 默认模型已切换为 ${label || model}`);
    } catch (err) {
      toast(err.message, true);
      render();
    }
  }

  /* ---------------- 预设弹窗 & 智能粘贴 ---------------- */
  function renderPresets() {
    const grid = $("sPresetGrid");
    if (!grid) return;
    const cat = agentState.presetCategory || "all";
    document.querySelectorAll("#sPresetCatTabs [data-preset-cat]").forEach((tab) => {
      const on = tab.dataset.presetCat === cat;
      tab.classList.toggle("active", on);
      tab.setAttribute("aria-selected", on ? "true" : "false");
    });
    const q = ($("aiPresetSearch")?.value || "").trim().toLowerCase();
    const providers = getAgentProviders();
    const items = presetList().filter((pr) => (cat === "all" || pr.category === cat) && (
      !q || [pr.name, pr.desc, pr.id, pr.default_base_url].some((v) => String(v || "").toLowerCase().includes(q))
    ));
    const tiles = items.map((pr) => {
      const added = providers.some((p) => isUsable(p) && (p.preset_id === pr.id || p.id === pr.builtin_id));
      const avatarCls = pr.protocol === "anthropic" ? "proto-anthropic" : (pr.category === "local" ? "cat-local" : "");
      const tagCls = pr.protocol === "anthropic" ? "anthropic" : (pr.category === "local" ? "local" : "");
      const tag = pr.protocol === "anthropic" ? "Anthropic" : (pr.category === "local" ? "Local" : "OpenAI");
      return `<button type="button" class="ai-preset-tile" data-preset-id="${esc(pr.id)}">
        ${avatarHtml(pr, avatarCls)}
        <span class="ai-preset-tile-body">
          <span class="ai-preset-tile-top">
            <span class="ai-preset-tile-name">${esc(pr.name)}</span>
            ${added ? `<span class="ai-preset-added">${icon("check")}已添加</span>` : `<span class="ai-proto-tag ${tagCls}">${esc(tag)}</span>`}
          </span>
          <span class="ai-preset-tile-desc">${esc(pr.desc || pr.default_base_url || CATEGORY_LABELS[pr.category] || "")}</span>
        </span>
      </button>`;
    }).join("");
    const blank = (cat === "all" || cat === "custom") && !q ? `<button type="button" class="ai-preset-tile is-blank" data-preset-id="__blank__">
      <span class="ai-pcard-avatar" aria-hidden="true">${icon("plus")}</span>
      <span class="ai-preset-tile-body">
        <span class="ai-preset-tile-top"><span class="ai-preset-tile-name">空白自定义接口</span></span>
        <span class="ai-preset-tile-desc">手动填写任意 OpenAI / Anthropic 兼容网关</span>
      </span>
    </button>` : "";
    grid.innerHTML = tiles + blank || `<div class="ai-preset-none">没有匹配的预设，可直接在上方粘贴 Key 与接口地址自动识别</div>`;
  }

  function openPresets(mode = "list") {
    closeMenus();
    renderPresets();
    renderParsePreview();
    openModal("aiPresetMask", mode === "paste" ? $("aiQuickImportText") : $("aiPresetSearch"));
  }

  async function pickPreset(presetId) {
    if (!(await confirmDiscard())) return;
    closeModal("aiPresetMask");
    try {
      if (presetId === "__blank__") {
        const res = await api("/agent/providers", { method: "POST", body: JSON.stringify({ activate: false }) });
        agentState.editingProviderId = res.id;
        agentState.editorExpanded = true;
        flash(res.id);
        await refreshConfig(res?.config);
        focusEditorField(res.id, "name");
        return;
      }
      const preset = presetList().find((p) => p.id === presetId);
      if (!preset) return;
      const builtin = preset.builtin_id ? getAgentProviders().find((p) => p.id === preset.builtin_id) : null;
      if (builtin && !isUsable(builtin) && !builtin.custom_base_url) {
        await openEditor(builtin.id, { focus: "key" });
        if ($("sAgentTestResult")) $("sAgentTestResult").textContent = `填写「${builtin.name}」的 API Key 后保存即可使用`;
        return;
      }
      const hasUsable = getAgentProviders().some(isUsable);
      const res = await api("/agent/providers", {
        method: "POST",
        body: JSON.stringify({ preset_id: preset.id, activate: !hasUsable && preset.category === "local" }),
      });
      agentState.editingProviderId = res.id;
      agentState.editorExpanded = true;
      flash(res.id);
      await refreshConfig(res?.config);
      focusEditorField(res.id, res?.provider?.base_url ? (isUsable(res.provider) ? "auto" : "key") : "url");
      toast(`已添加「${res?.provider?.name || preset.name}」，补全信息后保存即可`);
    } catch (err) {
      toast(err.message, true);
    }
  }

  function renderParsePreview() {
    const box = $("aiQuickImportPreview");
    const btn = $("aiQuickImportBtn");
    if (!box || !btn) return;
    const txt = ($("aiQuickImportText")?.value || "").trim();
    const info = hub.parsed;
    if (!txt || !info) {
      box.innerHTML = `<span class="ai-quick-tip">支持 sk-… / sk-ant-… / AIza… 密钥、环境变量格式与任意中转地址</span>`;
      btn.disabled = true;
      return;
    }
    const chips = [];
    const missingKey = !info.masked_key && !info.is_local;
    const missingUrl = info.is_generic_relay && !info.base_url;
    chips.push(info.masked_key
      ? `<span class="ai-chip ok">${icon("key")}${esc(info.masked_key)}</span>`
      : `<span class="ai-chip ${info.is_local ? "" : "warn"}">${info.is_local ? "本地免密" : "未识别到 Key"}</span>`);
    chips.push(info.base_url
      ? `<span class="ai-chip ok">${icon("globe")}${esc(hostLabel(info.base_url))}</span>`
      : `<span class="ai-chip ${missingUrl ? "warn" : ""}">${missingUrl ? "需要接口地址" : "使用官方地址"}</span>`);
    chips.push(`<span class="ai-chip">${info.protocol === "anthropic" ? "Anthropic 协议" : "OpenAI 兼容"}</span>`);
    if (info.preset_name) {
      chips.push(`<span class="ai-chip accent">${esc(info.is_generic_relay ? `${info.host || "自定义"} 中转` : info.preset_name)}</span>`);
    }
    box.innerHTML = chips.join("");
    btn.disabled = missingKey || missingUrl;
  }

  function scheduleParse() {
    clearTimeout(hub.parseTimer);
    const txt = ($("aiQuickImportText")?.value || "").trim();
    if (!txt) {
      hub.parsed = null;
      renderParsePreview();
      return;
    }
    hub.parseTimer = setTimeout(async () => {
      const seq = ++hub.parseSeq;
      try {
        const info = await api("/agent/providers/parse-paste", { method: "POST", body: JSON.stringify({ text: txt }) });
        if (seq !== hub.parseSeq) return;
        hub.parsed = info;
      } catch (_) {
        if (seq !== hub.parseSeq) return;
        hub.parsed = null;
      }
      renderParsePreview();
    }, 220);
  }

  async function quickImport() {
    const btn = $("aiQuickImportBtn");
    const txt = ($("aiQuickImportText")?.value || "").trim();
    if (!txt || !btn) return;
    if (!(await confirmDiscard())) return;
    btn.disabled = true;
    const orig = btn.textContent;
    btn.textContent = "识别并拉取模型中…";
    try {
      const res = await api("/agent/providers/quick-import", { method: "POST", body: JSON.stringify({ text: txt }) });
      $("aiQuickImportText").value = "";
      hub.parsed = null;
      closeModal("aiPresetMask");
      agentState.editorExpanded = false;
      flash(res.id);
      await refreshConfig(res?.config);
      const name = res?.provider?.name || "新线路";
      if (res.fetch_error) {
        toast(`已添加「${name}」，但拉取模型失败：${res.fetch_error}`, true);
      } else {
        toast(`✓ 已添加「${name}」· 拉取到 ${res.fetched_count} 个模型${res.activated ? " · 已设为当前线路" : "，点「启用」即可切换"}`);
      }
      requestAnimationFrame(() => {
        document.querySelector(`#sProviderCardsList .ai-pcard[data-pcard-id="${CSS.escape(res.id)}"]`)
          ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      });
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.textContent = orig;
      renderParsePreview();
    }
  }

  /* ---------------- 事件绑定 ---------------- */
  function bind() {
    const list = $("sProviderCardsList");
    if (!list) return;

    list.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-pcard-act]");
      if (!btn) return;
      const pid = btn.closest("[data-pcard-id]")?.dataset.pcardId;
      if (!pid) return;
      const act = btn.dataset.pcardAct;
      if (act === "menu") {
        const menu = btn.parentElement.querySelector(".ai-pcard-menu");
        closeMenus(menu);
        menu.hidden = !menu.hidden;
        btn.setAttribute("aria-expanded", menu.hidden ? "false" : "true");
        if (!menu.hidden) menu.querySelector("button")?.focus();
        return;
      }
      closeMenus();
      if (act === "edit") {
        if (agentState.editorExpanded && agentState.editingProviderId === pid) closeEditor();
        else openEditor(pid);
      } else if (act === "activate") activateLine(pid);
      else if (act === "test") testLine(pid);
      else if (act === "fetch") fetchModels(pid);
      else if (act === "dup") duplicateLine(pid);
      else if (act === "remove") removeLine(pid);
    });

    list.addEventListener("change", (e) => {
      const sel = e.target.closest("[data-pcard-model]");
      if (!sel) return;
      changeCardModel(sel.dataset.pcardModel, sel.value, sel.options[sel.selectedIndex]?.text);
    });

    const editor = $("sProviderEditorWrap");
    if (editor) {
      const markDirty = (e) => {
        if (e.target.matches?.("input, select, textarea")) setDirty(true);
      };
      editor.addEventListener("input", markDirty);
      editor.addEventListener("change", markDirty);
      editor.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          $("sSaveDeepseekBtn")?.click();
        }
      });
    }

    $("sCancelEditBtn")?.addEventListener("click", () => closeEditor());
    $("sSpeedtestAllBtn")?.addEventListener("click", () => speedtestAll());
    $("sOpenPresetBtn")?.addEventListener("click", () => openPresets("list"));
    document.querySelectorAll("[data-open-preset]").forEach((el) => {
      el.addEventListener("click", () => openPresets(el.dataset.openPreset));
    });

    $("sPresetCatTabs")?.addEventListener("click", (e) => {
      const tab = e.target.closest("[data-preset-cat]");
      if (!tab) return;
      agentState.presetCategory = tab.dataset.presetCat || "all";
      renderPresets();
    });
    $("aiPresetSearch")?.addEventListener("input", () => renderPresets());
    $("sPresetGrid")?.addEventListener("click", (e) => {
      const tile = e.target.closest("[data-preset-id]");
      if (tile) pickPreset(tile.dataset.presetId);
    });
    $("aiQuickImportText")?.addEventListener("input", scheduleParse);
    $("aiQuickImportText")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !$("aiQuickImportBtn")?.disabled) {
        e.preventDefault();
        quickImport();
      }
    });
    $("aiQuickImportBtn")?.addEventListener("click", () => quickImport());

    document.addEventListener("click", (e) => {
      if (!e.target.closest?.(".ai-pcard-more")) closeMenus();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeMenus();
    });
    // Keep relative "x 分钟前" tooltips fresh without hammering the backend.
    setInterval(() => {
      if (!agentState.editorExpanded && document.visibilityState === "visible" && $("sProviderCardsList")?.offsetParent) render();
    }, 60000);
  }

  bind();

  function miniLogoHtml(p, size = 14) {
    const key = logoKeyFor(p);
    if (key) {
      return `<img class="ai-logo${MONO_LOGOS.has(key) ? " is-mono" : ""}" src="/assets/ai-providers/${key}.svg" alt="" width="${size}" height="${size}" decoding="async">`;
    }
    return `<svg class="i" aria-hidden="true" style="width:${size}px;height:${size}px"><use href="#i-brain"></use></svg>`;
  }

  return {
    render,
    renderPresets,
    logoKeyFor,
    miniLogoHtml,
    isDirty: () => hub.dirty,
    clearDirty: () => { hub.dirty = false; },
    flash,
    openEditor,
    closeEditor,
    openPresets,
  };
})();

window.ProviderHub = ProviderHub;
window.openAiProviderEditor = function openAiProviderEditor(providerId = "", opts = {}) {
  const hasUsable = getAgentProviders().some((p) => p.has_api_key || p.is_local);
  if (opts.openPresets || !hasUsable) {
    ProviderHub.openPresets(hasUsable ? "list" : "paste");
    return;
  }
  ProviderHub.openEditor(providerId || agentState.provider);
};
ProviderHub.render();
