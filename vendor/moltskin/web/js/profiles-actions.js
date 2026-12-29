/* Profiles actions: row menus, start/stop/duplicate, batch actions & profile trash bin. */
/* 行内操作 */
async function handleProfileAction(e) {
  const el = e.target.closest("[data-action]");
  const menuBtn = e.target.closest("[data-menu]");
  if (menuBtn) {
    openRowMenu(menuBtn, menuBtn.dataset.menu);
    return;
  }
  if (!el) return;
  const { action, id } = el.dataset;
  if (action === "detail") return openDetail(id);
  if (action === "edit-seq") return beginInlineSeqEdit(id, el);
  if (action === "toggle-daily-task") return toggleDailyTaskCheck(id);
  if (action === "quick-module") return openModulePicker([id]);
  if (action === "quick-group") return openQuickGroupModal([id]);
  if (action === "quick-proxy") return openQuickProxyModal(id, el.dataset.seq);
  if (action === "quick-tags") return openQuickTagsModal(id);
  if (action === "edit-credentials") {
    await openProfileModal(id, { section: "profileSocial", credPlatform: el.dataset.credPlat || "" });
    setTimeout(() => ($("fAccountUser")?.value ? $("fAccountPass") : $("fAccountUser"))?.focus(), 60);
    return;
  }
  if (action === "copy-totp") return copyProfileTotp(id);
  if (action === "bound-email-menu") {
    const p = state.profiles.find((x) => x.id === id);
    const hasEmail = Boolean(p && (p.has_email_oauth || p.email_profile_id));
    if (!hasEmail) return window.openQuickEmailBindModal(id);
    const ep = p.email_profile_id ? state.profiles.find((x) => x.id === p.email_profile_id) : null;
    const epTitle = p.has_email_oauth
      ? `OAuth2 直连邮箱${p.email_otp_address ? " · " + p.email_otp_address : ""}`
      : (ep ? `${ep.name}${ep.account_username ? " · " + ep.account_username : ""}` : (p.email_profile_name || "绑定的邮箱窗口"));
    openPop(el, `
      <div class="pop-title">${esc(epTitle)}</div>
      <button data-cmd="autofill-email-otp" data-id="${esc(id)}">${icon("at")}读取最新邮件验证码并填入</button>
      ${!p.has_email_oauth && ep ? `<button data-cmd="start" data-id="${esc(ep.id)}">${icon("play")}打开该邮箱窗口</button>` : ""}
      <button data-cmd="quick-bind-email" data-id="${esc(id)}">${icon("edit")}更换 / 解绑接码邮箱</button>
    `);
    return;
  }
  if (action === "autofill-email-otp") return window.autofillProfileEmailOtp(id);
  if (action === "bound-sms-menu") {
    const p = state.profiles.find((x) => x.id === id);
    if (!p || !p.sms_phone) return window.openSmsGatewayModal(id);
    openPop(el, `
      <div class="pop-title">${esc(`绑定手机 · ${p.sms_phone}`)}</div>
      <button data-cmd="autofill-sms-otp" data-id="${esc(id)}">${icon("bolt")}读取最新短信验证码并填入</button>
      <button data-cmd="quick-bind-sms" data-id="${esc(id)}">${icon("sliders")}更换手机号 / 配置短信网关</button>
    `);
    return;
  }
  if (action === "autofill-sms-otp") return window.autofillProfileSmsOtp(id);
  if (action === "autofill") return autofillProfileLogin(id);
  if (action === "start") return startProfile(id);
  if (action === "stop") return stopProfile(id);
  if (action === "live-view") return dockWindowInRightMonitor(id, { expandDock: true });
  if (action === "create") return openProfileModal();
  if (action === "export") return exportProfiles();
  if (action === "import") return $("importFile").click();
}
$("rows").addEventListener("click", handleProfileAction);
$("cards").addEventListener("click", handleProfileAction);

async function toggleDailyTaskCheck(id) {
  const p = state.profiles.find((x) => x.id === id);
  if (!p) return;
  const nextChecked = !isDailyTaskDoneToday(p);
  const prevTs = p.task_checked_at;
  p.task_checked_at = nextChecked ? new Date().toISOString() : null;
  renderList();
  try {
    const updated = await api(`/profiles/${id}/daily-check`, {
      method: "PATCH",
      body: JSON.stringify({ checked: nextChecked }),
    });
    if (updated && "task_checked_at" in updated) {
      p.task_checked_at = updated.task_checked_at;
      renderList();
    }
  } catch (err) {
    p.task_checked_at = prevTs;
    renderList();
    toast(err.message, true);
  }
}

function beginInlineSeqEdit(id, btnEl) {
  if (!btnEl || btnEl.dataset.editing === "1") return;
  const curSeq = Number(profileSeq(id));
  const eligible = state.profiles.filter((x) => !isPersonalBrowser(x));
  const maxSeq = Math.max(1, eligible.length);
  if (!Number.isFinite(curSeq) || curSeq <= 0) return;

  btnEl.dataset.editing = "1";
  const input = document.createElement("input");
  input.type = "number";
  input.className = "seq-inline-input";
  input.min = "1";
  input.max = String(maxSeq);
  input.value = String(curSeq);
  input.setAttribute("aria-label", "输入目标序号");
  btnEl.replaceWith(input);
  input.focus();
  input.select();

  let settled = false;
  const restore = () => {
    if (settled) return;
    settled = true;
    btnEl.dataset.editing = "0";
    if (input.isConnected) input.replaceWith(btnEl);
  };
  const commit = async () => {
    if (settled) return;
    settled = true;
    btnEl.dataset.editing = "0";
    const raw = Number.parseInt(String(input.value || "").trim(), 10);
    if (!Number.isFinite(raw)) {
      if (input.isConnected) input.replaceWith(btnEl);
      return;
    }
    const target = Math.max(1, Math.min(maxSeq, raw));
    if (target === curSeq) {
      if (input.isConnected) input.replaceWith(btnEl);
      return;
    }
    // Optimistic local reorder matching backend /profiles/{id}/move
    const orderedIds = orderedProfilesList(eligible).map((x) => x.id).filter((pid) => pid !== id);
    orderedIds.splice(target - 1, 0, id);
    const orderMap = new Map(orderedIds.map((pid, idx) => [pid, idx + 1]));
    for (const item of state.profiles) {
      if (orderMap.has(item.id)) item.sort_order = orderMap.get(item.id);
    }
    invalidateProfileSeqCache();
    state.sort = "sequence";
    state.order = "asc";
    saveSortPref();
    const index = filtered().findIndex((p) => p.id === id);
    if (index >= 0) state.pageNo = Math.floor(index / state.pageSize) + 1;
    renderList();

    try {
      await api(`/profiles/${encodeURIComponent(id)}/move`, {
        method: "POST",
        body: JSON.stringify({ position: target }),
      });
      toast(`已移至第 ${target} 位`);
      await refresh({ silent: true });
    } catch (err) {
      toast(err.message || "调整序号失败", true);
      await refresh({ silent: true });
    }
  };

  input.addEventListener("pointerdown", (ev) => ev.stopPropagation());
  input.addEventListener("click", (ev) => ev.stopPropagation());
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      commit();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      restore();
    }
  });
  input.addEventListener("blur", () => commit());
}

/* 页面头部 / 空状态的动作 */
document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-action]");
  if (!el) return;
  const action = el.dataset.action;
  if (action === "create") openProfileModal();
  else if (action === "export") exportProfiles();
  else if (action === "import") $("importFile").click();
});

function openRowMenu(anchor, id) {
  const p = state.profiles.find((x) => x.id === id);
  if (!p) return;
  const running = p.status === "running";
  const hasCreds = Boolean(p.account_username || p.has_account_password || p.has_totp);
  const html = `
    <button data-cmd="${running ? "stop" : "start"}" data-id="${id}" ${state.busy.has(id) ? "disabled" : ""}>${icon(running ? "stop" : "play")}${running ? "关闭窗口" : "打开窗口"}</button>
    ${running
      ? `<button data-cmd="live-view" data-id="${id}">${icon("expand")}内嵌实时操控（点击/输入/扫码）</button>`
      : `<button data-cmd="start-live" data-id="${id}" ${state.busy.has(id) ? "disabled" : ""}>${icon("expand")}后台静默打开并内嵌操控</button>`}
    <button data-cmd="detail" data-id="${id}">${icon("finger")}查看详情</button>
    ${hasCreds ? `<button data-cmd="autofill" data-id="${id}" ${running ? "" : "disabled"}>${icon("shield")}一键仿真填入账密/2FA</button>` : ""}
    ${p.has_totp ? `<button data-cmd="copy-totp" data-id="${id}">${icon("copy")}复制 2FA 动态码</button>` : ""}
    ${(p.has_email_oauth || p.email_profile_id) ? `<button data-cmd="autofill-email-otp" data-id="${id}">${icon("at")}读取邮箱验证码并填入</button>` : ""}
    <button data-cmd="quick-bind-email" data-id="${id}">${icon("at")}${(p.has_email_oauth || p.email_profile_id) ? "更换/解绑接码邮箱" : "绑定接码邮箱"}</button>
    ${p.sms_phone ? `<button data-cmd="autofill-sms-otp" data-id="${id}">${icon("bolt")}读取短信验证码并填入</button>` : ""}
    <button data-cmd="quick-bind-sms" data-id="${id}">${icon("sliders")}${p.sms_phone ? "更换手机号 / 短信网关" : "绑定手机号 / 短信网关"}</button>
    <button data-cmd="paste-human" data-id="${id}" ${running ? "" : "disabled"}>${icon("bolt")}仿真人工输入文本</button>
    <button data-cmd="warmup" data-id="${id}">${icon("cookie")}Cookie Robot 自动养号</button>
    ${running ? `<button data-cmd="hibernate" data-id="${id}">${icon("layers")}休眠省内存（保留标签页）</button>` : ""}
    <button data-cmd="toggle-pin-resident" data-id="${id}">${icon("pin")}${p.pinned_resident ? "取消常驻锁定" : "常驻锁定（豁免自动换出）"}</button>
    <div class="sep"></div>
    <button data-cmd="edit" data-id="${id}">${icon("edit")}编辑环境</button>
    <button data-cmd="quick-module" data-id="${id}">${icon("folder")}设置所属模块</button>
    <button data-cmd="quick-proxy" data-id="${id}" ${running ? "disabled" : ""}>${icon("globe")}修改代理</button>
    <button data-cmd="duplicate" data-id="${id}">${icon("copy")}复制环境</button>
    <button data-cmd="duplicate-fresh" data-id="${id}">${icon("shuffle")}复制并换新硬件</button>
    <button data-cmd="export-one" data-id="${id}">${icon("export")}导出指纹与配置</button>
    <button data-cmd="export-mskin" data-id="${id}" ${running ? "disabled" : ""}>${icon("lock")}导出加密迁移包 (.mskin)</button>
    ${window.__teamSyncStatus?.enabled ? `<button data-cmd="sync-push" data-id="${id}" ${running ? "disabled" : ""}>${icon("export")}推送到团队云盘</button>
    <button data-cmd="sync-pull" data-id="${id}" ${running ? "disabled" : ""}>${icon("import")}从团队云盘拉取</button>` : ""}
    <button data-cmd="randomize-chromium" data-id="${id}" ${running ? "disabled" : ""}>${icon("shuffle")}重新生成自洽画像</button>
    <div class="sep"></div>
    <button data-cmd="trash" data-id="${id}">${icon("trash")}移入回收站</button>`;
  openPop(anchor, html, { align: "right" });
}
pop.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-cmd]");
  if (!btn) return;
  const { cmd, id } = btn.dataset;
  closePop();
  if (cmd === "start") return startProfile(id);
  if (cmd === "start-live") return startProfile(id, { background: true, openLive: true });
  if (cmd === "live-view") return openLiveViewport(id);
  if (cmd === "stop") return stopProfile(id);
  if (cmd === "detail") return openDetail(id);
  if (cmd === "edit") return openProfileModal(id);
  if (cmd === "quick-module") return openModulePicker([id]);
  if (cmd === "quick-group") return openQuickGroupModal([id]);
  if (cmd === "quick-tags") return openQuickTagsModal(id);
  if (cmd === "quick-proxy") return openQuickProxyModal(id);
  if (cmd === "autofill") return autofillProfileLogin(id);
  if (cmd === "copy-totp") return copyProfileTotp(id);
  if (cmd === "autofill-email-otp") return window.autofillProfileEmailOtp(id);
  if (cmd === "quick-bind-email") return window.openQuickEmailBindModal(id);
  if (cmd === "autofill-sms-otp") return window.autofillProfileSmsOtp(id);
  if (cmd === "quick-bind-sms") return window.openSmsGatewayModal(id);
  if (cmd === "paste-human") return openPasteHumanModal(id);
  if (cmd === "warmup") return openWarmupModal([id]);
  if (cmd === "hibernate" && typeof window.hibernateWindowById === "function") return window.hibernateWindowById(id);
  if (cmd === "toggle-pin-resident" && typeof window.togglePinResidentById === "function") return window.togglePinResidentById(id);
  if (cmd === "duplicate") return duplicateProfile(id);
  if (cmd === "duplicate-fresh") return duplicateProfile(id, { randomizeHardware: true });
  if (cmd === "export-one") return exportProfiles([id]);
  if (cmd === "export-mskin") return window.openBundleExportModal?.(id);
  if (cmd === "sync-push") return window.teamSyncPushProfile?.(id);
  if (cmd === "sync-pull") return window.teamSyncPullProfile?.(id);
  if (cmd === "trash") return trashProfile(id);
  if (cmd === "randomize-chromium") {
    const ok = await askConfirm({
      title: "重新生成自洽指纹画像",
      text: "将为该 Chromium 环境重新生成一套自洽的平台、UA、显卡、屏幕、CPU/内存与噪声画像，Cookie 和登录态保持不变。",
      okText: "重新生成",
    });
    if (!ok) return;
    try {
      await api(`/profiles/${id}/randomize-chromium`, { method: "POST", body: JSON.stringify({ os_family: "auto" }) });
      toast("已重新生成自洽指纹画像");
      await refresh();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (cmd === "reset") {
    const ok = await askConfirm({
      title: "重置指纹",
      text: "将重新生成一份随机指纹，Cookie 和登录状态保持不变。<br><b>已登录的站点可能要求重新验证。</b>",
      okText: "重置",
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/profiles/${id}/reset-fingerprint`, { method: "POST" });
      toast("指纹已重置");
      await refresh();
    } catch (err) { toast(err.message, true); }
  }
});

/* 批量 */
$("batchBar").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-batch]");
  if (!btn) return;
  await runBatch(btn.dataset.batch);
});

$("batchMoreBtn")?.addEventListener("click", (e) => {
  const count = state.selected.size;
  if (!count) return;
  openPop(e.currentTarget, `
    <button data-batch-menu="group">${icon("folder")}移入业务分组</button>
    <button data-batch-menu="module">${icon("layers")}设置所属模块</button>
    <button data-batch-menu="tags">${icon("tag")}批量改标签</button>
    <button data-batch-menu="startup">${icon("globe")}批量改启动网址（URL）</button>
    <button data-batch-menu="noise">${icon("shield")}批量切换指纹噪声档位</button>
    <div class="sep"></div>
    <button data-batch-menu="warmup">${icon("cookie")}Cookie Robot 自动养号</button>
    <button data-batch-menu="clear-cache">${icon("bolt")}批量清理缓存（保留登录态）</button>
    <button data-batch-menu="export">${icon("export")}导出配置</button>
  `, { align: "right" });
});

pop.addEventListener("click", async (e) => {
  const item = e.target.closest("[data-batch-menu]");
  if (!item) return;
  const act = item.dataset.batchMenu;
  closePop();
  await runBatch(act);
});

async function postProfilesBatch(action, ids, extra = {}, chunkSize = 200) {
  const list = Array.isArray(ids) ? ids : [];
  if (!list.length) return { ok: 0, affected: 0, failed: 0, failed_ids: [], results: [] };
  const size = Math.max(1, Number(chunkSize) || 200);
  const allResults = [];
  const failedIds = [];
  let ok = 0;
  let failed = 0;
  for (let i = 0; i < list.length; i += size) {
    const chunk = list.slice(i, i + size);
    const res = await api("/profiles/batch", {
      method: "POST",
      body: JSON.stringify({ ...extra, action, ids: chunk }),
    });
    ok += Number(res?.ok || 0);
    failed += Number(res?.failed || 0);
    if (Array.isArray(res?.results)) allResults.push(...res.results);
    if (Array.isArray(res?.failed_ids)) failedIds.push(...res.failed_ids);
  }
  return { ok, affected: ok, failed, failed_ids: failedIds, results: allResults };
}
window.postProfilesBatch = postProfilesBatch;

async function runBatch(action) {
  const ids = [...state.selected];
  if (!ids.length) return;
  if (action === "clear") { state.selected.clear(); renderList(); return; }
  if (action === "export") return exportProfiles(ids);
  if (action === "warmup") return openWarmupModal(ids);
  if (action === "batch-proxy") return openBatchProxyModal(ids);
  if (action === "group" || action === "move") return openQuickGroupModal(ids, { fromBatch: true });
  if (action === "module") return openModulePicker(ids);
  if (action === "tags" || action === "tag") return openBatchTagsModal(ids);
  if (action === "startup") return openBatchStartupModal(ids);
  if (action === "noise") return openBatchNoiseModal(ids);
  if (action === "clear-cache") return runBatchClearCache(ids);

  if (action === "launch" || action === "stop") {
    await runBatchJob(action, ids);
    return;
  }
  if (action === "daily-check" || action === "daily-uncheck") {
    const checked = action === "daily-check";
    try {
      const res = await api("/profiles/daily-check/batch", {
        method: "POST",
        body: JSON.stringify({ ids, checked }),
      });
      const idSet = new Set(ids);
      const nextTs = checked ? (res?.task_checked_at || new Date().toISOString()) : null;
      for (const p of state.profiles) {
        if (idSet.has(p.id)) p.task_checked_at = nextTs;
      }
      state.selected.clear();
      renderList();
      toast(checked ? `已标记 ${res?.updated || ids.length} 个环境今日完成` : `已取消 ${res?.updated || ids.length} 个环境的今日完成标记`);
    } catch (err) {
      toast(err.message, true);
    }
    return;
  }

  if (action === "trash") {
    const ok = await askConfirm({
      title: "移入回收站",
      text: `将选中的 <b>${ids.length}</b> 个环境移入回收站？你可以恢复环境及其浏览数据。`,
      okText: "移入回收站",
    });
    if (!ok) return;
  }

  const body = { action, ids };

  try {
    const { action: _act, ids: _ids, ...extra } = body;
    const data = await postProfilesBatch(action, ids, extra);
    if (action === "trash") {
      const failure = data.results.find((r) => !r.ok);
      for (const result of data.results) if (result.ok) state.selected.delete(result.id);
      let msg = `已移入回收站 ${data.ok} 个`;
      if (failure) msg += `，失败 ${data.failed} 个。${failure.error?.message || "请重试"}`;
      toast(msg, Boolean(failure));
    } else {
      const failure = (data.results || []).find((r) => !r.ok);
      for (const result of (data.results || [])) if (result.ok) state.selected.delete(result.id);
      if (!data.ok) {
        const reason = failure?.error?.message ? `：${failure.error.message}` : "";
        toast(`操作未生效（0 个窗口受影响）${reason}`, true);
      } else if (data.failed > 0) {
        const reason = failure?.error?.message ? `（${failure.error.message}）` : "";
        toast(`完成 ${data.ok} 个，失败 ${data.failed} 个${reason}`, true);
      } else {
        toast(`完成 ${data.ok} 个`);
        state.selected.clear();
      }
    }
    await refresh();
  } catch (err) { toast(err.message, true); }
}

/* ---------------- 批量运维三件套：批量换代理 / 标签 / 启动网址 / 清缓存 ---------------- */
let batchProxyState = { ids: [], mode: "one_to_one", selectedPoolIds: [] };

function _countBatchPastedProxyLines(raw) {
  const lines = String(raw || "").split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
  let count = 0;
  for (const ln of lines) {
    if (!ln.includes(":") && !ln.includes(" ") && ln.length <= 24) continue;
    count++;
  }
  return count;
}

function _eligibleBatchProxyCounts(ids) {
  const idSet = new Set(ids);
  let running = 0;
  for (const p of (state.profiles || [])) {
    if (idSet.has(p.id) && (p.status === "running" || p.status === "starting")) running++;
  }
  return { total: ids.length, running, eligible: Math.max(0, ids.length - running) };
}

function renderBatchProxyPoolList() {
  const box = $("bpPoolList");
  if (!box) return;
  const proxies = state.proxies || [];
  if (!proxies.length) {
    box.innerHTML = '<div class="muted" style="padding:10px;text-align:center">代理库暂无已保存代理，请切换到「粘贴多行新代理」直接粘贴。</div>';
    return;
  }
  const picked = new Set(batchProxyState.selectedPoolIds);
  box.innerHTML = proxies.map((px) => {
    const idx = batchProxyState.selectedPoolIds.indexOf(px.id);
    const orderBadge = idx >= 0 ? `<span class="tag" style="background:var(--accent-soft);color:var(--accent-strong);font-weight:600">#${idx + 1}</span>` : "";
    const geo = px.exit_ip ? `${px.exit_ip}${px.country ? " · " + countryNameZh(px.country) : ""}` : `${px.host}:${px.port}`;
    return `<label style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 6px;border-radius:6px;cursor:pointer;font-size:12.5px">
      <span style="display:inline-flex;align-items:center;gap:7px;min-width:0">
        <input type="checkbox" data-bp-pool-id="${esc(px.id)}" ${picked.has(px.id) ? "checked" : ""}>
        ${orderBadge}
        <strong class="ellipsis">${esc(px.name || `${px.host}:${px.port}`)}</strong>
      </span>
      <span class="muted mono" style="font-size:11.5px;white-space:nowrap">${esc((px.protocol || "http").toUpperCase())} · ${esc(geo)}</span>
    </label>`;
  }).join("");
}

function syncBatchProxyModalUi() {
  const mode = batchProxyState.mode;
  for (const btn of ($("bpModeBar")?.querySelectorAll("[data-bp-mode]") || [])) {
    const active = btn.dataset.bpMode === mode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
  if ($("bpOneToOnePane")) $("bpOneToOnePane").hidden = mode !== "one_to_one";
  if ($("bpSharedPane")) $("bpSharedPane").hidden = mode !== "shared";
  if ($("bpDirectPane")) $("bpDirectPane").hidden = mode !== "direct";

  const isPaste = $("bpSourcePaste")?.checked !== false;
  if ($("bpPasteBox")) $("bpPasteBox").hidden = !isPaste;
  if ($("bpProtoWrap")) $("bpProtoWrap").hidden = !isPaste;
  if ($("bpPoolBox")) $("bpPoolBox").hidden = isPaste;

  const { total, running, eligible } = _eligibleBatchProxyCounts(batchProxyState.ids);
  if ($("bpTargetSummary")) {
    $("bpTargetSummary").textContent = running > 0
      ? `已选 ${total} 个环境（其中 ${running} 个正在运行将自动跳过，实际待更新 ${eligible} 个）`
      : `已选 ${total} 个环境（全部处于关闭状态，可安全更新代理）`;
  }

  const hint = $("bpMatchHint");
  if (hint && mode === "one_to_one") {
    const supplied = isPaste ? _countBatchPastedProxyLines($("bpPasteLines")?.value || "") : batchProxyState.selectedPoolIds.length;
    hint.hidden = false;
    if (eligible === 0) {
      hint.className = "proxy-check-pill err";
      hint.textContent = "所选环境均在运行中，请先关闭窗口后再更换代理。";
    } else if (supplied === 0) {
      hint.className = "proxy-check-pill";
      hint.textContent = isPaste
        ? `待配对 ${eligible} 个窗口：请在上方粘贴代理（每行 1 条，严格一对一分配，绝不重复混用 IP）。`
        : `待配对 ${eligible} 个窗口：请从上方勾选要分配的代理。`;
    } else if (supplied < eligible) {
      hint.className = "proxy-check-pill";
      hint.textContent = `⚠ 防关联保护：当前待更新 ${eligible} 个窗口，提供了 ${supplied} 条代理 —— 将只为前 ${supplied} 个窗口一对一更换，后 ${eligible - supplied} 个保持原样（绝不重复共用同一 IP）。`;
    } else if (supplied === eligible) {
      hint.className = "proxy-check-pill ok";
      hint.textContent = `✓ 数量刚好匹配：${supplied} 条代理将与 ${eligible} 个窗口按顺序一对一独立绑定。`;
    } else {
      hint.className = "proxy-check-pill ok";
      hint.textContent = `✓ 已提供 ${supplied} 条代理：前 ${eligible} 条将与所选窗口一对一绑定${isPaste ? `（其余 ${supplied - eligible} 条也会同步存入代理库备用）` : ""}。`;
    }
  }
}

function openBatchProxyModal(ids) {
  batchProxyState = { ids: [...ids], mode: "one_to_one", selectedPoolIds: [] };
  if ($("bpSourcePaste")) $("bpSourcePaste").checked = true;
  if ($("bpPasteLines")) $("bpPasteLines").value = "";
  if ($("bpSharedPaste")) $("bpSharedPaste").value = "";
  if ($("bpSharedSelect")) {
    const opts = (state.proxies || []).map((px) => {
      const geo = px.exit_ip ? ` · ${px.exit_ip}` : ` · ${px.host}:${px.port}`;
      return `<option value="${esc(px.id)}">${esc(px.name || px.host)}${esc(geo)}</option>`;
    });
    $("bpSharedSelect").innerHTML = opts.length
      ? opts.join("")
      : '<option value="">代理库暂无记录（请在下方直接粘贴）</option>';
  }
  renderBatchProxyPoolList();
  syncBatchProxyModalUi();
  openModal("batchProxyMask", $("bpPasteLines"));
}

$("bpModeBar")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-bp-mode]");
  if (!btn) return;
  batchProxyState.mode = btn.dataset.bpMode;
  syncBatchProxyModalUi();
});
$("bpSourcePaste")?.addEventListener("change", syncBatchProxyModalUi);
$("bpSourcePool")?.addEventListener("change", () => {
  renderBatchProxyPoolList();
  syncBatchProxyModalUi();
});
$("bpPasteLines")?.addEventListener("input", syncBatchProxyModalUi);
$("bpPoolList")?.addEventListener("change", (e) => {
  const cb = e.target.closest("[data-bp-pool-id]");
  if (!cb) return;
  const pid = cb.dataset.bpPoolId;
  if (cb.checked) {
    if (!batchProxyState.selectedPoolIds.includes(pid)) batchProxyState.selectedPoolIds.push(pid);
  } else {
    batchProxyState.selectedPoolIds = batchProxyState.selectedPoolIds.filter((x) => x !== pid);
  }
  renderBatchProxyPoolList();
  syncBatchProxyModalUi();
});
$("bpPoolPickAvail")?.addEventListener("click", () => {
  const avail = (state.proxies || []).filter((p) => p.status !== "failed").map((p) => p.id);
  batchProxyState.selectedPoolIds = avail.length ? avail : (state.proxies || []).map((p) => p.id);
  renderBatchProxyPoolList();
  syncBatchProxyModalUi();
});
$("bpPoolClear")?.addEventListener("click", () => {
  batchProxyState.selectedPoolIds = [];
  renderBatchProxyPoolList();
  syncBatchProxyModalUi();
});
$("bpConfirmBtn")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  const { ids, mode, selectedPoolIds } = batchProxyState;
  const payload = {
    profile_ids: ids,
    mode,
    default_protocol: $("bpDefaultProto")?.value || "http",
  };
  if (mode === "one_to_one") {
    const isPaste = $("bpSourcePaste")?.checked !== false;
    if (isPaste) {
      const text = ($("bpPasteLines")?.value || "").trim();
      if (!text) return toast("请先粘贴至少一条代理", true);
      payload.proxy_text = text;
    } else {
      if (!selectedPoolIds.length) return toast("请从代理库勾选至少一条代理", true);
      payload.proxy_ids = selectedPoolIds;
    }
  } else if (mode === "shared") {
    const pasted = ($("bpSharedPaste")?.value || "").trim();
    const picked = $("bpSharedSelect")?.value || "";
    if (pasted) payload.proxy_text = pasted;
    else if (picked) payload.proxy_id = picked;
    else return toast("请选择或粘贴要共用的代理", true);
  }
  btn.disabled = true;
  try {
    const res = await api("/profiles/batch-proxy", { method: "POST", body: JSON.stringify(payload) });
    closeModal("batchProxyMask");
    await refreshProxies();
    await refresh({ silent: true });
    const parts = [
      mode === "direct" ? `已解绑 ${res.updated} 个环境代理` : `已更新 ${res.updated} 个环境代理`,
    ];
    if (res.skipped_running) parts.push(`跳过 ${res.skipped_running} 个运行中窗口`);
    if (res.skipped_unassigned) parts.push(`后 ${res.skipped_unassigned} 个因代理数量不足保持不变`);
    if (res.updated > 0 && !res.skipped_running && !res.skipped_unassigned) state.selected.clear();
    renderList();
    toast(parts.join("，"), res.updated === 0);
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

let batchTagsState = { ids: [], mode: "append" };

function syncBatchTagsModalUi() {
  for (const btn of ($("btModeBar")?.querySelectorAll("[data-bt-mode]") || [])) {
    const active = btn.dataset.btMode === batchTagsState.mode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
  if ($("btInputWrap")) $("btInputWrap").hidden = batchTagsState.mode === "clear";
}

function openBatchTagsModal(ids) {
  batchTagsState = { ids: [...ids], mode: "append" };
  if ($("btTargetSummary")) $("btTargetSummary").textContent = `对已选的 ${ids.length} 个浏览器环境批量更新标签`;
  if ($("btTagsInput")) $("btTagsInput").value = "";
  const allTags = [...new Set((state.profiles || []).flatMap((p) => p.tags || []).filter(Boolean))].slice(0, 20);
  if ($("btExistingPool")) {
    $("btExistingPool").innerHTML = allTags.length
      ? allTags.map((t) => `<button type="button" class="btn small ghost" data-bt-chip="${esc(t)}" style="height:24px;padding:0 8px;font-size:11.5px">+ ${esc(t)}</button>`).join("")
      : "";
  }
  syncBatchTagsModalUi();
  openModal("batchTagsMask", $("btTagsInput"));
}

$("btModeBar")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-bt-mode]");
  if (!btn) return;
  batchTagsState.mode = btn.dataset.btMode;
  syncBatchTagsModalUi();
});
$("btExistingPool")?.addEventListener("click", (e) => {
  const chip = e.target.closest("[data-bt-chip]");
  if (!chip || !$("btTagsInput")) return;
  const tag = chip.dataset.btChip;
  const cur = $("btTagsInput").value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  if (!cur.includes(tag)) cur.push(tag);
  $("btTagsInput").value = cur.join(", ");
});
$("btConfirmBtn")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  const { ids, mode } = batchTagsState;
  const tags = mode === "clear"
    ? []
    : ($("btTagsInput")?.value || "").split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  if (mode !== "clear" && !tags.length) return toast("请输入至少一个标签（如果要清空请切换到「清空全部标签」）", true);
  btn.disabled = true;
  try {
    const res = await postProfilesBatch("tag", ids, { tags, tag_mode: mode });
    closeModal("batchTagsMask");
    state.selected.clear();
    await refresh({ silent: true });
    renderList();
    toast(mode === "clear" ? `已清空 ${res.ok} 个环境的标签` : `已更新 ${res.ok} 个环境的标签`);
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

let batchStartupIds = [];

function syncBatchStartupUi() {
  const isCustom = ($("bsPageMode")?.value || "custom") === "custom";
  if ($("bsUrlsWrap")) $("bsUrlsWrap").hidden = !isCustom;
}

function openBatchStartupModal(ids) {
  batchStartupIds = [...ids];
  if ($("bsTargetSummary")) $("bsTargetSummary").textContent = `统一设置已选 ${ids.length} 个环境下次打开时的启动页面`;
  if ($("bsPageMode")) $("bsPageMode").value = "custom";
  if ($("bsUrlsInput")) $("bsUrlsInput").value = "";
  syncBatchStartupUi();
  openModal("batchStartupMask", $("bsUrlsInput"));
}

$("bsPageMode")?.addEventListener("change", syncBatchStartupUi);
$("bsConfirmBtn")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  const startup_page = $("bsPageMode")?.value || "custom";
  const startup_urls = startup_page === "custom"
    ? ($("bsUrlsInput")?.value || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];
  if (startup_page === "custom" && !startup_urls.length) {
    $("bsUrlsInput")?.focus();
    return toast("请填写至少一个以 http:// 或 https:// 开头的启动网址", true);
  }
  btn.disabled = true;
  try {
    const res = await postProfilesBatch("startup", batchStartupIds, { startup_page, startup_urls });
    closeModal("batchStartupMask");
    state.selected.clear();
    await refresh({ silent: true });
    renderList();
    toast(`已更新 ${res.ok} 个环境的启动页面`);
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

let batchNoiseState = { ids: [], scope: "selected", tier: "stealth" };

function syncBatchNoiseModalUi() {
  const selLen = batchNoiseState.ids.length;
  const totalLen = Math.max(selLen, Number(state.total || 0), (state.profiles || []).length);
  for (const btn of ($("bnScopeBar")?.querySelectorAll("[data-bn-scope]") || [])) {
    const active = btn.dataset.bnScope === batchNoiseState.scope;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
  for (const btn of ($("bnTierBar")?.querySelectorAll("[data-bn-tier]") || [])) {
    const active = btn.dataset.bnTier === batchNoiseState.tier;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
  if ($("bnTargetSummary")) {
    const targetCount = batchNoiseState.scope === "all" ? totalLen : selLen;
    const tierLabel = batchNoiseState.tier === "stealth" ? "高敏风控（无噪声）" : "多号强隔离（开噪声）";
    $("bnTargetSummary").textContent =
      `将${batchNoiseState.scope === "all" ? `全部存量环境（约 ${targetCount} 个）` : `已勾选的 ${selLen} 个环境`}统一设为「${tierLabel}」，Cookie 与登录态完全保留。`;
  }
}

function openBatchNoiseModal(ids) {
  batchNoiseState = { ids: [...ids], scope: "selected", tier: "stealth" };
  if ($("bnSyncDefault")) $("bnSyncDefault").checked = true;
  syncBatchNoiseModalUi();
  openModal("batchNoiseMask", $("bnConfirmBtn"));
}

$("bnScopeBar")?.querySelectorAll("[data-bn-scope]").forEach((btn) => {
  btn.addEventListener("click", () => {
    batchNoiseState.scope = btn.dataset.bnScope === "all" ? "all" : "selected";
    syncBatchNoiseModalUi();
  });
});

$("bnTierBar")?.querySelectorAll("[data-bn-tier]").forEach((btn) => {
  btn.addEventListener("click", () => {
    batchNoiseState.tier = btn.dataset.bnTier === "isolation" ? "isolation" : "stealth";
    syncBatchNoiseModalUi();
  });
});

$("bnConfirmBtn")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  const applyAll = batchNoiseState.scope === "all";
  const noiseMode = batchNoiseState.tier;
  const enableNoise = noiseMode === "isolation";
  btn.disabled = true;
  try {
    const res = applyAll
      ? await api("/profiles/batch", {
          method: "POST",
          body: JSON.stringify({ action: "noise", ids: ["*"], apply_all: true, noise_mode: noiseMode }),
        })
      : await postProfilesBatch("noise", batchNoiseState.ids, { noise_mode: noiseMode });
    if ($("bnSyncDefault")?.checked) {
      const curDefs = (settingsCache && settingsCache.profile_defaults) || {};
      const updatedSettings = await api("/settings", {
        method: "PUT",
        body: JSON.stringify({
          profile_defaults: {
            ...curDefs,
            chromium_canvas_noise: enableNoise,
            chromium_audio_noise: enableNoise,
          },
        }),
      });
      settingsCache = updatedSettings;
      if (typeof hydrateProfileDefaultsForm === "function") {
        hydrateProfileDefaultsForm(updatedSettings.profile_defaults || {}, state.engine);
      }
    }
    closeModal("batchNoiseMask");
    state.selected.clear();
    await refresh({ silent: true });
    renderList();
    const tierName = enableNoise ? "多号强隔离（开噪声）" : "高敏风控（无噪声）";
    const runSuffix = Number(res?.running_affected || 0) > 0
      ? `（其中 ${res.running_affected} 个运行中窗口将在下次重启后生效）`
      : "";
    toast(`已将 ${res?.ok || 0} 个环境切换为「${tierName}」${runSuffix}`);
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

async function runBatchClearCache(ids) {
  const { running } = _eligibleBatchProxyCounts(ids);
  const runNote = running > 0 ? `<br><span class="muted">（当前有 ${running} 个环境正在运行，将自动跳过）</span>` : "";
  const ok = await askConfirm({
    title: "批量清理网页缓存（保留登录态）",
    text: `确定清理所选 <b>${ids.length}</b> 个环境的网页图片/视频与渲染临时缓存？<br><b>Cookie（网站登录状态）、LocalStorage、保存的密码、书签与已安装扩展将 100% 保留。</b>${runNote}`,
    okText: "立即清理",
  });
  if (!ok) return;
  try {
    const res = await api("/profiles/clear-cache", {
      method: "POST",
      body: JSON.stringify({ profile_ids: ids }),
    });
    const mb = Number(res?.freed_mb || 0);
    const sizeText = mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`;
    let msg = `已清理 ${res?.cleaned_profiles || 0} 个环境缓存，释放 ${sizeText}`;
    if (res?.skipped_running) msg += `（跳过 ${res.skipped_running} 个运行中窗口）`;
    if ((res?.cleaned_profiles || 0) > 0 && !res?.skipped_running) {
      state.selected.clear();
      renderList();
    }
    toast(msg, (res?.cleaned_profiles || 0) === 0 && Boolean(res?.skipped_running));
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---------------- 环境操作 ---------------- */
async function startProfile(id, opts = {}) {
  const profile = state.profiles.find((p) => p.id === id);
  if (!profile || state.busy.has(id)) return;
  state.busy.add(id);
  const dialog = $("launchMask");
  const visible = () => dialog.open && dialog.dataset.profileId === id;
  dialog.dataset.profileId = id;
  $("launchTitle").textContent = opts.background ? "正在后台启动浏览器" : "正在启动浏览器";
  $("launchName").textContent = profile.name;
  $("launchMeter").hidden = false;
  $("launchStatus").classList.remove("field-error");
  $("launchStatus").textContent = `正在等待 ${engineName(profile)} 确认启动…`;
  $("launchDismiss").textContent = "后台继续";
  openModal("launchMask");
  renderList();
  try {
    const result = await api(`/profiles/${id}/launch`, {
      method: "POST",
      body: JSON.stringify({ background: Boolean(opts.background) }),
    });
    if (visible()) closeModal("launchMask");
    if (Array.isArray(result?.cookie_warnings) && result.cookie_warnings.length) {
      toast(`「${profile.name}」${result.cookie_warnings.join("；")}`, true);
    } else if (!opts.openLive) {
      toast(result?.state === "running" ? `「${profile.name}」已启动` : `「${profile.name}」已提交启动请求`);
    }
  } catch (err) {
    if (visible()) {
      $("launchTitle").textContent = "启动失败";
      $("launchMeter").hidden = true;
      $("launchStatus").classList.add("field-error");
      $("launchStatus").textContent = err.message;
      $("launchDismiss").textContent = "返回列表";
    } else {
      toast(`「${profile.name}」启动失败：${err.message}`, true);
    }
    return;
  } finally {
    state.busy.delete(id);
    await refresh();
  }
  if (opts.openLive) openLiveViewport(id);
  else dockWindowInRightMonitor(id, { expandDock: true, silent: true });
}
async function stopProfile(id) {
  state.busy.add(id); renderList();
  try {
    await api(`/profiles/${id}/stop`, { method: "POST" });
    toast("正在关闭…");
  } catch (err) {
    toast(err.message, true);
  } finally {
    state.busy.delete(id);
    await refresh();
  }
}
async function duplicateProfile(id, { randomizeHardware = false } = {}) {
  try {
    const opts = randomizeHardware
      ? { method: "POST", body: JSON.stringify({ randomize_hardware: true }) }
      : { method: "POST" };
    const data = await api(`/profiles/${id}/duplicate`, opts);
    toast(randomizeHardware ? `已复制并生成新硬件：${data.name}` : `已复制：${data.name}`);
    await refresh();
    revealCreatedProfile(data.id);
  } catch (err) { toast(err.message, true); }
}
async function trashProfile(id) {
  const p = state.profiles.find((x) => x.id === id);
  const ok = await askConfirm({
    title: "移入回收站",
    text: `将「<b>${esc(p?.name || "")}</b>」移入回收站？你可以恢复环境及其浏览数据。`,
    okText: "移入回收站",
  });
  if (!ok) return;
  try {
    await api(`/profiles/${encodeURIComponent(id)}/trash`, { method: "POST" });
    toast("已移入回收站");
    state.selected.delete(id);
    await refresh();
  } catch (err) { toast(err.message, true); }
}

/* ---------------- 环境回收站 ---------------- */
const trashDialog = $("trashDialog");
const trashConfirm = $("trashConfirm");
let trashProfiles = [];
let pendingCleanups = [];
let trashLoadId = 0;
let trashLoading = false;
let trashLoadError = "";
let trashNotice = "";
let trashPending = null;
const trashErrors = new Map();
const trashSelected = new Set();

function _filterTrash(rawQuery) {
  const q = String(rawQuery || "").trim().toLocaleLowerCase();
  if (!q) return trashProfiles;
  return trashProfiles.filter((p) => {
    const hay = [p.name, p.remark, p.account_username, p.social_platform, p.id].filter(Boolean).join(" ").toLocaleLowerCase();
    return hay.includes(q);
  });
}

async function _confirmTrashAction(title, text, { okText = "永久删除", danger = true } = {}) {
  if ($("trashConfirmTitle")) $("trashConfirmTitle").textContent = title;
  $("trashConfirmText").textContent = text;
  const okBtn = $("trashConfirmOk") || trashConfirm?.querySelector('button[value="purge"]');
  if (okBtn) {
    okBtn.textContent = okText;
    okBtn.className = "btn " + (danger ? "danger" : "primary");
  }
  trashConfirm.returnValue = "cancel";
  trashConfirm.showModal();
  await new Promise((resolve) => trashConfirm.addEventListener("close", resolve, { once: true }));
  return trashConfirm.returnValue === "purge";
}

function renderTrash() {
  const validIds = new Set(trashProfiles.map((p) => p.id));
  for (const id of [...trashSelected]) if (!validIds.has(id)) trashSelected.delete(id);

  // 1) 弹窗视图（保留兼容）
  const modalQuery = $("trashSearch") ? $("trashSearch").value.trim().toLocaleLowerCase() : "";
  const modalRows = _filterTrash(modalQuery);
  const notice = $("trashNotice");
  if (notice) {
    let message = trashNotice;
    if (trashLoading) message = "正在读取回收站…";
    else if (trashLoadError) message = trashLoadError;
    else if (!modalRows.length) message = [message, modalQuery ? "没有匹配的环境。" : "回收站为空。"].filter(Boolean).join(" ");
    notice.textContent = message;
    notice.classList.toggle("trash-error", Boolean(trashLoadError));
  }
  if ($("trashRefresh")) $("trashRefresh").disabled = trashLoading || Boolean(trashPending);
  if ($("trashEmptyAll")) $("trashEmptyAll").disabled = trashLoading || Boolean(trashPending) || !trashProfiles.length;
  if ($("trashItems")) {
    $("trashItems").innerHTML = trashLoadError ? "" : modalRows.map((p) => {
      const pending = trashPending?.id === p.id ? trashPending.action : null;
      const disabled = trashPending || trashLoading ? "disabled" : "";
      const error = trashErrors.get(p.id);
      return `<li class="trash-item" data-id="${esc(p.id)}">
        <div class="trash-meta"><strong>${esc(p.name)}</strong>
          <div class="hint">${esc(engineName(p))} · 移入于 ${esc(fmtTime(p.trashed_at))}</div>
          ${p.purge_started ? '<div class="hint">删除中断，请重试永久删除。</div>' : ""}
          ${error ? `<div class="trash-error" role="alert">${esc(error)}</div>` : ""}
        </div>
        <button class="btn small" data-trash-action="restore" ${disabled || (p.purge_started ? "disabled" : "")}>${pending === "restore" ? "恢复中…" : "恢复"}</button>
        <button class="btn small danger" data-trash-action="purge" ${disabled}>${pending === "purge" ? "删除中…" : "永久删除"}</button>
      </li>`;
    }).join("");
  }

  // 2) 侧边栏独立回收站页面 (#page-trash)
  const pageQuery = $("trashPageSearch") ? $("trashPageSearch").value.trim() : "";
  const pageRows = _filterTrash(pageQuery);
  const total = trashProfiles.length;
  const busy = trashLoading || Boolean(trashPending);

  if ($("trashPageRefreshBtn")) $("trashPageRefreshBtn").disabled = busy;
  if ($("trashPageEmptyBtn")) {
    $("trashPageEmptyBtn").disabled = busy || !total;
    const isEmptying = trashPending?.action === "empty";
    $("trashPageEmptyBtn").innerHTML = `<svg class="i" aria-hidden="true"><use href="#i-trash"/></svg>${isEmptying ? "正在清空…" : "一键清空回收站"}`;
  }
  if ($("trashPageCount")) {
    $("trashPageCount").textContent = pageQuery
      ? `匹配 ${pageRows.length} / 共 ${total} 个已删除窗口`
      : (total ? `共 ${total} 个已删除窗口` : "");
  }
  const pageNotice = $("trashPageNotice");
  if (pageNotice) {
    let pMsg = trashNotice;
    if (trashLoading) pMsg = "正在读取回收站…";
    else if (trashLoadError) pMsg = trashLoadError;
    else if (pageQuery && !pageRows.length && total > 0) pMsg = "没有匹配的已删除窗口。";
    pageNotice.textContent = pMsg;
    pageNotice.classList.toggle("trash-error", Boolean(trashLoadError));
  }

  const cleanupBox = $("trashPendingCleanup");
  if (cleanupBox) {
    cleanupBox.hidden = !pendingCleanups.length;
    cleanupBox.innerHTML = pendingCleanups.length ? `
      <strong>待清理的本地目录 · ${pendingCleanups.length}</strong>
      <p class="hint">窗口记录已经删除。重试只会清理原目录中的剩余文件。</p>
      ${pendingCleanups.map((item) => `
        <div class="field-row" style="justify-content:space-between;gap:12px;margin-top:8px">
          <span>${esc(item.name)} <span class="muted mono">${esc(item.profile_id)}</span></span>
          <button class="btn small" type="button" data-trash-cleanup="${esc(item.id)}" ${busy ? "disabled" : ""}>重试清理</button>
        </div>`).join("")}` : "";
  }
  const batchBar = $("trashBatchBar");
  if (batchBar) {
    const selCount = trashSelected.size;
    batchBar.hidden = selCount === 0;
    if ($("trashSelectedCount")) $("trashSelectedCount").textContent = `已选 ${selCount} 个`;
    const restorableCount = [...trashSelected].filter((id) => {
      const item = trashProfiles.find((x) => x.id === id);
      return item && !item.purge_started;
    }).length;
    if ($("trashBatchRestoreBtn")) $("trashBatchRestoreBtn").disabled = busy || restorableCount === 0;
    if ($("trashBatchPurgeBtn")) $("trashBatchPurgeBtn").disabled = busy || selCount === 0;
  }

  const selectAll = $("trashSelectAll");
  if (selectAll) {
    const visibleSelected = pageRows.filter((p) => trashSelected.has(p.id)).length;
    selectAll.disabled = busy || !pageRows.length;
    selectAll.checked = pageRows.length > 0 && visibleSelected === pageRows.length;
    selectAll.indeterminate = visibleSelected > 0 && visibleSelected < pageRows.length;
  }

  const tableWrap = $("trashPageTableWrap");
  const emptyWrap = $("trashPageEmpty");
  const tbody = $("trashPageRows");
  const showEmpty = !trashLoading && !trashLoadError && total === 0 && !pendingCleanups.length;
  if (tableWrap) tableWrap.style.display = showEmpty || (!total && pendingCleanups.length) ? "none" : "";
  if (emptyWrap) emptyWrap.style.display = showEmpty ? "" : "none";
  if (tbody) {
    if (trashLoadError || showEmpty) {
      tbody.replaceChildren();
    } else if (!pageRows.length) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;padding:28px 16px" class="muted">没有匹配的已删除窗口</td></tr>`;
    } else {
      tbody.innerHTML = pageRows.map((p) => {
        const checked = trashSelected.has(p.id);
        const pending = trashPending?.id === p.id ? trashPending.action : null;
        const disabled = busy ? "disabled" : "";
        const error = trashErrors.get(p.id);
        const subParts = [];
        if (p.social_platform) subParts.push(p.social_platform);
        if (p.account_username) subParts.push(`@${p.account_username.replace(/^@/, "")}`);
        if (p.remark) subParts.push(p.remark);
        const dotStyle = p.badge_color
          ? `display:inline-block;width:8px;height:8px;border-radius:50%;background:${esc(p.badge_color)};margin-right:7px;flex-shrink:0`
          : "";
        return `<tr data-id="${esc(p.id)}">
          <td style="text-align:center"><input type="checkbox" data-trash-check="${esc(p.id)}" ${checked ? "checked" : ""} ${disabled} aria-label="选择 ${esc(p.name)}"></td>
          <td>
            <div style="display:flex;align-items:center;min-width:0">
              ${dotStyle ? `<span style="${dotStyle}" aria-hidden="true"></span>` : ""}
              <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.name)}</strong>
            </div>
            ${subParts.length ? `<div class="muted" style="font-size:12px;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(subParts.join(" · "))}</div>` : ""}
            ${p.purge_started ? '<div class="muted" style="font-size:12px;margin-top:2px;color:var(--danger,#ef4444)">删除中断，请重试永久删除。</div>' : ""}
            ${error ? `<div class="trash-error" role="alert" style="font-size:12px;margin-top:2px">${esc(error)}</div>` : ""}
          </td>
          <td><span class="muted" style="font-size:12.5px">${esc(engineName(p))}</span></td>
          <td><span class="muted" style="font-size:12.5px">${esc(fmtTime(p.trashed_at))}</span></td>
          <td style="text-align:right;white-space:nowrap">
            <div style="display:inline-flex;gap:6px;align-items:center">
              <button class="btn small" type="button" data-trash-action="restore" ${disabled || (p.purge_started ? "disabled" : "")}>${pending === "restore" ? "恢复中…" : "恢复"}</button>
              <button class="btn small danger" type="button" data-trash-action="purge" ${disabled}>${pending === "purge" ? "删除中…" : "永久删除"}</button>
            </div>
          </td>
        </tr>`;
      }).join("");
    }
  }
}

async function loadTrash() {
  const loadId = ++trashLoadId;
  trashLoading = true;
  trashLoadError = "";
  renderTrash();
  try {
    const [rows, cleanup] = await Promise.all([api("/trash/profiles"), api("/trash/profile-cleanups")]);
    if (loadId === trashLoadId) {
      pendingCleanups = Array.isArray(cleanup) ? cleanup : [];
      trashProfiles = Array.isArray(rows) ? rows : [];
      setTrashBadge(trashProfiles.length + pendingCleanups.length);
    }
  } catch (err) {
    if (loadId === trashLoadId) trashLoadError = `读取失败。${err.message}`;
  } finally {
    if (loadId === trashLoadId) {
      trashLoading = false;
      renderTrash();
    }
  }
}
window.loadTrash = loadTrash;

$("trashPendingCleanup")?.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-trash-cleanup]");
  if (!button || trashLoading || trashPending) return;
  const item = pendingCleanups.find((entry) => entry.id === button.dataset.trashCleanup);
  if (!item) return;
  if (!await askConfirm({
    title: "重试清理目录",
    text: `确认永久删除「${esc(item.name)}」原目录中的剩余文件？`,
    okText: "清理", danger: true,
  })) return;
  trashPending = { id: item.profile_id, action: "cleanup" };
  renderTrash();
  try {
    await api(`/profiles/${encodeURIComponent(item.profile_id)}/cleanup/${encodeURIComponent(item.id)}`, { method: "POST" });
    toast("原目录已清理");
  } catch (err) {
    toast(err.message, true);
  } finally {
    trashPending = null;
    await loadTrash();
  }
});

async function handleSingleTrashAction(profileId, action) {
  if (trashPending || trashLoading) return;
  const profile = trashProfiles.find((p) => p.id === profileId);
  if (!profile) return;
  if (action === "purge") {
    const confirmed = await _confirmTrashAction(
      "永久删除环境",
      `永久删除「${profile.name}」及其本地浏览数据？此操作无法撤销。`,
    );
    if (!confirmed) return;
  }
  trashPending = { id: profile.id, action };
  trashErrors.delete(profile.id);
  trashNotice = "";
  renderTrash();
  const path = "/trash/profiles/" + encodeURIComponent(profile.id);
  try {
    if (action === "restore") {
      let restored;
      try {
        restored = await api(path + "/restore", { method: "POST" });
      } catch (err) {
        if (err.code === "TRASH_DIRECTORY_MISSING") {
          const ok = await _confirmTrashAction(
            "原目录缺失，确认恢复为空环境？",
            `「${profile.name}」的本地数据目录不存在（如来自仅配置备份或目录已被移除）。继续恢复将新建空白目录，不会包含原有 Cookie 或登录态。确定仍仅恢复环境配置吗？`,
            { okText: "仍恢复空环境", danger: true },
          );
          if (!ok) {
            trashErrors.set(profile.id, err.message);
            trashNotice = `已取消恢复「${profile.name}」。`;
            return;
          }
          restored = await api(path + "/restore?allow_empty_dir=true", { method: "POST" });
        } else if (err.code === "TRASH_LEGACY_UNVERIFIED") {
          const ok = await _confirmTrashAction(
            "旧版记录无法自动校验目录身份",
            `「${profile.name}」来自旧版本回收站，缺少目录身份标识，无法自动核验磁盘目录是否属于原环境（存在串登录态风险）。请确认目录归属无误后再继续恢复。`,
            { okText: "确认并恢复", danger: true },
          );
          if (!ok) {
            trashErrors.set(profile.id, err.message);
            trashNotice = `已取消恢复「${profile.name}」。`;
            return;
          }
          restored = await api(path + "/restore?allow_unverified_legacy=true", { method: "POST" });
        } else {
          throw err;
        }
      }
      trashSelected.delete(profile.id);
      if (restored?.restore_warning) {
        trashNotice = `已恢复「${restored.name}」（${restored.restore_warning}）。`;
        toast(`已恢复「${restored.name}」：${restored.restore_warning}`, true);
      } else {
        trashNotice = `已恢复「${restored.name}」。`;
        toast(`已恢复「${restored.name}」`);
      }
    } else {
      let purgedRes;
      try {
        purgedRes = await api(path, { method: "DELETE" });
      } catch (err) {
        if (err.code === "PROFILE_CHANGED") {
          const ok = await _confirmTrashAction(
            "原目录已被替换，仅删除回收站记录？",
            `「${profile.name}」的本地目录已被其他文件替换。为防止误删现有数据，可选择仅移除此条回收站记录并完整保留磁盘上的目录文件。`,
            { okText: "仅删除记录（保留文件）", danger: true },
          );
          if (!ok) {
            trashErrors.set(profile.id, err.message);
            trashNotice = `已取消删除「${profile.name}」。`;
            return;
          }
          purgedRes = await api(path + "?allow_record_only=true", { method: "DELETE" });
        } else {
          throw err;
        }
      }
      trashSelected.delete(profile.id);
      if (purgedRes?.record_only) {
        trashNotice = `已清理「${profile.name}」的回收站记录（已保留被替换的磁盘目录）。`;
        toast(`已仅删除「${profile.name}」记录（保留磁盘文件）`);
      } else {
        trashNotice = `已永久删除「${profile.name}」。`;
        toast(`已永久删除「${profile.name}」`);
      }
    }
  } catch (err) {
    trashErrors.set(profile.id, err.message);
    trashNotice = `「${profile.name}」操作失败。`;
    toast(err.message, true);
  } finally {
    trashPending = null;
    await Promise.all([loadTrash(), refresh({ silent: true })]);
    if (trashDialog.open && !trashDialog.contains(document.activeElement)) $("trashSearch").focus();
  }
}

async function emptyAllTrash() {
  if (trashPending || trashLoading || !trashProfiles.length) return;
  const total = trashProfiles.length;
  const confirmed = await _confirmTrashAction(
    "一键清空回收站",
    `将永久删除回收站内全部 ${total} 个浏览器窗口及其本地浏览数据（Cookie、缓存、本地存储）。此操作无法撤销，确定清空吗？`,
  );
  if (!confirmed) return;
  trashPending = { id: "__all__", action: "empty" };
  trashErrors.clear();
  trashNotice = "";
  renderTrash();
  try {
    const res = await api("/trash/profiles", { method: "DELETE" });
    const count = Number(res?.count || 0);
    const failed = Array.isArray(res?.failed) ? res.failed : [];
    for (const item of failed) {
      if (item?.id) trashErrors.set(item.id, item.message || "永久删除失败");
    }
    trashSelected.clear();
    if (failed.length) {
      const replacedIds = failed.filter((item) => item?.code === "PROFILE_CHANGED" && item?.id).map((item) => item.id);
      if (replacedIds.length) {
        const okRecordOnly = await _confirmTrashAction(
          "部分原目录已被替换，仅清理这些记录？",
          `有 ${replacedIds.length} 条回收站记录的原目录已被替换（未删文件）。是否仅清除这些回收站记录并保留磁盘上的现有目录？`,
          { okText: "仅清理记录（保留文件）", danger: true },
        );
        if (okRecordOnly) {
          const retryRes = await api("/trash/profiles/purge", {
            method: "POST",
            body: JSON.stringify({ ids: replacedIds, allow_record_only: true }),
          });
          for (const id of retryRes?.purged || []) trashErrors.delete(id);
          const totalDone = count + Number(retryRes?.count || 0);
          const leftFailed = (failed.length - replacedIds.length) + (Array.isArray(retryRes?.failed) ? retryRes.failed.length : 0);
          trashNotice = leftFailed
            ? `已清理 ${totalDone} 个（含 ${retryRes?.count || 0} 条仅删记录），另有 ${leftFailed} 个失败。`
            : `已清空回收站（共 ${totalDone} 个，其中 ${retryRes?.count || 0} 条仅删记录并保留磁盘文件）。`;
          toast(trashNotice, leftFailed > 0);
        } else {
          trashNotice = `已清空 ${count} 个，另有 ${failed.length} 个删除失败。`;
          toast(trashNotice, true);
        }
      } else {
        trashNotice = `已清空 ${count} 个，另有 ${failed.length} 个删除失败。`;
        toast(trashNotice, true);
      }
    } else {
      trashNotice = `已一键清空回收站（共永久删除 ${count} 个窗口）。`;
      toast(`已清空回收站（${count} 个）`);
    }
  } catch (err) {
    trashNotice = `清空失败：${err.message}`;
    toast(err.message, true);
  } finally {
    trashPending = null;
    await Promise.all([loadTrash(), refresh({ silent: true })]);
  }
}

async function batchRestoreTrash() {
  const ids = [...trashSelected].filter((id) => {
    const item = trashProfiles.find((x) => x.id === id);
    return item && !item.purge_started;
  });
  if (trashPending || trashLoading || !ids.length) return;
  trashPending = { id: "__batch__", action: "restore" };
  trashNotice = "";
  renderTrash();
  try {
    const res = await api("/trash/profiles/restore", {
      method: "POST",
      body: JSON.stringify({ ids }),
    });
    const count = Number(res?.count || 0);
    const failed = Array.isArray(res?.failed) ? res.failed : [];
    for (const id of res?.restored || []) trashSelected.delete(id);
    for (const item of failed) {
      if (item?.id) trashErrors.set(item.id, item.message || "恢复失败");
    }
    if (failed.length) {
      trashNotice = `已恢复 ${count} 个，失败 ${failed.length} 个。`;
      toast(trashNotice, true);
    } else {
      trashNotice = `已批量恢复 ${count} 个窗口。`;
      toast(`已恢复 ${count} 个窗口`);
    }
  } catch (err) {
    trashNotice = `批量恢复失败：${err.message}`;
    toast(err.message, true);
  } finally {
    trashPending = null;
    await Promise.all([loadTrash(), refresh({ silent: true })]);
  }
}

async function batchPurgeTrash() {
  const ids = [...trashSelected];
  if (trashPending || trashLoading || !ids.length) return;
  const confirmed = await _confirmTrashAction(
    "批量永久删除",
    `永久删除已选中的 ${ids.length} 个窗口及其本地浏览数据？此操作无法撤销。`,
  );
  if (!confirmed) return;
  trashPending = { id: "__batch__", action: "purge" };
  trashNotice = "";
  renderTrash();
  try {
    const res = await api("/trash/profiles/purge", {
      method: "POST",
      body: JSON.stringify({ ids }),
    });
    const count = Number(res?.count || 0);
    const failed = Array.isArray(res?.failed) ? res.failed : [];
    for (const id of res?.purged || []) trashSelected.delete(id);
    for (const item of failed) {
      if (item?.id) trashErrors.set(item.id, item.message || "永久删除失败");
    }
    if (failed.length) {
      const replacedIds = failed.filter((item) => item?.code === "PROFILE_CHANGED" && item?.id).map((item) => item.id);
      if (replacedIds.length) {
        const okRecordOnly = await _confirmTrashAction(
          "部分原目录已被替换，仅清理这些记录？",
          `有 ${replacedIds.length} 条回收站记录的原目录已被替换（未删文件）。是否仅清除这些回收站记录并保留磁盘上的现有目录？`,
          { okText: "仅清理记录（保留文件）", danger: true },
        );
        if (okRecordOnly) {
          const retryRes = await api("/trash/profiles/purge", {
            method: "POST",
            body: JSON.stringify({ ids: replacedIds, allow_record_only: true }),
          });
          for (const id of retryRes?.purged || []) {
            trashSelected.delete(id);
            trashErrors.delete(id);
          }
          const totalDone = count + Number(retryRes?.count || 0);
          const leftFailed = (failed.length - replacedIds.length) + (Array.isArray(retryRes?.failed) ? retryRes.failed.length : 0);
          trashNotice = leftFailed
            ? `已永久删除 ${totalDone} 个，失败 ${leftFailed} 个。`
            : `已批量处理 ${totalDone} 个（其中 ${retryRes?.count || 0} 条仅删记录并保留磁盘文件）。`;
          toast(trashNotice, leftFailed > 0);
        } else {
          trashNotice = `已永久删除 ${count} 个，失败 ${failed.length} 个。`;
          toast(trashNotice, true);
        }
      } else {
        trashNotice = `已永久删除 ${count} 个，失败 ${failed.length} 个。`;
        toast(trashNotice, true);
      }
    } else {
      trashNotice = `已批量永久删除 ${count} 个窗口。`;
      toast(`已永久删除 ${count} 个窗口`);
    }
  } catch (err) {
    trashNotice = `批量删除失败：${err.message}`;
    toast(err.message, true);
  } finally {
    trashPending = null;
    await Promise.all([loadTrash(), refresh({ silent: true })]);
  }
}

function openTrashModal() {
  if ($("trashSearch")) $("trashSearch").value = "";
  trashProfiles = [];
  trashNotice = "";
  trashErrors.clear();
  trashDialog.showModal();
  loadTrash();
}
if ($("trashBtn")) $("trashBtn").onclick = () => go("trash");
if ($("tableImportBtn")) $("tableImportBtn").onclick = () => window.openTableImportModal?.();
if ($("moreToolsBtn")) {
  $("moreToolsBtn").onclick = (e) => {
    const syncOn = Boolean(window.__teamSyncStatus?.enabled);
    openPop(e.currentTarget, `
      <button data-more-tool="table-import">${icon("import")}表格批量导入（Excel / CSV）</button>
      <button data-more-tool="batch-local-dir">${icon("import")}批量导入本地目录（Chromium / AdsPower / 比特等）</button>
      <button data-more-tool="table-export">${icon("export")}导出表格（Excel / CSV）</button>
      <button data-more-tool="bundle-import">${icon("lock")}导入加密迁移包 (.mskin)</button>
      ${syncOn ? `<button data-more-tool="sync-now">${icon("refresh")}立即同步团队窗口</button>` : ""}
      <div class="sep"></div>
      <button data-more-tool="import">${icon("import")}导入配置（JSON）</button>
      <button data-more-tool="export">${icon("export")}导出全部配置（JSON）</button>
      <div class="sep"></div>
      <button data-more-tool="trash">${icon("trash")}回收站</button>
    `, { align: "right" });
    pop.querySelectorAll("[data-more-tool]").forEach((btn) => {
      btn.onclick = () => {
        closePop();
        const act = btn.dataset.moreTool;
        if (act === "table-import") window.openTableImportModal?.();
        else if (act === "batch-local-dir") window.openBatchLocalDirModal?.();
        else if (act === "table-export") window.openTableExportModal?.();
        else if (act === "bundle-import") window.openBundleImportModal?.();
        else if (act === "sync-now") window.teamSyncNow?.();
        else if (act === "import") $("importFile").click();
        else if (act === "export") exportProfiles();
        else if (act === "trash") go("trash");
      };
    });
  };
}
if ($("trashClose")) $("trashClose").onclick = () => trashDialog.close();
if ($("trashSearch")) $("trashSearch").oninput = renderTrash;
if ($("trashRefresh")) $("trashRefresh").onclick = () => { trashNotice = ""; loadTrash(); };
if ($("trashEmptyAll")) $("trashEmptyAll").onclick = emptyAllTrash;
if ($("trashItems")) {
  $("trashItems").addEventListener("click", (event) => {
    const button = event.target.closest("[data-trash-action]");
    if (!button) return;
    const id = button.closest(".trash-item")?.dataset.id;
    if (id) handleSingleTrashAction(id, button.dataset.trashAction);
  });
}
if ($("trashPageSearch")) $("trashPageSearch").oninput = renderTrash;
if ($("trashPageRefreshBtn")) $("trashPageRefreshBtn").onclick = () => { trashNotice = ""; loadTrash(); };
if ($("trashPageEmptyBtn")) $("trashPageEmptyBtn").onclick = emptyAllTrash;
if ($("trashBatchRestoreBtn")) $("trashBatchRestoreBtn").onclick = batchRestoreTrash;
if ($("trashBatchPurgeBtn")) $("trashBatchPurgeBtn").onclick = batchPurgeTrash;
if ($("trashSelectAll")) {
  $("trashSelectAll").onchange = (e) => {
    const pageRows = _filterTrash($("trashPageSearch")?.value || "");
    if (e.target.checked) {
      pageRows.forEach((p) => trashSelected.add(p.id));
    } else {
      pageRows.forEach((p) => trashSelected.delete(p.id));
    }
    renderTrash();
  };
}
if ($("trashPageRows")) {
  $("trashPageRows").addEventListener("change", (event) => {
    const cb = event.target.closest("[data-trash-check]");
    if (!cb) return;
    const id = cb.dataset.trashCheck;
    if (cb.checked) trashSelected.add(id);
    else trashSelected.delete(id);
    renderTrash();
  });
  $("trashPageRows").addEventListener("click", (event) => {
    const button = event.target.closest("[data-trash-action]");
    if (!button) return;
    const id = button.closest("tr")?.dataset.id;
    if (id) handleSingleTrashAction(id, button.dataset.trashAction);
  });
}

