let kernelsPollTimer = null;

function renderKernelsList(data) {
  const box = $("kernelsList");
  if (!box) return;
  const items = Array.isArray(data?.kernels) ? data.kernels : [];
  if (!items.length) {
    box.innerHTML = `<div class="st-row-desc">暂无可用内核信息</div>`;
    return;
  }
  let hasBusy = false;
  box.innerHTML = items.map(k => {
    const task = k.task || null;
    const busy = task && ["downloading", "verifying", "extracting"].includes(task.state);
    if (busy) hasBusy = true;
    const label = (window.__moltskinLang === "en" ? k.channel_label : k.channel_label_zh) || k.channel_label;
    const desc = (window.__moltskinLang === "en" ? k.description : k.description_zh) || k.description || "";

    const dotClass = busy ? "busy" : (task && task.state === "failed" ? "err" : (k.installed ? (k.legacy ? "warn" : "ok") : ""));
    const defaultTag = k.is_default ? `<span class="st-rec-pill">默认</span>` : "";
    const recTag = !k.is_default && k.recommended
      ? `<span class="km-sec-pill ok">推荐主力${k.patch_rev ? `<span class="mono" data-no-i18n> · ${esc(k.patch_rev)}</span>` : ""}</span>`
      : (k.is_default && k.patch_rev && !k.legacy ? `<span class="km-sec-pill ok" data-no-i18n>${esc(k.patch_rev)}</span>` : "");
    const legacyTag = k.legacy
      ? `<span class="km-sec-pill warn">历史兼容内核（未含最新防关联补丁）</span>`
      : "";
    const legacyNote = k.legacy
      ? `<div class="km-desc" style="margin-top:3px;color:var(--warn)">${esc((window.__moltskinLang === "en" ? k.legacy_notice : k.legacy_notice_zh) || "历史兼容内核（未含最新防关联补丁），日常与高风控环境建议默认使用 Chromium 159.0.8154.113 (v120)。")}</div>`
      : "";

    const metaParts = [];
    if (desc) metaParts.push(esc(desc));
    if (k.installed && k.capabilities_count > 0) metaParts.push(`${k.capabilities_count} 项原生能力`);
    if (k.installed && !k.is_default && k.installed_size_mb > 0) metaParts.push(`${k.installed_size_mb} MB`);
    if (!k.installed && k.download_available && k.download_size_mb > 0) metaParts.push(`约 ${k.download_size_mb} MB`);
    if (k.profiles_count > 0) metaParts.push(`${k.profiles_count} 个环境使用`);

    let actionHtml = "";
    if (k.is_default) {
      actionHtml = `<span class="km-state ok">已内置</span>`;
    } else if (busy) {
      const stateMap = { downloading: `下载中 ${task.progress_pct || 0}%`, verifying: "校验中…", extracting: "解压中…" };
      actionHtml = `<span class="km-state">${esc(stateMap[task.state] || "处理中…")}</span>`;
    } else if (!k.installed && k.download_available) {
      const btnCls = k.legacy ? "btn small" : "btn small primary";
      actionHtml = `<button class="${btnCls}" type="button" data-kernel-install="${esc(k.version)}">下载安装</button>`;
    } else if (k.can_uninstall) {
      const dis = k.running_count > 0 ? "disabled title='请先关闭使用该内核的窗口'" : "";
      actionHtml = `<span class="km-state ok">已安装</span><button class="btn small" type="button" ${dis} data-kernel-uninstall="${esc(k.version)}">卸载</button>`;
    } else if (k.installed) {
      actionHtml = `<span class="km-state ok">已安装</span>`;
    } else {
      actionHtml = `<span class="km-state">待发布</span>`;
    }

    let progressBar = "";
    if (busy) {
      const pct = Math.max(4, Math.min(100, Number(task.progress_pct || 0)));
      const dlMb = task.downloaded_bytes ? `${(task.downloaded_bytes / (1024 * 1024)).toFixed(1)} MB` : "";
      const totMb = task.total_bytes ? ` / ${(task.total_bytes / (1024 * 1024)).toFixed(1)} MB` : "";
      progressBar = `
        <div class="km-prog">
          <div class="km-prog-track"><div class="km-prog-fill" style="width:${pct}%"></div></div>
          ${dlMb ? `<div class="km-prog-meta mono">${dlMb}${totMb}</div>` : ""}
        </div>`;
    }

    const errLine = (task && task.state === "failed" && task.error)
      ? `<div class="km-state err" style="margin-top:4px;font-weight:400">${esc(task.error)}</div>`
      : "";

    return `
      <div class="km-row">
        <div class="km-main">
          <span class="km-logo" aria-hidden="true"><img src="/browser-icon.svg" alt="" width="22" height="22"><span class="km-dot ${dotClass}"></span></span>
          <div class="km-info">
            <div class="km-title">
              <span class="km-ver mono">Chromium ${esc(k.version)}</span>
              <span class="km-channel">${esc(label)}</span>
              ${defaultTag}${recTag}${legacyTag}
            </div>
            <div class="km-desc">${metaParts.join(" · ")}</div>
            ${legacyNote}
            ${progressBar}
            ${errLine}
          </div>
        </div>
        <div class="km-act">${actionHtml}</div>
      </div>`;
  }).join("");

  if (kernelsPollTimer) {
    clearTimeout(kernelsPollTimer);
    kernelsPollTimer = null;
  }
  if (hasBusy) {
    kernelsPollTimer = setTimeout(() => loadKernels(true), 1200);
  }
}

async function loadKernels(silent = false) {
  try {
    const data = await api("/kernels");
    renderKernelsList(data);
    if (silent) {
      const engine = await api("/engine");
      renderEngine(engine);
    }
  } catch (err) {
    if (!silent) toast(err.message, true);
  }
}

async function installKernelVersion(version) {
  try {
    await api("/kernels/install", { method: "POST", body: JSON.stringify({ version }) });
    toast(`开始下载安装 Chromium ${version}`);
    loadKernels(true);
  } catch (err) {
    toast(err.message, true);
  }
}

async function uninstallKernelVersion(version) {
  if (!confirm(`确认卸载扩展内核 Chromium ${version}？不会删除任何浏览器环境数据。`)) return;
  try {
    await api(`/kernels/${encodeURIComponent(version)}`, { method: "DELETE" });
    toast(`已卸载 Chromium ${version}`);
    await loadKernels(true);
  } catch (err) {
    toast(err.message, true);
  }
}

if ($("refreshKernelsBtn")) {
  $("refreshKernelsBtn").addEventListener("click", () => loadKernels(false));
}


let updatePollTimer = null;

function formatUpdateBytes(bytes) {
  const n = Number(bytes || 0);
  if (n <= 0) return "";
  return `${Math.max(1, Math.round(n / (1024 * 1024)))} MB`;
}

function renderUpdateView(statusData, checkData) {
  if (statusData?.current_version) {
    syncServerVersion(statusData.current_version);
  }
  const check = checkData || statusData?.last_check || null;
  const job = statusData?.job || null;
  const tagEl = $("updStatusTag");
  const descEl = $("updDescText");
  const installBtn = $("updInstallBtn");
  const linkEl = $("updReleaseLink");
  const notesEl = $("updNotesBox");
  const progWrap = $("updProgressWrap");
  const progFill = $("updProgressFill");
  const progMsg = $("updProgressMsg");

  const busy = job && ["downloading", "verifying", "applying"].includes(job.state);
  $("updCheckBtn").disabled = Boolean(busy);

  if (check) {
    if (check.html_url) linkEl.href = check.html_url;
    if (check.has_update) {
      const sz = formatUpdateBytes(check.asset_size);
      tagEl.hidden = false;
      tagEl.className = "upd-status-tag has-update";
      tagEl.textContent = `可升级至 v${check.latest_version}`;
      descEl.textContent = `发现新版本 v${check.latest_version}${sz ? `（${sz}）` : ""}。升级仅替换客户端程序，全部浏览器窗口、Cookie 登录态与本地配置 100% 保留。`;
      installBtn.hidden = false;
      installBtn.disabled = Boolean(busy);
      installBtn.textContent = check.can_auto_install ? "一键下载并安装" : "下载新版本安装包";
      linkEl.hidden = false;
      if (check.notes_summary) {
        notesEl.hidden = false;
        notesEl.textContent = check.notes_summary;
      } else {
        notesEl.hidden = true;
      }
    } else if (check.channel_isolated) {
      tagEl.hidden = false;
      tagEl.className = "upd-status-tag";
      tagEl.textContent = "独立更新通道";
      descEl.textContent = check.message || "当前为带扩展的定制版本，已屏蔽公开开源版更新以防覆盖扩展。";
      installBtn.hidden = true;
      linkEl.hidden = true;
      notesEl.hidden = true;
    } else {
      tagEl.hidden = false;
      tagEl.className = "upd-status-tag";
      tagEl.textContent = "已是最新版本";
      descEl.textContent = "当前运行版本已是最新发行版；所有窗口指纹、Cookie 登录态与代理数据均独立存储于本地数据目录。";
      installBtn.hidden = true;
      linkEl.hidden = true;
      notesEl.hidden = true;
    }
  }

  if (job && job.state !== "idle") {
    if (["downloading", "verifying", "applying", "ready_manual"].includes(job.state)) {
      progWrap.hidden = false;
      progFill.style.width = `${Math.max(2, Math.min(100, Number(job.percent || 0)))}%`;
      progMsg.textContent = job.message || "正在处理更新…";
    } else if (job.state === "error") {
      progWrap.hidden = false;
      progFill.style.width = "0%";
      progMsg.textContent = job.error || "下载更新失败，请重试或点击「版本详情」手动下载";
    }
  } else {
    progWrap.hidden = true;
  }
}

async function loadUpdateStatus() {
  try {
    const statusData = await api("/system/update/status");
    renderUpdateView(statusData, null);
    if (statusData?.job && ["downloading", "verifying", "applying"].includes(statusData.job.state)) {
      scheduleUpdatePolling();
    }
  } catch (_) {}
}

function scheduleUpdatePolling() {
  if (updatePollTimer) return;
  let sawApplying = false;
  let consecErrors = 0;
  const MAX_CONSEC_ERRORS = 12;
  const BASE_DELAY_MS = 900;
  const MAX_BACKOFF_MS = 10000;
  const rawStart = ($("updCurVer")?.textContent || (typeof PAGE_VERSION === "string" ? PAGE_VERSION : "")).trim();
  const startVer = rawStart ? (rawStart.startsWith("v") ? rawStart : `v${rawStart}`) : "";

  const stopPoll = () => {
    if (updatePollTimer) {
      clearTimeout(updatePollTimer);
      updatePollTimer = null;
    }
  };

  const pollOnce = async () => {
    updatePollTimer = null;
    try {
      const statusData = await api("/system/update/status");
      consecErrors = 0;
      renderUpdateView(statusData, null);
      const st = statusData?.job?.state;
      const newVer = statusData?.current_version ? `v${statusData.current_version}` : "";
      if (st === "applying") sawApplying = true;
      const versionChanged = Boolean(startVer && newVer && newVer !== startVer);
      if (versionChanged || (sawApplying && st === "idle")) {
        stopPoll();
        toast(`已升级至 ${newVer || "最新版本"}，正在自动刷新界面…`);
        setTimeout(() => window.location.reload(), 900);
        return;
      }
      if (!["downloading", "verifying", "applying"].includes(st)) {
        stopPoll();
        if (st === "ready_manual") toast("新版本安装包已下载校验完成并为您打开");
        if (st === "error" && statusData?.job?.error) toast(statusData.job.error, true);
        return;
      }
      updatePollTimer = setTimeout(pollOnce, BASE_DELAY_MS);
    } catch (_) {
      // During macOS self-update apply, daemon restarts briefly — back off with a bounded retry ceiling
      sawApplying = true;
      consecErrors += 1;
      if (consecErrors >= MAX_CONSEC_ERRORS) {
        stopPoll();
        toast("更新状态轮询失败，请稍后手动刷新页面查看版本", true);
        return;
      }
      const delay = Math.min(MAX_BACKOFF_MS, Math.round(BASE_DELAY_MS * Math.pow(1.6, consecErrors - 1)));
      updatePollTimer = setTimeout(pollOnce, delay);
    }
  };

  updatePollTimer = setTimeout(pollOnce, BASE_DELAY_MS);
}

$("updCheckBtn").onclick = async () => {
  const btn = $("updCheckBtn");
  const txt = $("updCheckBtnText");
  btn.disabled = true;
  txt.textContent = "正在检查…";
  try {
    const checkData = await api("/system/update/check", { method: "POST" });
    const statusData = await api("/system/update/status");
    renderUpdateView(statusData, checkData);
    if (checkData.has_update) {
      toast(`发现新版本 v${checkData.latest_version}`);
    } else if (checkData.channel_isolated && checkData.message) {
      toast(checkData.message);
    } else {
      toast(`当前已是最新版本 v${checkData.current_version}`);
    }
  } catch (err) {
    toast(err.message || "检查更新失败", true);
  } finally {
    btn.disabled = false;
    txt.textContent = "检查更新";
  }
};

$("updInstallBtn").onclick = async () => {
  const btn = $("updInstallBtn");
  btn.disabled = true;
  try {
    await api("/system/update/install", { method: "POST" });
    const statusData = await api("/system/update/status");
    renderUpdateView(statusData, null);
    scheduleUpdatePolling();
  } catch (err) {
    btn.disabled = false;
    toast(err.message || "启动更新失败", true);
  }
};


/* ---------------- 侧栏底部：检查 GitHub 新版本更新 ---------------- */
let latestUpdateInfo = null;
function applyUpdateButtonState(info) {
  latestUpdateInfo = info || null;
  const btn = $("sideUpdateBtn");
  const badge = $("sideUpdateBadge");
  const label = $("sideUpdateLabel");
  if (!btn) return;
  const hasNew = Boolean(info && info.has_update);
  btn.classList.toggle("has-update", hasNew);
  if (badge) {
    badge.hidden = !hasNew;
    if (hasNew) badge.textContent = `v${info.latest_version}`;
  }
  if (label) label.textContent = hasNew ? "发现新版本" : "检查更新";
}

async function runUpdateCheck(manual = false) {
  const btn = $("sideUpdateBtn");
  const label = $("sideUpdateLabel");
  if (!btn) return;
  if (manual) {
    btn.disabled = true;
    if (label) label.textContent = "检查中…";
  }
  try {
    const info = manual
      ? await api("/system/update/check", { method: "POST" })
      : await api("/system/update-check");
    applyUpdateButtonState(info);
    if (!manual) return;
    if (info?.error) {
      toast(info.error, true);
      return;
    }
    const statusData = await api("/system/update/status").catch(() => null);
    if (statusData) renderUpdateView(statusData, info);
    if (info?.has_update) {
      const notesText = info.notes_summary || info.notes || "";
      const notesHtml = notesText
        ? `<div style="margin-top:8px;padding:8px 10px;border-radius:8px;background:var(--panel-2);font-size:12px;white-space:pre-wrap;max-height:160px;overflow:auto">${esc(notesText)}</div>`
        : "";
      const sz = formatUpdateBytes(info.asset_size);
      const canInApp = Boolean(info.download_url && info.asset_name);
      const modeHint = info.can_auto_install
        ? `<div class="muted" style="margin-top:6px;font-size:12px">将在应用内自动下载、校验签名并无损替换重启（本地窗口与登录态 100% 保留）。</div>`
        : (canInApp
            ? `<div class="muted" style="margin-top:6px;font-size:12px">将在应用内下载校验安装包并自动打开，覆盖安装即可（本地数据 100% 保留）。</div>`
            : "");
      const ok = await askConfirm({
        title: `发现新版本 v${info.latest_version}${sz ? `（${sz}）` : ""}`,
        text: `当前版本：<b>v${esc(info.current_version)}</b> → 最新版本：<b>v${esc(info.latest_version)}</b>${modeHint}${notesHtml}`,
        okText: info.can_auto_install ? "一键下载并自动更新" : (canInApp ? "应用内下载安装包" : "前往查看版本"),
      });
      if (ok) {
        if (canInApp) {
          go("settings");
          openSettingsSection("general");
          setTimeout(() => $("updatePanelCard")?.scrollIntoView({ behavior: "smooth", block: "center" }), 120);
          await api("/system/update/install", { method: "POST" });
          const st2 = await api("/system/update/status");
          renderUpdateView(st2, null);
          scheduleUpdatePolling();
          toast(`已开始应用内下载 v${info.latest_version}，请稍候…`);
        } else {
          const releaseUrl = safeHttpUrl(info.html_url || info.release_url);
          if (releaseUrl) window.open(releaseUrl, "_blank", "noopener,noreferrer");
        }
      }
    } else if (info?.channel_isolated && info?.message) {
      toast(info.message);
    } else {
      toast(`当前已是最新版本（v${info?.current_version || ""}）`);
    }
  } catch (err) {
    if (manual) toast(err.message || "检查更新失败", true);
  } finally {
    if (manual) {
      btn.disabled = false;
      applyUpdateButtonState(latestUpdateInfo);
    }
  }
}

$("sideUpdateBtn")?.addEventListener("click", () => runUpdateCheck(true));
setTimeout(() => runUpdateCheck(false), 2500);

