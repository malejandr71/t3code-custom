/* ---------------- 批量任务进度 ---------------- */
let jobTimer = null;
async function runBatchJob(action, ids) {
  const names = new Map(state.profiles.map((p) => [p.id, p.name]));
  $("jobTitle").textContent = action === "launch" ? "批量打开" : "批量关闭";
  $("jobSummary").textContent = `准备中…（${ids.length} 个环境）`;
  $("jobBarFill").style.width = "0%";
  $("jobList").innerHTML = ids.map((id) => `<div class="job-row" data-job="${id}">
    <span class="grow">${esc(names.get(id) || id)}</span><span class="st">等待</span></div>`).join("");
  openModal("jobMask");

  let job;
  try {
    job = await api("/profiles/batch-async", {
      method: "POST",
      body: JSON.stringify({ action, ids }),
    });
  } catch (err) {
    toast(err.message, true);
    closeModal("jobMask");
    return;
  }

  const tick = async () => {
    let current;
    try {
      current = await api(`/jobs/${job.id}`);
    } catch (_) {
      return;
    }
    const pct = current.total ? Math.round((current.done / current.total) * 100) : 100;
    $("jobBarFill").style.width = pct + "%";
    $("jobSummary").textContent = `完成 ${current.done}/${current.total} · 成功 ${current.ok} · 失败 ${current.failed}`;
    for (const item of current.items) {
      const row = $("jobList").querySelector(`[data-job="${item.id}"]`);
      if (!row) continue;
      row.className = "job-row " + item.state;
      const st = row.querySelector(".st");
      st.textContent = { pending: "等待", running: "进行中", done: "完成", failed: "失败" }[item.state] || item.state;
      if (item.error) row.title = item.error;
    }
    if (current.state === "finished") {
      clearInterval(jobTimer);
      jobTimer = null;
      toast(`批量${action === "launch" ? "打开" : "关闭"}完成：成功 ${current.ok}${current.failed ? `，失败 ${current.failed}` : ""}`, current.failed > 0);
      await refresh();
      return true;
    }
    return false;
  };
  clearInterval(jobTimer);
  jobTimer = null;
  const done = await tick();
  if (!done && $("jobMask")?.open) {
    jobTimer = setInterval(tick, 800);
  }
}
$("jobMask").addEventListener("close", () => { if (jobTimer) { clearInterval(jobTimer); jobTimer = null; } });
$("jobMask").querySelectorAll("[data-close]").forEach((el) =>
  el.addEventListener("click", () => { if (jobTimer) { clearInterval(jobTimer); jobTimer = null; } }));


// Explicit refreshes supersede older reads. Idle polls never compete with a full refresh.
let dashboardRevision = 0;
let dashboardLoading = false;
let dashboardPoll = null;
let dashboardLastFull = 0;
const dashboardReconcileMs = 180000;
const DASHBOARD_INCREMENTAL_PATCH_LIMIT = 8;

const DASHBOARD_PROFILE_PAGE_CAP = 500;

async function loadDashboardProfiles(statusOnly = false) {
  const initialSize = Math.min(DASHBOARD_PROFILE_PAGE_CAP, Math.max(200, state.profiles.length));
  const readPage = (page, size) => api(
    "/profiles?page=" + page + "&page_size=" + size + (statusOnly ? "&status_only=true" : "")
  );
  const first = await readPage(1, initialSize);
  const firstItems = Array.isArray(first?.items) ? first.items : [];
  let total = Number(first?.total || 0);
  if (total <= firstItems.length || firstItems.length === 0) return first;

  const pageSize = Math.max(1, Math.min(DASHBOARD_PROFILE_PAGE_CAP, Number(first?.page_size || initialSize)));
  const seen = new Set();
  const merged = [];
  const activeIds = new Set(Array.isArray(first?.automation_active_ids) ? first.automation_active_ids : []);
  for (const item of firstItems) {
    if (item && !seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  const maxPages = Math.min(100, Math.ceil(total / pageSize));
  for (let page = 2; page <= maxPages; page++) {
    const chunk = await readPage(page, pageSize);
    const rows = Array.isArray(chunk?.items) ? chunk.items : [];
    if (chunk?.total != null) total = Number(chunk.total);
    if (Array.isArray(chunk?.automation_active_ids)) {
      for (const id of chunk.automation_active_ids) activeIds.add(id);
    }
    for (const item of rows) {
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        merged.push(item);
      }
    }
    if (rows.length < pageSize || merged.length >= total) break;
  }
  return {
    ...first,
    items: merged,
    total,
    page: 1,
    page_size: merged.length,
    ...(statusOnly ? { automation_active_ids: Array.from(activeIds).sort() } : {}),
  };
}

function pollDashboard() {
  if (dashboardPoll) return dashboardPoll;
  if (dashboardLoading) return Promise.resolve();
  const revision = dashboardRevision;
  dashboardPoll = (async () => {
    if (dashboardLastFull && Date.now() - dashboardLastFull < dashboardReconcileMs) {
      try {
        const result = await loadDashboardProfiles(true);
        if (revision !== dashboardRevision) return;
        if (Array.isArray(result.automation_active_ids) && typeof syncAutomationActivePids === "function") {
          syncAutomationActivePids(result.automation_active_ids);
        }
        const items = (result.items || []).filter(p => !(p && p.id === "pf_default_personal"));
        const known = new Map(state.profiles.map(p => [p.id, p]));
        if (items.length === known.size && items.every(p => known.has(p.id))) {
          const changed = [];
          let statusFlipped = false;
          for (const p of items) {
            const old = known.get(p.id);
            if (!old || old.status !== p.status || old.updated_at !== p.updated_at) {
              if (!old || old.status !== p.status) statusFlipped = true;
              changed.push(p);
            }
          }
          if (changed.length === 0) return;
          // Patch small incremental profile/status changes in-place instead of re-fetching
          // all 7 dashboard endpoints + every profile page on large 500+ workspaces (Issue #80).
          if (changed.length <= DASHBOARD_INCREMENTAL_PATCH_LIMIT) {
            const detailReqs = changed.map(c => api("/profiles/" + encodeURIComponent(c.id)));
            const statsReq = statusFlipped ? api("/stats").catch(() => null) : Promise.resolve(null);
            const [statsData, ...detailResults] = await Promise.all([
              statsReq,
              ...detailReqs.map(req => req.catch(() => null)),
            ]);
            if (revision !== dashboardRevision) return;
            const detailMap = new Map();
            let allFetched = true;
            for (let i = 0; i < changed.length; i++) {
              const row = detailResults[i];
              if (row && row.id === changed[i].id) detailMap.set(row.id, row);
              else allFetched = false;
            }
            if (allFetched) {
              state.profiles = state.profiles.map(p => detailMap.get(p.id) || p);
              if (statsData) state.stats = statsData;
              const edited = state.editingId && detailMap.get(state.editingId);
              if (edited) updateEditLock(edited.id, edited.status);
              state.sig = JSON.stringify([state.profiles, state.stats, state.proxies, state.groups, state.tags, state.extensions, state.schedules]);
              renderList();
              renderAgentWelcomeState(false);
              if (agentState.open && !agentState.monitorHiddenByUser) syncRunningWindowsToMonitor();
              return;
            }
          }
        }
      } catch (_) {
        if (revision !== dashboardRevision) return;
        // Confirm a transient status failure with the normal full read.
      }
    }
    await refresh({ silent: true, background: true });
  })().finally(() => { dashboardPoll = null; });
  return dashboardPoll;
}

async function refresh({ silent = false, background = false } = {}) {
  const revision = ++dashboardRevision;
  dashboardLoading = true;
  try {
    const sections = ["stats", "proxies", "groups", "tags", "extensions", "schedules"];
    if (!state.engine) sections.push("engine");
    const [profiles, ...results] = await Promise.allSettled([
      loadDashboardProfiles(), ...sections.map(key => api("/" + key)),
    ]);
    if (revision !== dashboardRevision) return;
    const initial = state.loading;
    state.loading = false;
    if (profiles.status === "rejected") {
      dashboardLastFull = 0;
      $("errorBanner").style.display = "flex";
      if (initial) renderList();
      if (!silent) toast(profiles.reason.message, true);
      return;
    }
    dashboardLastFull = Date.now();
    $("errorBanner").style.display = "none";
    state.profiles = profiles.value.items.filter(p => !(p && p.id === "pf_default_personal"));
    if (typeof syncAutomationActivePids === "function") {
      syncAutomationActivePids(
        state.profiles.filter(p => p.status === "running" && p.automation_active).map(p => p.id)
      );
    }
    const failed = [];
    sections.forEach((key, index) => {
      const result = results[index];
      if (result.status === "fulfilled") state[key] = result.value;
      else failed.push({ key, message: result.reason?.message || key });
    });
    const visibleFailure = failed.find(item => item.key === state.page);
    if (visibleFailure || (!silent && failed.length)) toast((visibleFailure || failed[0]).message, true);
    if (sections.includes("engine") && state.engine) renderEngine(state.engine);
    const edited = state.editingId && state.profiles.find(p => p.id === state.editingId);
    if (edited) updateEditLock(edited.id, edited.status);
    const sig = JSON.stringify([state.profiles, state.stats, state.proxies, state.groups, state.tags, state.extensions, state.schedules]);
    const redraw = !background || initial || sig !== state.sig;
    state.sig = sig;
    if (redraw) {
      fillSelects();
      renderList();
      setNavBadge("navProxies", state.proxies.length);
      setNavBadge("navExtensions", state.extensions.length);
      setNavBadge("navSchedules", state.schedules.filter(s => s.enabled).length);
      if (state.page === "proxies") {
        renderProxies();
        if (initial && typeof loadPreproxyStatus === "function") loadPreproxyStatus();
      }
      if (state.page === "extensions") renderExtensions();
      if (state.page === "schedules") renderSchedules();
      if (state.page === "settings") renderAiSecurityProfiles();
      renderAgentWelcomeState(false);
      if (agentState.open && !agentState.monitorHiddenByUser) syncRunningWindowsToMonitor();
    }
    // Business data can change independently of profile status (e.g. a reminder becomes due).
    if (state.page === "ai-web-hub") window.loadAiWebHub?.();
    window.notifyPageRefresh?.(state.page);
  } finally {
    if (revision === dashboardRevision) dashboardLoading = false;
  }
}

$("retryBtn").onclick = () => refresh();
$("refreshBtn").onclick = async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try { await refresh(); } finally { btn.disabled = false; }
};

/* ---------------- 键盘 ---------------- */
document.addEventListener("keydown", (e) => {
  const meta = e.metaKey || e.ctrlKey;
  if (document.querySelector("dialog[open]")) {
    if (meta && ["k", "n"].includes(e.key.toLowerCase())) e.preventDefault();
    return;
  }
  if (meta && e.key.toLowerCase() === "k") {
    e.preventDefault();
    go("windows");
    $("searchInput").focus();
  }
  if (meta && e.key.toLowerCase() === "n") {
    e.preventDefault();
    openProfileModal();
  }
  if (e.key === "Escape") {
    if (pop.classList.contains("show")) closePop();
  }
});

function canAutoRefresh() {
  if (mobileNav.open || trashDialog.open || document.querySelector(".mask.show")) return false;
  if (pop.classList.contains("show")) return false;
  const active = document.activeElement;
  if (active && (active.tagName === "INPUT" || active.tagName === "SELECT" || active.tagName === "TEXTAREA")) return false;
  return true;
}

