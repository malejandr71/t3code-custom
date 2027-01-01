/* ---------------- 日志 ---------------- */
const LOG_TOOL_LABELS = {
  snapshot_page: "页面快照",
  navigate_page: "打开网页",
  list_profiles: "读取窗口列表",
  launch_profile: "启动窗口",
  stop_profile: "关闭窗口",
  click_element: "点击元素",
  fill_input: "填写表单",
  arrange_windows: "排列窗口",
  check_proxies: "检测代理",
};
const LOG_LAYOUT_LABELS = {
  grid: "网格平铺",
  cascade: "层叠排列",
  horizontal: "横向平铺",
  vertical: "纵向平铺",
};

function resolveLogTarget(targetId) {
  if (!targetId) return '<span class="log-target-id">—</span>';
  const prof = (state.profiles || []).find((p) => p.id === targetId);
  if (prof) {
    return `<span class="log-target" title="${esc(targetId)}"><span class="log-target-name">${esc(prof.name)}</span></span>`;
  }
  const px = (state.proxies || []).find((p) => p.id === targetId);
  if (px) {
    return `<span class="log-target" title="${esc(targetId)}"><span class="log-target-name">${esc(px.name || px.host)}</span></span>`;
  }
  const grp = (state.groups || []).find((g) => g.id === targetId);
  if (grp) {
    return `<span class="log-target" title="${esc(targetId)}"><span class="log-target-name">${esc(grp.name)}</span></span>`;
  }
  if (targetId.startsWith("vt_")) {
    return `<span class="log-target" title="${esc(targetId)}"><span class="log-target-id">凭证 #${esc(targetId.slice(3, 9))}</span></span>`;
  }
  return `<span class="log-target-id" title="${esc(targetId)}">${esc(targetId)}</span>`;
}

function logDotClass(action, parsed) {
  if (parsed && parsed.ok === false) return "err";
  if (/(delete|purge|trash|crashed|error|fail)/i.test(action)) return "err";
  if (/(create|launch|start|restore|install|warmup)/i.test(action)) return "ok";
  if (/(reveal|assign|reset|stop|reap)/i.test(action)) return "warn";
  return "";
}

function formatLogDetailChips(rawDetail) {
  if (!rawDetail) return '<span class="log-target-id">—</span>';
  let parsed = null;
  try {
    parsed = JSON.parse(rawDetail);
  } catch (_) {
    return `<div class="log-chips"><span class="log-chip">${esc(rawDetail)}</span></div>`;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return `<div class="log-chips"><span class="log-chip">${esc(String(parsed ?? ""))}</span></div>`;
  }
  const chips = [];
  if (typeof parsed.ok === "boolean") {
    chips.push(`<span class="log-chip ${parsed.ok ? "ok" : "err"}">${parsed.ok ? "成功" : "失败"}</span>`);
  }
  if (parsed.title) {
    chips.push(`<span class="log-chip strong" title="${esc(parsed.title)}">${esc(parsed.title)}</span>`);
  }
  if (parsed.name) {
    chips.push(`<span class="log-chip strong" title="${esc(parsed.name)}">${esc(parsed.name)}</span>`);
  }
  if (parsed.tool) {
    const tl = LOG_TOOL_LABELS[parsed.tool] || parsed.tool;
    chips.push(`<span class="log-chip" title="${esc(parsed.tool)}">${esc(tl)}</span>`);
  }
  if (parsed.layout) {
    chips.push(`<span class="log-chip">${esc(LOG_LAYOUT_LABELS[parsed.layout] || parsed.layout)}</span>`);
  }
  if (parsed.count != null) {
    chips.push(`<span class="log-chip">${esc(parsed.count)} 项</span>`);
  }
  if (parsed.mode) {
    chips.push(`<span class="log-chip">${esc(parsed.mode === "pool" ? "代理池分配" : parsed.mode)}</span>`);
  }
  if (parsed.proxy_id) {
    const px = (state.proxies || []).find((p) => p.id === parsed.proxy_id);
    chips.push(`<span class="log-chip">${esc(px ? (px.name || px.host) : `#${String(parsed.proxy_id).slice(3, 9)}`)}</span>`);
  }
  if (parsed.session_id) {
    chips.push(`<span class="log-chip mono" title="${esc(parsed.session_id)}">会话 #${esc(String(parsed.session_id).slice(3, 9))}</span>`);
  }
  const handled = new Set(["ok", "title", "name", "tool", "layout", "count", "mode", "proxy_id", "session_id"]);
  Object.entries(parsed).forEach(([k, v]) => {
    if (handled.has(k)) return;
    const str = Array.isArray(v) ? v.filter(Boolean).join(", ") : (v == null ? "" : String(v).trim());
    if (!str) return;
    chips.push(`<span class="log-chip" title="${esc(k + ": " + str)}">${esc(k)}: ${esc(str)}</span>`);
  });
  return chips.length ? `<div class="log-chips">${chips.join("")}</div>` : '<span class="log-target-id">—</span>';
}

async function loadLogs() {
  try {
    const params = new URLSearchParams({ page: state.logs.page, page_size: state.logs.pageSize });
    if (state.logs.action) params.set("action", state.logs.action);
    const res = await fetch(`/api/v1/logs?${params}`, { headers: { Authorization: "Bearer " + TOKEN } });
    const body = await res.json();
    state.logs.total = Number(res.headers.get("X-Total-Count") || 0);
    const rows = body?.data || [];
    $("logEmpty").style.display = rows.length ? "none" : "block";
    $("logRows").innerHTML = rows.map((l) => `<tr>
        <td class="log-time">${fmtTime(l.created_at)}</td>
        <td><span class="log-act" title="${esc(l.action)}"><span class="log-act-txt">${esc(actionLabel(l.action))}</span></span></td>
        <td>${resolveLogTarget(l.target_id)}</td>
        <td>${formatLogDetailChips(l.detail)}</td>
      </tr>`).join("");
    const totalPages = Math.max(1, Math.ceil(state.logs.total / state.logs.pageSize));
    $("logTotal").textContent = `共 ${state.logs.total} 条`;
    syncPager($("logPager"), state.logs.page, totalPages, "data-logpage", state.logs.pageSize);
  } catch (err) {
    toast(err.message, true);
  }
}
$("logPager").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-logpage]");
  if (!btn || btn.disabled || !$("logPager").contains(btn)) return;
  const nextPage = Number(btn.dataset.logpage);
  if (!Number.isFinite(nextPage) || nextPage < 1) return;
  state.logs.page = nextPage;
  loadLogs();
});
$("refreshLogs").onclick = loadLogs;
$("logAction").addEventListener("change", (e) => {
  state.logs.action = e.target.value;
  state.logs.page = 1;
  loadLogs();
});
$("logFilterPills")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-log-filter]");
  if (!btn) return;
  const val = btn.getAttribute("data-log-filter") || "";
  state.logs.action = val;
  state.logs.page = 1;
  if ($("logAction")) $("logAction").value = val;
  document.querySelectorAll("#logFilterPills [data-log-filter]").forEach((b) => {
    b.classList.toggle("active", b === btn);
  });
  loadLogs();
});

