/* ---------------- 扩展中心双分类标签（工作台插件 / Chrome 扩展） ---------------- */
let _extCenterTab = sessionStorage.getItem("moltskin.ext_center_tab") === "chrome" ? "chrome" : "plugins";

function setExtensionsCenterTab(tab) {
  const next = tab === "chrome" ? "chrome" : "plugins";
  _extCenterTab = next;
  sessionStorage.setItem("moltskin.ext_center_tab", next);
  const isPlugins = next === "plugins";
  $("extTabPlugins")?.classList.toggle("active", isPlugins);
  $("extTabPlugins")?.setAttribute("aria-selected", String(isPlugins));
  $("extTabChrome")?.classList.toggle("active", !isPlugins);
  $("extTabChrome")?.setAttribute("aria-selected", String(!isPlugins));
  if ($("extPanePlugins")) $("extPanePlugins").hidden = !isPlugins;
  if ($("extPaneChrome")) $("extPaneChrome").hidden = isPlugins;
  if ($("extPluginsHeadActions")) $("extPluginsHeadActions").hidden = !isPlugins;
  if ($("extChromeHeadActions")) $("extChromeHeadActions").hidden = isPlugins;
  if ($("extPageSubtitle")) {
    $("extPageSubtitle").textContent = isPlugins
      ? "按需开关 AI 叠号台、跨境电商等内置工作台，或加载本地私有商业插件；停用后自动释放路由、界面与 MCP / AI 工具"
      : "支持 Chrome 应用商店链接 / 扩展 ID 一键下载，或上传本地 .crx / .zip 扩展包，按窗口独立挂载并隔离存储";
  }
  if (isPlugins) loadAppPlugins();
}
window.setExtensionsCenterTab = setExtensionsCenterTab;

if ($("extCenterTabs")) {
  $("extCenterTabs").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-ext-tab]");
    if (btn) setExtensionsCenterTab(btn.dataset.extTab);
  });
  setExtensionsCenterTab(_extCenterTab);
}

/* ---------------- 扩展中心与可加载应用插件 ---------------- */
let _appPluginsState = { disabled_by_env: false, plugins: [], needsReload: false };

async function loadAppPlugins() {
  if (!$("appPluginsGrid")) return;
  try {
    const res = await api("/plugins");
    _appPluginsState = {
      disabled_by_env: Boolean(res?.disabled_by_env),
      plugins: Array.isArray(res?.plugins) ? res.plugins : [],
      needsReload: _appPluginsState.needsReload,
    };
    renderAppPlugins();
  } catch (err) {
    toast(err.message, true);
  }
}

function renderAppPlugins() {
  const grid = $("appPluginsGrid");
  if (!grid) return;
  const reloadBar = $("appPluginsReloadBar");
  if (reloadBar) {
    if (_appPluginsState.needsReload) {
      reloadBar.hidden = false;
      reloadBar.innerHTML = `<span>插件启用状态已变更，刷新面板即可立即挂载或卸载对应工作台界面。</span><button class="btn small primary" type="button" id="appPluginApplyReloadBtn">立即刷新面板</button>`;
      $("appPluginApplyReloadBtn")?.addEventListener("click", () => window.location.reload());
    } else {
      reloadBar.hidden = true;
      reloadBar.replaceChildren();
    }
  }
  if (_appPluginsState.disabled_by_env) {
    grid.innerHTML = `<div class="app-plugin-empty">当前以 <code>MOLTSKIN_DISABLE_EXTENSIONS=1</code> 纯核心模式运行，应用插件加载已关闭。</div>`;
    return;
  }
  const list = _appPluginsState.plugins || [];
  const enabledCount = list.filter((x) => x.enabled).length;
  const tabCnt = $("extTabPluginsCount");
  if (tabCnt) {
    tabCnt.hidden = list.length === 0;
    tabCnt.textContent = `${enabledCount}/${list.length}`;
  }
  if (!list.length) {
    grid.innerHTML = `<div class="app-plugin-empty">暂无已发现的工作台插件，可点击右上角「加载本地插件」挂载含 <code>moltskin_extension.py</code> 的目录。</div>`;
    return;
  }
  const sourceLabel = {
    builtin: "内置插件",
    bundled: "本地扩展",
    user_dir: "自定义目录",
    env: "环境变量",
    entry_point: "Python 包",
  };
  const pluginIconName = {
    ai_accounts: "layers",
    ai_web: "nav-shield",
    ecommerce: "nav-store",
    scraper: "nav-bolt",
    social: "nav-post-cal",
  };
  const pluginTint = {
    ai_accounts: "#7c3aed",
    ai_web: "#2563eb",
    ecommerce: "#ea580c",
    scraper: "#0d9488",
    social: "#db2777",
  };
  grid.innerHTML = list.map((p) => {
    const firstMode = (p.workspace_modes || [])[0];
    const modeLoaded = firstMode && (window.MOLTSKIN_EXTENSIONS || []).some((e) => e.id === p.id);
    const caps = [
      p.has_mcp_tools ? `<span class="apc-cap" title="启用后自动向 MCP 暴露该工作台工具">MCP</span>` : "",
      p.agent_tool_count > 0 ? `<span class="apc-cap" title="启用后自动向 AI 中控暴露 ${p.agent_tool_count} 个工具">AI 工具</span>` : "",
    ].join("");
    const meta = [p.author, `v${p.version || "0.1.0"}`, sourceLabel[p.source] || p.source || "插件"].filter(Boolean);
    let action = "";
    if (p.enabled && firstMode && modeLoaded) {
      action = `<button class="apc-open" type="button" data-app-plugin-open="${esc(firstMode.key)}">打开工作台${icon("right")}</button>`;
    } else if (p.enabled && firstMode) {
      action = `<span class="apc-hint">刷新面板后可打开</span>`;
    } else if (!p.enabled) {
      action = `<span class="apc-hint">未启用</span>`;
    }
    return `<article class="app-plugin-card ${p.enabled ? "is-on" : "is-off"}" style="--plg:${pluginTint[p.id] || "var(--accent)"}">
      <div class="apc-head">
        <div class="apc-ico" aria-hidden="true">${icon(pluginIconName[p.id] || "layers")}</div>
        <div class="apc-title">
          <div class="apc-name" title="${esc(p.name)} · ${esc(p.id)}">${esc(p.name)}</div>
          <div class="apc-meta">${meta.map((m) => `<span>${esc(m)}</span>`).join("")}</div>
        </div>
        <label class="switch" title="${p.enabled ? "已启用" : "已停用"}">
          <input type="checkbox" data-app-plugin-toggle="${esc(p.id)}" ${p.enabled ? "checked" : ""} aria-label="${esc(p.name)}">
          <span></span>
        </label>
      </div>
      <p class="apc-desc">${esc(p.description || "Moltskin 可插拔工作台插件。")}</p>
      <div class="apc-foot">
        <div class="apc-caps">${caps}</div>
        <div class="apc-ops">
          ${action}
          ${p.removable ? `<button class="icon-btn danger" type="button" data-app-plugin-remove="${esc(p.id)}" aria-label="移除本地插件" title="移除本地插件">${icon("trash")}</button>` : ""}
        </div>
      </div>
    </article>`;
  }).join("");
}

if ($("appPluginsGrid")) {
  $("appPluginsGrid").addEventListener("change", async (e) => {
    const toggle = e.target.closest("[data-app-plugin-toggle]");
    if (!toggle) return;
    const pid = toggle.dataset.appPluginToggle;
    const nextEnabled = Boolean(toggle.checked);
    toggle.disabled = true;
    try {
      const updated = await api(`/plugins/${encodeURIComponent(pid)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      _appPluginsState.needsReload = true;
      toast(`插件「${updated?.name || pid}」已${nextEnabled ? "启用" : "停用"}，点击「立即刷新面板」生效`);
      await loadAppPlugins();
    } catch (err) {
      toggle.checked = !nextEnabled;
      toast(err.message, true);
    } finally {
      toggle.disabled = false;
    }
  });
  $("appPluginsGrid").addEventListener("click", async (e) => {
    const openBtn = e.target.closest("[data-app-plugin-open]");
    if (openBtn) {
      const modeKey = openBtn.dataset.appPluginOpen;
      if (typeof window.setWorkspaceMode === "function") {
        window.setWorkspaceMode(modeKey, true);
      }
      return;
    }
    const delBtn = e.target.closest("[data-app-plugin-remove]");
    if (delBtn) {
      const pid = delBtn.dataset.appPluginRemove;
      const ok = await askConfirm({
        title: "移除本地插件目录",
        text: `确定从 Moltskin 卸载本地插件 <strong>${esc(pid)}</strong> 吗？（不会删除磁盘源码文件）`,
        okText: "确认移除",
        danger: true,
      });
      if (!ok) return;
      try {
        await api(`/plugins/${encodeURIComponent(pid)}`, { method: "DELETE" });
        _appPluginsState.needsReload = true;
        toast("已移除本地插件");
        await loadAppPlugins();
      } catch (err) {
        toast(err.message, true);
      }
    }
  });
}

if ($("appPluginRefreshBtn")) {
  $("appPluginRefreshBtn").onclick = () => loadAppPlugins();
}

if ($("appPluginLoadDirBtn")) {
  $("appPluginLoadDirBtn").onclick = async () => {
    const dir = await askText({
      title: "加载本地应用插件",
      label: "本地插件目录路径（需包含 moltskin_extension.py）",
      value: "",
      hint: "加载后将自动校验并注册插件路由与工作台界面，刷新面板即可使用。",
    });
    if (!dir || !dir.trim()) return;
    try {
      const created = await api("/plugins/load", {
        method: "POST",
        body: JSON.stringify({ path: dir.trim() }),
      });
      _appPluginsState.needsReload = true;
      toast(`已加载插件：${created?.name || created?.id}`);
      await loadAppPlugins();
    } catch (err) {
      toast(err.message, true);
    }
  };
}

async function loadExtensions() {
  loadAppPlugins();
  try {
    state.extensions = await api("/extensions");
    renderExtensions();
    setNavBadge("navExtensions", state.extensions.length);
  } catch (err) { toast(err.message, true); }
}

function renderExtensions() {
  const list = state.extensions || [];
  const chromeCnt = $("extTabChromeCount");
  if (chromeCnt) {
    chromeCnt.hidden = list.length === 0;
    chromeCnt.textContent = String(list.length);
  }
  const enabledCnt = list.filter((e) => e.enabled !== false).length;
  const totalMounts = list.reduce((acc, e) => acc + Number(e.profiles || 0), 0);
  const coveredSet = new Set();
  list.forEach((e) => (e.profile_ids || []).forEach((pid) => coveredSet.add(pid)));
  const totalProfs = (state.profiles || []).length;

  if ($("extQuota")) {
    $("extQuota").innerHTML = `
      <div class="quota-card">
        <div class="quota-top"><span class="quota-label">已安装扩展</span><span class="quota-meta">本地离线库</span></div>
        <div class="quota-main"><div class="quota-value"><strong>${list.length.toLocaleString("zh-CN")}</strong><span class="quota-limit">个扩展包</span></div></div>
        <div class="quota-track" aria-hidden="true"><span style="width:${list.length ? 100 : 0}%"></span></div>
      </div>
      <div class="quota-card">
        <div class="quota-top"><span class="quota-label">启用状态</span><span class="quota-meta">${list.length ? Math.round((enabledCnt / list.length) * 100) + "%" : "—"}</span></div>
        <div class="quota-main"><div class="quota-value"><strong>${enabledCnt.toLocaleString("zh-CN")}</strong><span class="quota-limit">/ ${list.length.toLocaleString("zh-CN")} 已启用</span></div></div>
        <div class="quota-track" aria-hidden="true"><span style="width:${list.length ? ((enabledCnt / list.length) * 100).toFixed(1) : 0}%"></span></div>
      </div>
      <div class="quota-card">
        <div class="quota-top"><span class="quota-label">窗口挂载</span><span class="quota-meta">覆盖 ${coveredSet.size} / ${totalProfs} 窗</span></div>
        <div class="quota-main"><div class="quota-value"><strong>${totalMounts.toLocaleString("zh-CN")}</strong><span class="quota-limit">次分配</span></div></div>
        <div class="quota-track" aria-hidden="true"><span style="width:${totalProfs ? Math.min(100, (coveredSet.size / totalProfs) * 100).toFixed(1) : 0}%"></span></div>
      </div>
      <div class="quota-card">
        <div class="quota-top"><span class="quota-label">存储隔离</span><span class="quota-meta">CRX3 / MV3</span></div>
        <div class="quota-main"><div class="quota-value"><strong>独立</strong><span class="quota-limit">随窗口持久化</span></div></div>
        <div class="quota-track" aria-hidden="true"><span style="width:100%"></span></div>
      </div>`;
  }

  $("extEmpty").style.display = list.length ? "none" : "block";
  $("extGrid").innerHTML = list.map((e) => {
    const size = e.size > 1024 * 1024 ? `${(e.size / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(e.size / 1024))} KB`;
    const pids = Array.isArray(e.profile_ids) ? e.profile_ids : [];
    const mountedProfs = pids.map((pid) => state.profiles.find((p) => p.id === pid)).filter(Boolean);
    const avatarsHtml = mountedProfs.length && typeof agentAvatar === "function"
      ? `<span class="group-avatar-stack">${mountedProfs.slice(0, 4).map((m) => agentAvatar(m, true)).join("")}${mountedProfs.length > 4 ? `<span class="group-avatar-more">+${mountedProfs.length - 4}</span>` : ""}</span>`
      : "";
    const mountCnt = Number(e.profiles ?? pids.length);
    return `<article class="ext-card ${e.enabled === false ? "disabled" : ""}">
      <div class="ext-card-top">
        <div class="ext-icon">${e.icon ? `<img src="${esc(e.icon)}" alt="">` : icon("puzzle")}</div>
        <div class="ext-head-main">
          <div class="ext-name" title="${esc(e.name)}">${esc(e.name)}</div>
          <div class="ext-badges">
            ${e.version ? `<span class="ext-badge">v${esc(e.version)}</span>` : ""}
            ${e.manifest_version ? `<span class="ext-badge">MV${esc(e.manifest_version)}</span>` : ""}
            <span class="ext-badge">${size}</span>
            ${e.chrome_id ? `<span class="ext-badge" title="Chrome 扩展 ID: ${esc(e.chrome_id)}">${esc(e.chrome_id.slice(0, 8))}…</span>` : ""}
          </div>
        </div>
        <label class="switch" title="${e.enabled === false ? "已全局停用" : "已启用"}">
          <input type="checkbox" data-ext-enable="${esc(e.id)}" ${e.enabled === false ? "" : "checked"}>
          <span></span>
        </label>
      </div>
      <div class="ext-desc" title="${esc(e.description || "")}">${esc(e.description || "本地解包 Chromium 扩展，分配窗口后在启动时自动加载。")}</div>
      <label style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 9px;border-radius:7px;background:var(--panel-2);border:1px solid var(--border-soft);font-size:12px;cursor:pointer">
        <span>新窗口默认启用</span>
        <input type="checkbox" data-ext-automount="${esc(e.id)}" ${e.auto_mount ? "checked" : ""}>
      </label>
      <div class="ext-card-foot">
        <div class="ext-mount-info">
          ${avatarsHtml}
          <span class="proxy-use-pill ${mountCnt ? "" : "zero"}">${mountCnt ? `${mountCnt} 窗口挂载` : "暂未分配"}</span>
        </div>
        <div class="ext-actions">
          <button class="btn small" type="button" data-ext-assign="${esc(e.id)}">分配窗口</button>
          <button class="icon-btn danger" type="button" data-ext-del="${esc(e.id)}" aria-label="删除扩展">${icon("trash")}</button>
        </div>
      </div>
    </article>`;
  }).join("");
}

function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

async function uploadExtensionFile(file) {
  if (!file) return;
  if (!/\.(crx|zip)$/i.test(file.name)) {
    return toast("请选择 .crx 或 .zip 格式的 Chromium 扩展包", true);
  }
  const btn = $("uploadExtBtn");
  btn.disabled = true;
  btn.textContent = "解析上传中…";
  try {
    const content = await readFileBase64(file);
    const created = await api("/extensions", {
      method: "POST",
      body: JSON.stringify({ filename: file.name, content }),
    });
    toast(`已添加扩展：${created.name}`);
    await loadExtensions();
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<svg class="i"><use href="#i-plus"/></svg>上传本地包`;
    $("extFile").value = "";
  }
}

async function installExtensionFromStore() {
  const input = $("extStoreInput");
  const btn = $("extStoreInstallBtn");
  const source = (input?.value || "").trim();
  if (!source) {
    toast("请先粘贴 Chrome 应用商店链接或 32 位扩展 ID", true);
    input?.focus();
    return;
  }
  if (btn) {
    btn.disabled = true;
    btn.textContent = "下载解压中…";
  }
  try {
    const res = await api("/extensions/from-store", {
      method: "POST",
      body: JSON.stringify({ source }),
    });
    if (res?.already_installed) {
      toast(`扩展「${res.name}」已在本地扩展库中`);
    } else {
      toast(`已从 Chrome 商店安装：${res?.name || source}`);
    }
    if (input) input.value = "";
    await loadExtensions();
  } catch (err) {
    toast(err.message || "从商店安装失败", true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "下载并安装";
    }
  }
}

if ($("extStoreInstallBtn")) {
  $("extStoreInstallBtn").onclick = installExtensionFromStore;
}
if ($("extStoreInput")) {
  $("extStoreInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      if (e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      installExtensionFromStore();
    }
  });
}
if ($("extStoreBar")) {
  $("extStoreBar").addEventListener("click", (e) => {
    const chip = e.target.closest("[data-ext-store-id]");
    if (!chip) return;
    const id = chip.getAttribute("data-ext-store-id") || "";
    const inp = $("extStoreInput");
    if (inp && id) {
      inp.value = id;
      inp.focus();
      inp.select();
    }
  });
}


$("uploadExtBtn").onclick = () => $("extFile").click();
$("emptyExtAdd").onclick = (e) => { e.stopPropagation(); $("extFile").click(); };
if ($("extDropzone")) {
  const dz = $("extDropzone");
  dz.addEventListener("click", (e) => {
    if (!e.target.closest("button")) $("extFile").click();
  });
  dz.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("extFile").click(); }
  });
  ["dragenter", "dragover"].forEach((ev) => dz.addEventListener(ev, (e) => {
    e.preventDefault();
    dz.classList.add("dragover");
  }));
  ["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => {
    e.preventDefault();
    dz.classList.remove("dragover");
  }));
  dz.addEventListener("drop", (e) => {
    const f = e.dataTransfer?.files?.[0];
    if (f) uploadExtensionFile(f);
  });
}
$("extFile").addEventListener("change", (e) => uploadExtensionFile(e.target.files[0]));

$("refreshExtensions").onclick = () => loadExtensions();

let assigningExtId = null;
function openExtAssignModal(ext) {
  if (!ext) return;
  if (!state.profiles.length) return toast("当前还没有创建浏览器窗口", true);
  assigningExtId = ext.id;
  $("extAssignTitle").textContent = `分配扩展 · ${ext.name}`;
  const selected = new Set(ext.profile_ids || []);
  const ordered = state.profiles.toSorted((a, b) => profileSeq(a.id) - profileSeq(b.id));
  const groups = state.groups || [];

  $("extAssignGroupBar").innerHTML = `
    <button type="button" class="btn small" data-ext-sel="all">全选</button>
    <button type="button" class="btn small" data-ext-sel="none">清空</button>
    ${groups.map((g) => `<button type="button" class="btn small ghost" data-ext-grp="${esc(g.id)}">+ ${esc(g.name)}</button>`).join("")}
  `;

  $("extAssignList").innerHTML = ordered.map((p) => `
    <label class="ext-assign-row">
      <input type="checkbox" data-ext-pid="${esc(p.id)}" data-grp-id="${esc(p.group?.id || "")}" ${selected.has(p.id) ? "checked" : ""}>
      ${typeof agentAvatar === "function" ? agentAvatar(p, true) : ""}
      <span class="seq">#${profileSeq(p.id)}</span>
      <span class="nm">${esc(p.name)}</span>
      ${p.status === "running" ? `<span class="muted" style="font-size:11px;flex:none">运行中·重启生效</span>` : ""}
      <span class="grp">${esc(p.group?.name || "未归组")}</span>
    </label>
  `).join("");

  const syncCount = () => {
    const cnt = $("extAssignList").querySelectorAll("input:checked").length;
    $("extAssignCount").textContent = `已选 ${cnt} / ${ordered.length} 个窗口`;
  };
  syncCount();
  $("extAssignList").onchange = syncCount;
  $("extAssignGroupBar").onclick = (ev) => {
    const selBtn = ev.target.closest("[data-ext-sel]");
    const grpBtn = ev.target.closest("[data-ext-grp]");
    if (selBtn) {
      const check = selBtn.dataset.extSel === "all";
      $("extAssignList").querySelectorAll("input[type='checkbox']").forEach((cb) => { cb.checked = check; });
      syncCount();
    } else if (grpBtn) {
      const gid = grpBtn.dataset.extGrp;
      $("extAssignList").querySelectorAll(`input[data-grp-id="${CSS.escape(gid)}"]`).forEach((cb) => { cb.checked = true; });
      syncCount();
    }
  };
  openModal("extAssignMask");
}

if ($("saveExtAssignBtn")) {
  $("saveExtAssignBtn").onclick = async () => {
    if (!assigningExtId) return;
    const pids = [...$("extAssignList").querySelectorAll("input:checked")].map((cb) => cb.dataset.extPid);
    const btn = $("saveExtAssignBtn");
    btn.disabled = true;
    try {
      const res = await api(`/extensions/${encodeURIComponent(assigningExtId)}/profiles`, {
        method: "PUT",
        body: JSON.stringify({ profile_ids: pids }),
      });
      closeModal("extAssignMask");
      const note = res.running_affected ? `（${res.running_affected} 个运行中窗口将在下次重启后生效）` : "";
      toast(`已分配至 ${res.profile_ids.length} 个窗口${note}`);
      await loadExtensions();
      await refresh();
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  };
}

$("extGrid").addEventListener("change", async (e) => {
  const autoToggle = e.target.closest("[data-ext-automount]");
  if (autoToggle) {
    try {
      await api(`/extensions/${encodeURIComponent(autoToggle.dataset.extAutomount)}`, {
        method: "PATCH",
        body: JSON.stringify({ auto_mount: autoToggle.checked }),
      });
      toast(autoToggle.checked ? "已开启：后续新建窗口将自动挂载此扩展" : "已关闭新窗口默认挂载");
      await loadExtensions();
    } catch (err) {
      toast(err.message, true);
      autoToggle.checked = !autoToggle.checked;
    }
    return;
  }
  const toggle = e.target.closest("[data-ext-enable]");
  if (!toggle) return;
  try {
    await api(`/extensions/${encodeURIComponent(toggle.dataset.extEnable)}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: toggle.checked }),
    });
    await loadExtensions();
  } catch (err) {
    toast(err.message, true);
    toggle.checked = !toggle.checked;
  }
});

$("extGrid").addEventListener("click", async (e) => {
  const del = e.target.closest("[data-ext-del]");
  const assign = e.target.closest("[data-ext-assign]");
  if (del) {
    const ext = state.extensions.find((x) => x.id === del.dataset.extDel);
    const ok = await askConfirm({
      title: "删除扩展",
      text: `删除「<b>${esc(ext?.name || "")}</b>」？已分配该扩展的环境将不再加载它。`,
      okText: "删除", danger: true,
    });
    if (!ok) return;
    try {
      await api(`/extensions/${ext.id}`, { method: "DELETE" });
      toast("已删除");
      await loadExtensions();
      await refresh();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (assign) {
    const ext = state.extensions.find((x) => x.id === assign.dataset.extAssign);
    openExtAssignModal(ext);
  }
});

/* 环境详情里的扩展选择 */
async function loadDetailExtensions(id) {
  const box = $("detailExtensions");
  box.innerHTML = '<span class="muted">加载中…</span>';
  try {
    const [all, current] = await Promise.all([
      Promise.resolve(state.extensions.length ? state.extensions : api("/extensions")),
      api(`/profiles/${id}/extensions`),
    ]);
    state.extensions = all;
    if (!all.length) {
      box.innerHTML = '<span class="muted">还没有扩展，先去「扩展中心」上传</span>';
      return;
    }
    const selected = new Set(current.ids);
    box.innerHTML = all.map((e) => `<label class="ext-option">
      <input type="checkbox" data-ext-toggle="${e.id}" ${selected.has(e.id) ? "checked" : ""}>
      <span class="grow">${esc(e.name)}${e.version ? ` · v${esc(e.version)}` : ""}</span>
    </label>`).join("");
  } catch (err) {
    box.innerHTML = `<div class="check-warning">${esc(err.message)}</div>`;
  }
}

$("reloadExtBtn").onclick = () => detailId && loadDetailExtensions(detailId);
$("detailExtensions").addEventListener("change", async (e) => {
  const box = e.target.closest("[data-ext-toggle]");
  if (!box || !detailId) return;
  const ids = [...$("detailExtensions").querySelectorAll("[data-ext-toggle]")]
    .filter((el) => el.checked)
    .map((el) => el.dataset.extToggle);
  try {
    await api(`/profiles/${detailId}/extensions`, { method: "PUT", body: JSON.stringify({ ids }) });
    toast("扩展已更新，重启窗口后生效");
    await loadExtensions();
  } catch (err) {
    toast(err.message, true);
    box.checked = !box.checked;
  }
});

