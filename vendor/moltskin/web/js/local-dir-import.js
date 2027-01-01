/* ---------------- 环境同步 ---------------- */
async function loadStateSize(id) {
  const box = $("stateSize");
  try {
    const data = await api(`/profiles/${id}/state-size`);
    const mb = (n) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(0, Math.round(n / 1024))} KB`);
    box.textContent = `Cookie ${mb(data.cookies_bytes)} · localStorage / IndexedDB ${mb(data.storage_bytes)}`;
  } catch (err) {
    box.textContent = err.message;
  }
}

$("stateSizeRefresh").onclick = () => detailId && loadStateSize(detailId);

$("syncStateBtn").onclick = async () => {
  if (!detailId) return;
  const others = state.profiles.filter((p) => p.id !== detailId);
  if (!others.length) return toast("没有其他环境可同步", true);
  const source = await askChoose({
    title: "同步登录态",
    label: "源环境（会覆盖当前环境的 Cookie 与本地存储）",
    options: others.map((p) => ({ value: p.id, label: `${p.name} · ${p.group?.name || "未分组"}` })),
  });
  if (!source || !source.value) return;
  const parts = await askChoose({
    title: "同步范围",
    label: "选择要同步的内容",
    options: [
      { value: "cookies,storage", label: "全部（Cookie + localStorage / IndexedDB）" },
      { value: "cookies", label: "只同步 Cookie" },
      { value: "storage", label: "只同步 localStorage / IndexedDB" },
    ],
  });
  if (!parts) return;
  const ok = await askConfirm({
    title: "确认覆盖",
    text: "当前环境对应数据会被源环境覆盖，操作不可撤销。",
    okText: "覆盖同步", danger: true,
  });
  if (!ok) return;
  try {
    const result = await api(`/profiles/${detailId}/sync-from/${source.value}?parts=${encodeURIComponent(parts.value)}`, { method: "POST" });
    toast(`已同步 ${result.cookies} 条 Cookie${result.storage ? " 与本地存储" : ""}`);
    await loadStateSize(detailId);
    await loadCookieSummary(detailId);
  } catch (err) { toast(err.message, true); }
};

/* ---------------- 从本地浏览器目录导入（AdsPower / Chrome / Chromium） ---------------- */
let _localDirScanData = null;

function _fmtLocalBytes(n) {
  if (!n || n <= 0) return "0 KB";
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

function _resetLocalDirModal() {
  _localDirScanData = null;
  if ($("localDirWarn")) { $("localDirWarn").hidden = true; $("localDirWarn").textContent = ""; }
  if ($("localDirForceWrap")) $("localDirForceWrap").hidden = true;
  if ($("localDirForceRunning")) $("localDirForceRunning").checked = false;
  if ($("localDirPartsWrap")) $("localDirPartsWrap").hidden = true;
  if ($("localDirAdvancedWrap")) $("localDirAdvancedWrap").open = false;
  if ($("localDirSubmitBtn")) $("localDirSubmitBtn").disabled = true;
  if ($("localDirPreview")) {
    $("localDirPreview").textContent = "选择或粘贴本地浏览器配置目录后点击「扫描目录」，查看可导入的 LocalStorage、IndexedDB、书签、历史与密码兼容状态。";
  }
}

$("importLocalDirBtn")?.addEventListener("click", () => {
  if (!detailId) return;
  const p = state.profiles.find((x) => x.id === detailId);
  if (p && p.status === "running") {
    return toast("请先关闭当前浏览器窗口，再导入本地配置目录数据", true);
  }
  _resetLocalDirModal();
  openModal("localDirImportMask", $("localDirPath"));
});

async function scanLocalProfileDir() {
  if (!detailId) return;
  const rawPath = ($("localDirPath")?.value || "").trim();
  if (!rawPath) return toast("请先选择或输入本地浏览器配置目录路径", true);
  const scanBtn = $("localDirScanBtn");
  if (scanBtn) scanBtn.disabled = true;
  try {
    const data = await api(`/profiles/${detailId}/import-local-dir/inspect`, {
      method: "POST",
      body: JSON.stringify({ source_dir: rawPath }),
    });
    _localDirScanData = data;
    const warnBox = $("localDirWarn");
    const warns = [...(data.warnings || [])];
    if (warnBox) {
      if (warns.length) {
        warnBox.hidden = false;
        warnBox.textContent = warns.join(" ");
      } else {
        warnBox.hidden = true;
        warnBox.textContent = "";
      }
    }

    if ($("localDirForceWrap")) $("localDirForceWrap").hidden = !data.source_running;
    if ($("localDirForceRunning")) $("localDirForceRunning").checked = false;

    const st = data.storage || {};
    const bm = data.bookmarks || {};
    const hs = data.history || {};
    const ex = data.extensions_data || {};
    const ld = data.login_data || {};
    const ck = data.cookies || {};

    const fmtTag = st.local_storage_format === "leveldb" ? "LevelDB" : st.local_storage_format === "sqlite" ? "SQLite" : st.local_storage_format === "both" ? "LevelDB+SQLite" : "无";
    $("localDirPreview").textContent = `已识别目录：${data.profile_dir} · 网站存储 ${_fmtLocalBytes(st.bytes)}（${fmtTag}） · 书签 ${bm.count || 0} 条 · 历史 ${hs.count || 0} 条 · 密码 ${ld.count || 0} 条`;

    $("localDirPartStorage").disabled = !st.available;
    $("localDirPartStorage").checked = Boolean(st.available);
    $("localDirMetaStorage").textContent = st.available
      ? `检测到 ${_fmtLocalBytes(st.bytes)}（LocalStorage ${_fmtLocalBytes(st.local_storage_bytes)} · IndexedDB ${_fmtLocalBytes(st.indexeddb_bytes)} · SessionStorage ${_fmtLocalBytes(st.session_storage_bytes)}）`
      : "源目录未检测到网站存储数据";

    $("localDirPartBookmarks").disabled = !bm.available;
    $("localDirPartBookmarks").checked = Boolean(bm.available);
    $("localDirMetaBookmarks").textContent = bm.available
      ? `检测到 ${bm.count || 0} 条书签（${_fmtLocalBytes(bm.bytes)}），明文 JSON 直接生效`
      : "源目录未检测到书签文件";

    $("localDirPartHistory").disabled = !hs.available;
    $("localDirPartHistory").checked = Boolean(hs.available);
    $("localDirMetaHistory").textContent = hs.available
      ? `检测到 ${hs.count || 0} 条访问记录（${_fmtLocalBytes(hs.bytes)}），WAL 安全快照拷贝`
      : "源目录未检测到浏览历史";

    $("localDirPartExtData").disabled = !ex.available;
    $("localDirPartExtData").checked = false;
    const skippedExtNote = ex.skipped_internal_dirs?.length
      ? `（已自动跳过 Chromium 内部 ${ex.skipped_internal_dirs.join(" / ")}）`
      : "";
    $("localDirMetaExtData").textContent = ex.available
      ? `检测到 ${_fmtLocalBytes(ex.bytes)}（${(ex.dirs || []).join(" / ")}）${skippedExtNote}`
      : `源目录未检测到可迁移的扩展本地数据${skippedExtNote}`;

    $("localDirPartLoginData").disabled = !ld.available;
    $("localDirPartLoginData").checked = false;
    $("localDirMetaLoginData").textContent = ld.available
      ? `检测到 ${ld.count || 0} 条保存的登录（${_fmtLocalBytes(ld.bytes)}）。${ld.warning || "跨浏览器通常难以直接解密，建议导出 CSV 到密码保险箱。"}`
      : "源目录未检测到 Login Data 密码库";

    $("localDirPartCookies").disabled = !ck.available;
    $("localDirPartCookies").checked = false;
    const existingCkNote = data.target_has_cookies
      ? "⚠️ 注意：当前环境已有 Cookie（例如刚通过 TXT 导入），勾选此项会直接删除并覆盖！"
      : "";
    $("localDirMetaCookies").textContent = ck.available
      ? `${existingCkNote ? existingCkNote + " " : ""}检测到 ${ck.count || 0} 条本地 Cookie（${_fmtLocalBytes(ck.bytes)}）。${ck.warning || ""}`
      : "源目录未检测到本地 Cookies 数据库";
    if ($("localDirAdvancedWrap")) $("localDirAdvancedWrap").open = false;

    $("localDirPartsWrap").hidden = false;
    $("localDirSubmitBtn").disabled = false;
  } catch (err) {
    _resetLocalDirModal();
    toast(err.message, true);
  } finally {
    if (scanBtn) scanBtn.disabled = false;
  }
}

$("localDirPickBtn")?.addEventListener("click", async () => {
  const btn = $("localDirPickBtn");
  if (btn) btn.disabled = true;
  try {
    const res = await api("/system/pick-directory", {
      method: "POST",
      body: JSON.stringify({ prompt: "选择 AdsPower / Chrome 浏览器本地配置目录" }),
    });
    if (res && res.path) {
      $("localDirPath").value = res.path;
      await scanLocalProfileDir();
    } else if (res && res.supported === false) {
      toast("当前系统环境不支持弹窗选择文件夹，请直接粘贴本地目录路径", true);
    }
  } catch (err) {
    toast(err.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
});

$("localDirScanBtn")?.addEventListener("click", scanLocalProfileDir);
$("localDirPath")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    scanLocalProfileDir();
  }
});

$("localDirSubmitBtn")?.addEventListener("click", async () => {
  if (!detailId || !_localDirScanData) return;
  const rawPath = ($("localDirPath")?.value || "").trim();
  const checkboxes = [
    $("localDirPartStorage"),
    $("localDirPartBookmarks"),
    $("localDirPartHistory"),
    $("localDirPartExtData"),
    $("localDirPartLoginData"),
    $("localDirPartCookies"),
  ];
  const parts = checkboxes.filter((el) => el && !el.disabled && el.checked).map((el) => el.value);
  if (!parts.length) return toast("请至少勾选一项要导入的数据", true);

  if (parts.includes("cookies")) {
    const ok = await askConfirm({
      title: "确认覆盖 Cookie",
      text: "你勾选了「本地 Cookies 数据库」，将覆盖当前窗口已有 Cookie（含之前通过表格/TXT 导入的 Cookie）。是否继续？",
      okText: "继续导入",
      danger: true,
    });
    if (!ok) return;
  }

  const forceRunning = Boolean($("localDirForceRunning")?.checked);
  if (_localDirScanData.source_running && !forceRunning) {
    return toast("源浏览器仍在运行中：请先关闭原窗口，或勾选「忽略运行锁强制导入」后再试", true);
  }

  const btn = $("localDirSubmitBtn");
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/profiles/${detailId}/import-local-dir`, {
      method: "POST",
      body: JSON.stringify({ source_dir: rawPath, parts, force: forceRunning }),
    });
    closeModal("localDirImportMask");
    const summaryParts = [];
    if (res.imported_parts?.includes("storage")) summaryParts.push(`网站存储 ${_fmtLocalBytes(res.bytes_by_part?.storage)}`);
    if (res.imported_parts?.includes("bookmarks")) summaryParts.push(`书签 ${res.counts?.bookmarks || 0} 条`);
    if (res.imported_parts?.includes("history")) summaryParts.push(`历史 ${res.counts?.history || 0} 条`);
    if (res.imported_parts?.includes("extensions_data")) summaryParts.push(`扩展数据 ${_fmtLocalBytes(res.bytes_by_part?.extensions_data)}`);
    if (res.imported_parts?.includes("login_data")) summaryParts.push(`密码库 ${res.counts?.login_data || 0} 条`);
    if (res.imported_parts?.includes("cookies")) summaryParts.push(`本地 Cookie ${res.counts?.cookies || 0} 条`);
    toast(`已导入：${summaryParts.join(" · ") || _fmtLocalBytes(res.bytes)}`);
    if (res.warnings?.length) {
      toast(res.warnings[0], true);
    }
    await loadStateSize(detailId);
    await loadCookieSummary(detailId);
  } catch (err) {
    toast(err.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
});

/* ---------------- 批量本地目录匹配导入（AdsPower 缓存补录，Issue #36） ---------------- */
function _bldCsvCell(v) {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

window.downloadBatchImportCsv = function downloadBatchImportCsv(filename, headers, rows) {
  const lines = [headers.map(_bldCsvCell).join(",")];
  for (const r of rows) lines.push(r.map(_bldCsvCell).join(","));
  const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

window.runBatchLocalDirImport = async function runBatchLocalDirImport(items, parts, opts = {}) {
  const force = Boolean(opts.force);
  const shouldStop = typeof opts.shouldStop === "function" ? opts.shouldStop : () => false;
  const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : () => {};
  const onItemStatus = typeof opts.onItemStatus === "function" ? opts.onItemStatus : () => {};
  let succeeded = 0;
  let failed = 0;
  let stopped = false;
  const errors = [];
  const total = items.length;
  for (let i = 0; i < total; i += 1) {
    if (shouldStop()) {
      stopped = true;
      break;
    }
    const it = items[i];
    onItemStatus(it, "running", "");
    onProgress({ index: i, done: i, total, current: it, succeeded, failed, stopped: false });
    try {
      await api(`/profiles/${encodeURIComponent(it.profile_id)}/import-local-dir`, {
        method: "POST",
        body: JSON.stringify({ source_dir: it.source_dir, parts, force }),
      });
      succeeded += 1;
      onItemStatus(it, "done", "");
    } catch (err) {
      failed += 1;
      const reason = err?.message || "导入失败";
      errors.push({
        profile_id: it.profile_id,
        profile_name: it.profile_name || it.profile_id,
        folder_name: it.folder_name || "",
        source_dir: it.source_dir || "",
        reason,
      });
      onItemStatus(it, "failed", reason);
    }
    onProgress({ index: i + 1, done: i + 1, total, current: it, succeeded, failed, stopped: false });
  }
  return { total, succeeded, failed, stopped, errors };
};

let _bldMatched = [];
let _bldScanData = null;
let _bldLastErrors = [];
let _bldPwdData = null;
let _bldExtData = null;
let _bldBusy = false;
let _bldStopFlag = false;
let _bldPwdStopFlag = false;
let _bldPrefixTouched = false;

function _bldSelectedParts() {
  const out = [];
  if ($("bldPartStorage")?.checked) out.push("storage");
  if ($("bldPartBookmarks")?.checked) out.push("bookmarks");
  if ($("bldPartHistory")?.checked) out.push("history");
  return out;
}

function _bldUpdateRunBtn() {
  const btn = $("bldRunBtn");
  if (!btn) return;
  const checked = [...document.querySelectorAll(".bld-row-check:checked")].length;
  btn.disabled = _bldBusy || checked === 0;
  btn.textContent = _bldBusy ? "正在导入…" : (checked ? `开始批量导入 (${checked})` : "开始批量导入");
}

function _bldIsCoveredByHistory(m, parts) {
  if (!m || !Array.isArray(parts) || !parts.length) return false;
  const done = Array.isArray(m.last_imported_parts) ? m.last_imported_parts : [];
  return parts.every((p) => done.includes(p));
}

function _bldApplySkipImportedChecks() {
  const skip = Boolean($("bldSkipImported")?.checked);
  const parts = _bldSelectedParts();
  document.querySelectorAll(".bld-row-check").forEach((cb) => {
    const m = _bldMatched[Number(cb.dataset.idx)];
    if (!m || m.target_running) return;
    const covered = _bldIsCoveredByHistory(m, parts);
    cb.checked = !(skip && covered);
    const cell = document.querySelector(`[data-bld-status="${CSS.escape(m.profile_id)}"]`);
    if (cell && cell.textContent !== "导入中…" && cell.textContent !== "失败") {
      if (m.source_running) { cell.textContent = "源目录运行中"; cell.style.color = "#d97706"; }
      else if (covered) { cell.textContent = "已导入（跳过）"; cell.style.color = "#64748b"; }
      else if (m.already_imported) { cell.textContent = "可补录（缺项）"; cell.style.color = "#2563eb"; }
      else { cell.textContent = "可导入"; cell.style.color = "#16a34a"; }
    }
  });
  if ($("bldSelectAll")) {
    const enabled = [...document.querySelectorAll(".bld-row-check:not(:disabled)")];
    $("bldSelectAll").checked = enabled.length > 0 && enabled.every((cb) => cb.checked);
  }
  _bldUpdateRunBtn();
}

function _bldRenderIssues(openIfErrors = false) {
  const wrap = $("bldIssuesWrap");
  const titleEl = $("bldIssuesTitle");
  const listEl = $("bldIssuesList");
  if (!wrap || !titleEl || !listEl) return;
  const lines = [];
  const addLine = (tag, color, name, detail) => {
    lines.push(`<div><span style="display:inline-block;padding:0 5px;border-radius:4px;font-size:10.5px;margin-right:6px;background:${color}1a;color:${color}">${esc(tag)}</span><span class="mono">${esc(name)}</span>${detail ? ` — ${esc(detail)}` : ""}</div>`);
  };
  for (const e of _bldLastErrors) addLine("失败", "#dc2626", e.folder_name || e.profile_name, `${e.profile_name}：${e.reason}`);
  for (const u of (_bldScanData?.unsupported_dirs || [])) addLine("不支持内核", "#7c3aed", u.folder_name, u.reason);
  for (const a of (_bldScanData?.ambiguous || [])) addLine("歧义跳过", "#d97706", a.folder_name, a.reason);
  for (const u of (_bldScanData?.unmatched_dirs || [])) addLine("未匹配", "#64748b", u.folder_name, "未找到对应的 external_id / 名称");
  if (!lines.length) {
    wrap.hidden = true;
    wrap.open = false;
    listEl.innerHTML = "";
    return;
  }
  const counts = [];
  if (_bldLastErrors.length) counts.push(`失败 ${_bldLastErrors.length}`);
  if (_bldScanData?.unsupported_dirs?.length) counts.push(`不支持内核 ${_bldScanData.unsupported_dirs.length}`);
  if (_bldScanData?.ambiguous?.length) counts.push(`歧义 ${_bldScanData.ambiguous.length}`);
  if (_bldScanData?.unmatched_dirs?.length) counts.push(`未匹配 ${_bldScanData.unmatched_dirs.length}`);
  titleEl.textContent = `异常与跳过明细（${counts.join(" · ")}）`;
  listEl.innerHTML = lines.slice(0, 500).join("") + (lines.length > 500 ? `<div class="muted">…仅展示前 500 条，共 ${lines.length} 条，请点「导出结果报告 CSV」查看全部。</div>` : "");
  wrap.hidden = false;
  if (openIfErrors && _bldLastErrors.length) wrap.open = true;
}

function _bldSetRowStatus(profileId, state, reason) {
  const cell = document.querySelector(`[data-bld-status="${CSS.escape(profileId)}"]`);
  if (!cell) return;
  if (state === "running") {
    cell.textContent = "导入中…";
    cell.style.color = "var(--accent)";
    cell.title = "";
  } else if (state === "done") {
    cell.textContent = "已完成";
    cell.style.color = "#16a34a";
    cell.title = "";
  } else if (state === "failed") {
    cell.textContent = "失败";
    cell.style.color = "#dc2626";
    cell.title = reason || "";
  }
}

window.openBatchLocalDirModal = function openBatchLocalDirModal(initialRoot = "") {
  _bldMatched = [];
  _bldScanData = null;
  _bldLastErrors = [];
  _bldPwdData = null;
  _bldExtData = null;
  _bldBusy = false;
  _bldStopFlag = false;
  _bldPwdStopFlag = false;
  _bldPrefixTouched = false;
  if ($("bldRootPath")) $("bldRootPath").value = initialRoot || "";
  if ($("bldPartStorage")) $("bldPartStorage").checked = true;
  if ($("bldPartBookmarks")) $("bldPartBookmarks").checked = true;
  if ($("bldPartHistory")) $("bldPartHistory").checked = true;
  if ($("bldAllowPrefix")) $("bldAllowPrefix").checked = false;
  if ($("bldSkipImported")) $("bldSkipImported").checked = true;
  if ($("bldForceRunning")) $("bldForceRunning").checked = false;
  if ($("bldPreviewWrap")) $("bldPreviewWrap").hidden = true;
  if ($("bldPreviewRows")) $("bldPreviewRows").innerHTML = "";
  if ($("bldExtrasBar")) $("bldExtrasBar").hidden = true;
  if ($("bldRetryFailedBtn")) $("bldRetryFailedBtn").hidden = true;
  if ($("bldIssuesWrap")) { $("bldIssuesWrap").hidden = true; $("bldIssuesWrap").open = false; }
  if ($("bldPwdPanel")) $("bldPwdPanel").hidden = true;
  if ($("bldExtPanel")) $("bldExtPanel").hidden = true;
  if ($("bldProgressWrap")) $("bldProgressWrap").hidden = true;
  if ($("bldStopBtn")) $("bldStopBtn").hidden = true;
  if ($("bldSummary")) {
    $("bldSummary").textContent = "选择总目录后点击「扫描匹配」，即可为已导入的窗口批量补录存储、书签与历史（不会覆盖 TXT 导入的 Cookie）。";
  }
  _bldUpdateRunBtn();
  openModal("batchLocalDirMask", $("bldRootPath"));
};

async function _scanBatchLocalDir() {
  const raw = ($("bldRootPath")?.value || "").trim();
  if (!raw) return toast("请先选择或输入 AdsPower / Chromium 缓存总目录", true);
  const btn = $("bldScanBtn");
  if (btn) btn.disabled = true;
  try {
    const reqBody = { root_dir: raw };
    if (_bldPrefixTouched && $("bldAllowPrefix")) {
      reqBody.allow_prefix_match = Boolean($("bldAllowPrefix").checked);
    }
    const data = await api("/import-local-dir/batch-scan", {
      method: "POST",
      body: JSON.stringify(reqBody),
    });
    _bldScanData = data;
    if (!_bldPrefixTouched && $("bldAllowPrefix") && typeof data.prefix_match_enabled === "boolean") {
      $("bldAllowPrefix").checked = data.prefix_match_enabled;
    }
    _bldLastErrors = [];
    _bldPwdData = null;
    _bldExtData = null;
    if ($("bldPwdPanel")) $("bldPwdPanel").hidden = true;
    if ($("bldExtPanel")) $("bldExtPanel").hidden = true;
    if ($("bldRetryFailedBtn")) $("bldRetryFailedBtn").hidden = true;
    const s = data.summary || {};
    _bldMatched = Array.isArray(data.matched) ? data.matched : [];
    const extraNotes = [];
    if (s.already_imported_count) extraNotes.push(`已导入 ${s.already_imported_count}`);
    if (s.ambiguous_count) extraNotes.push(`歧义跳过 ${s.ambiguous_count}`);
    if (s.unsupported_count) extraNotes.push(`不支持内核 ${s.unsupported_count}`);
    if (s.running_target_count) extraNotes.push(`目标运行中 ${s.running_target_count}`);
    if (s.running_source_count) extraNotes.push(`源目录运行中 ${s.running_source_count}`);
    $("bldSummary").textContent = `扫描目录：${data.root_dir} · 共发现 ${s.total_dirs || 0} 个 Chromium 子目录，成功匹配 ${s.matched_count || 0} 个，未匹配 ${s.unmatched_count || 0} 个${extraNotes.length ? `（${extraNotes.join(" · ")}）` : ""}。`;

    const partLabels = { storage: "存储", bookmarks: "书签", history: "历史" };
    const matchLabels = {
      external_id: "外部编号",
      external_id_prefix: "编号前缀",
      name: "窗口名称",
      id: "环境 ID",
    };
    const skipImported = Boolean($("bldSkipImported")?.checked);
    const rowsHtml = _bldMatched.map((m, idx) => {
      const safeAvail = (m.available_parts || []).filter((p) => partLabels[p]).map((p) => partLabels[p]).join(" / ") || "无安全项";
      const matchTxt = (matchLabels[m.match_by] || m.match_by) + (m.is_flower && data.source_hint === "adspower" ? " (Flower)" : "");
      const covered = _bldIsCoveredByHistory(m, _bldSelectedParts());
      let stText = "可导入";
      let stStyle = "color:#16a34a";
      if (m.target_running) { stText = "目标运行中"; stStyle = "color:#d97706"; }
      else if (m.source_running) { stText = "源目录运行中"; stStyle = "color:#d97706"; }
      else if (covered) { stText = "已导入（跳过）"; stStyle = "color:#64748b"; }
      else if (m.already_imported) { stText = "可补录（缺项）"; stStyle = "color:#2563eb"; }
      const checked = !m.target_running && !(skipImported && covered);
      return `<tr>
        <td style="text-align:center"><input type="checkbox" class="bld-row-check" data-idx="${idx}" ${m.target_running ? "disabled" : (checked ? "checked" : "")}></td>
        <td class="mono" style="font-size:12px">${esc(m.folder_name)}</td>
        <td>${esc(m.profile_name)}</td>
        <td class="muted">${esc(matchTxt)}</td>
        <td class="muted">${esc(safeAvail)}</td>
        <td data-bld-status="${esc(m.profile_id)}" style="${stStyle}">${esc(stText)}</td>
      </tr>`;
    }).join("");
    if ($("bldPreviewRows")) $("bldPreviewRows").innerHTML = rowsHtml;
    if ($("bldPreviewWrap")) $("bldPreviewWrap").hidden = _bldMatched.length === 0;
    const hasAnything = _bldMatched.length > 0 || (s.unmatched_count || 0) > 0 || (s.ambiguous_count || 0) > 0 || (s.unsupported_count || 0) > 0;
    if ($("bldExtrasBar")) $("bldExtrasBar").hidden = !hasAnything;
    if ($("bldScanPwdBtn")) $("bldScanPwdBtn").disabled = _bldMatched.length === 0;
    if ($("bldScanExtBtn")) $("bldScanExtBtn").disabled = _bldMatched.length === 0;
    _bldApplySkipImportedChecks();
    _bldRenderIssues(false);
  } catch (err) {
    toast(err.message || "扫描失败", true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function _runBatchSelected(selected) {
  if (_bldBusy || !selected.length) return;
  const parts = _bldSelectedParts();
  if (!parts.length) return toast("请至少勾选一项要导入的数据", true);
  const force = Boolean($("bldForceRunning")?.checked);
  _bldBusy = true;
  _bldStopFlag = false;
  _bldUpdateRunBtn();
  if ($("bldStopBtn")) $("bldStopBtn").hidden = false;
  if ($("bldProgressWrap")) $("bldProgressWrap").hidden = false;
  if ($("bldRetryFailedBtn")) $("bldRetryFailedBtn").hidden = true;
  try {
    const res = await window.runBatchLocalDirImport(selected, parts, {
      force,
      shouldStop: () => _bldStopFlag,
      onItemStatus: (it, st, reason) => {
        _bldSetRowStatus(it.profile_id, st, reason);
        if (st === "done") {
          const merged = new Set([...(it.last_imported_parts || []), ...parts]);
          it.last_imported_parts = [...merged];
          it.already_imported = merged.size > 0;
        }
      },
      onProgress: ({ done, total, current, succeeded, failed }) => {
        const pct = total ? Math.round((done * 100) / total) : 100;
        if ($("bldProgressBar")) $("bldProgressBar").style.width = `${pct}%`;
        if ($("bldProgressText")) $("bldProgressText").textContent = `正在导入 ${done} / ${total}（成功 ${succeeded} · 失败 ${failed}）：${current?.profile_name || ""}`;
      },
    });
    _bldLastErrors = res.errors || [];
    const suffix = res.stopped ? "（已手动停止，下次可点「扫描匹配」自动跳过已完成项）" : "";
    if ($("bldProgressText")) $("bldProgressText").textContent = `批量导入完成：成功 ${res.succeeded} / ${res.total}，失败 ${res.failed}。${suffix}`;
    if ($("bldRetryFailedBtn")) $("bldRetryFailedBtn").hidden = _bldLastErrors.length === 0;
    _bldRenderIssues(true);
    toast(`批量本地目录导入完成：成功 ${res.succeeded}，失败 ${res.failed}`, res.failed > 0);
    if (typeof refresh === "function") await refresh({ silent: true });
  } finally {
    _bldBusy = false;
    if ($("bldStopBtn")) $("bldStopBtn").hidden = true;
    _bldApplySkipImportedChecks();
  }
}

$("bldPickBtn")?.addEventListener("click", async () => {
  const btn = $("bldPickBtn");
  if (btn) btn.disabled = true;
  try {
    const res = await api("/system/pick-directory", {
      method: "POST",
      body: JSON.stringify({ prompt: "选择本地浏览器缓存总目录（如 cache、browser_profiles 或 cwd_global/source/cache）" }),
    });
    if (res && res.path) {
      $("bldRootPath").value = res.path;
      await _scanBatchLocalDir();
    } else if (res && res.supported === false) {
      toast("当前系统环境不支持弹窗选择文件夹，请直接粘贴总目录路径", true);
    }
  } catch (err) {
    toast(err.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
});
$("bldScanBtn")?.addEventListener("click", _scanBatchLocalDir);
$("bldRootPath")?.addEventListener("input", () => { _bldPrefixTouched = false; });
$("bldAllowPrefix")?.addEventListener("change", () => {
  _bldPrefixTouched = true;
  if (_bldScanData) _scanBatchLocalDir();
});
$("bldSkipImported")?.addEventListener("change", _bldApplySkipImportedChecks);
$("bldPartStorage")?.addEventListener("change", _bldApplySkipImportedChecks);
$("bldPartBookmarks")?.addEventListener("change", _bldApplySkipImportedChecks);
$("bldPartHistory")?.addEventListener("change", _bldApplySkipImportedChecks);
$("bldSelectAll")?.addEventListener("change", (e) => {
  document.querySelectorAll(".bld-row-check:not(:disabled)").forEach((cb) => { cb.checked = e.target.checked; });
  _bldUpdateRunBtn();
});
$("bldPreviewRows")?.addEventListener("change", (e) => {
  if (e.target.classList?.contains("bld-row-check")) _bldUpdateRunBtn();
});
$("bldStopBtn")?.addEventListener("click", () => { _bldStopFlag = true; });
$("bldRunBtn")?.addEventListener("click", async () => {
  const selected = [...document.querySelectorAll(".bld-row-check:checked")].map((cb) => _bldMatched[Number(cb.dataset.idx)]).filter(Boolean);
  await _runBatchSelected(selected);
});
$("bldRetryFailedBtn")?.addEventListener("click", async () => {
  const failIds = new Set(_bldLastErrors.map((e) => e.profile_id));
  const retryItems = _bldMatched.filter((m) => failIds.has(m.profile_id) && !m.target_running);
  if (!retryItems.length) return toast("没有可重试的失败项", true);
  await _runBatchSelected(retryItems);
});
$("bldExportCsvBtn")?.addEventListener("click", () => {
  const rows = [];
  for (const e of _bldLastErrors) rows.push(["失败", e.folder_name, e.profile_name, e.profile_id, e.reason, e.source_dir]);
  for (const u of (_bldScanData?.unsupported_dirs || [])) rows.push(["不支持内核", u.folder_name, "", "", u.reason, u.source_dir]);
  for (const a of (_bldScanData?.ambiguous || [])) rows.push(["歧义跳过", a.folder_name, "", "", a.reason, a.source_dir]);
  for (const u of (_bldScanData?.unmatched_dirs || [])) rows.push(["未匹配", u.folder_name, "", "", "未找到对应的 external_id / 名称", u.source_dir]);
  for (const m of _bldMatched) {
    if (_bldLastErrors.some((e) => e.profile_id === m.profile_id)) continue;
    rows.push([m.already_imported ? "已导入" : "已匹配", m.folder_name, m.profile_name, m.profile_id, m.match_by, m.source_dir]);
  }
  window.downloadBatchImportCsv("moltskin-local-dir-report.csv", ["状态", "子目录名", "窗口名称", "环境ID", "说明", "源路径"], rows);
});

$("bldPwdStopBtn")?.addEventListener("click", () => { _bldPwdStopFlag = true; });
$("bldScanPwdBtn")?.addEventListener("click", async () => {
  if (!_bldMatched.length) return;
  const btn = $("bldScanPwdBtn");
  const stopBtn = $("bldPwdStopBtn");
  btn.disabled = true;
  _bldPwdStopFlag = false;
  if (stopBtn) stopBtn.hidden = false;
  if ($("bldPwdPanel")) $("bldPwdPanel").hidden = false;
  if ($("bldImportPwdBtn")) $("bldImportPwdBtn").hidden = true;
  if ($("bldExportPwdCsvBtn")) $("bldExportPwdCsvBtn").hidden = true;
  if ($("bldPwdTableWrap")) $("bldPwdTableWrap").hidden = true;
  try {
    const allItems = _bldMatched.map((m) => ({ profile_id: m.profile_id, profile_name: m.profile_name, source_dir: m.source_dir }));
    const chunkSize = 25;
    const aggSummary = {
      profiles_scanned: 0,
      profiles_with_passwords: 0,
      total_entries: 0,
      decryptable_entries: 0,
      undecryptable_entries: 0,
      encryption_kinds: {},
      local_state_sample: null,
      inventory_truncated: false,
    };
    const aggProfiles = [];
    const aggInventory = [];
    const maxInv = 20000;
    let stopped = false;
    for (let i = 0; i < allItems.length; i += chunkSize) {
      if (_bldPwdStopFlag) { stopped = true; break; }
      const batch = allItems.slice(i, i + chunkSize);
      if ($("bldPwdSummary")) $("bldPwdSummary").textContent = `正在扫描密码清单 ${Math.min(i + batch.length, allItems.length)} / ${allItems.length}…`;
      const chunk = await api("/import-local-dir/passwords/scan", { method: "POST", body: JSON.stringify({ items: batch }) });
      const cs = chunk.summary || {};
      aggSummary.profiles_scanned += cs.profiles_scanned || 0;
      aggSummary.profiles_with_passwords += cs.profiles_with_passwords || 0;
      aggSummary.total_entries += cs.total_entries || 0;
      aggSummary.decryptable_entries += cs.decryptable_entries || 0;
      aggSummary.undecryptable_entries += cs.undecryptable_entries || 0;
      for (const [k, v] of Object.entries(cs.encryption_kinds || {})) {
        aggSummary.encryption_kinds[k] = (aggSummary.encryption_kinds[k] || 0) + v;
      }
      if (!aggSummary.local_state_sample && cs.local_state_sample) aggSummary.local_state_sample = cs.local_state_sample;
      if (cs.inventory_truncated) aggSummary.inventory_truncated = true;
      aggProfiles.push(...(chunk.profiles || []));
      for (const row of (chunk.inventory || [])) {
        if (aggInventory.length < maxInv) aggInventory.push(row);
        else aggSummary.inventory_truncated = true;
      }
    }
    _bldPwdData = { summary: aggSummary, profiles: aggProfiles, inventory: aggInventory };
    const kinds = Object.entries(aggSummary.encryption_kinds).map(([k, v]) => `${k}: ${v}`).join("，");
    const ls = aggSummary.local_state_sample;
    const lsNote = ls ? ` Local State os_crypt: [${(ls.os_crypt_keys || []).join(", ") || "无"}].` : "";
    const stopNote = stopped ? "（已手动停止）" : "";
    $("bldPwdSummary").textContent = `已扫描 ${aggSummary.profiles_scanned} 个环境${stopNote}，其中 ${aggSummary.profiles_with_passwords} 个含密码，共 ${aggSummary.total_entries} 条（可离线解密 ${aggSummary.decryptable_entries} 条，不可离线解密 ${aggSummary.undecryptable_entries} 条）${kinds ? `；加密分布：${kinds}` : ""}。${lsNote}`;
    if ($("bldImportPwdBtn")) $("bldImportPwdBtn").hidden = !(aggSummary.decryptable_entries > 0);
    if ($("bldExportPwdCsvBtn")) $("bldExportPwdCsvBtn").hidden = !(aggInventory.length > 0);
    if ($("bldPwdRows")) {
      $("bldPwdRows").innerHTML = aggInventory.slice(0, 200).map((r) => `<tr>
        <td>${esc(r.profile_name)}</td>
        <td class="mono" style="font-size:11.5px">${esc(r.domain || r.site_url)}</td>
        <td class="mono" style="font-size:11.5px">${esc(r.username || "—")}</td>
        <td style="color:${r.decryptable ? "#16a34a" : "#d97706"}">${r.decryptable ? "可离线解密" : esc(r.encryption_kind)}</td>
      </tr>`).join("") + (aggInventory.length > 200 ? `<tr><td colspan="4" class="muted">仅预览前 200 条，共 ${aggInventory.length} 条，请导出 CSV 查看完整清单。</td></tr>` : "");
    }
    if ($("bldPwdTableWrap")) $("bldPwdTableWrap").hidden = aggInventory.length === 0;
  } catch (err) {
    toast(err.message || "扫描密码失败", true);
  } finally {
    btn.disabled = false;
    if (stopBtn) stopBtn.hidden = true;
  }
});
$("bldExportPwdCsvBtn")?.addEventListener("click", () => {
  const inv = _bldPwdData?.inventory || [];
  const rows = inv.map((r) => [r.profile_name, r.profile_id, r.domain, r.site_url, r.username, r.decryptable ? "可离线解密" : "需原浏览器导出", r.encryption_kind]);
  window.downloadBatchImportCsv("moltskin-password-inventory-no-secrets.csv", ["窗口名称", "环境ID", "域名", "网址", "用户名", "状态", "加密类型"], rows);
});
$("bldImportPwdBtn")?.addEventListener("click", async () => {
  if (!_bldMatched.length) return;
  const btn = $("bldImportPwdBtn");
  const stopBtn = $("bldPwdStopBtn");
  btn.disabled = true;
  _bldPwdStopFlag = false;
  if (stopBtn) stopBtn.hidden = false;
  try {
    const decPids = new Set((_bldPwdData?.profiles || []).filter((p) => p.decryptable > 0).map((p) => p.profile_id));
    const allItems = _bldMatched
      .filter((m) => decPids.size === 0 || decPids.has(m.profile_id))
      .map((m) => ({ profile_id: m.profile_id, profile_name: m.profile_name, source_dir: m.source_dir }));
    const chunkSize = 25;
    let created = 0, updated = 0, skipped = 0, undec = 0;
    let stopped = false;
    const baseText = ($("bldPwdSummary")?.textContent || "").replace(/\s*·\s*已导入保险箱.*$/, "");
    for (let i = 0; i < allItems.length; i += chunkSize) {
      if (_bldPwdStopFlag) { stopped = true; break; }
      const batch = allItems.slice(i, i + chunkSize);
      if ($("bldPwdSummary")) $("bldPwdSummary").textContent = `${baseText} · 正在导入密码 ${Math.min(i + batch.length, allItems.length)} / ${allItems.length}…`;
      const res = await api("/import-local-dir/passwords/import", { method: "POST", body: JSON.stringify({ items: batch }) });
      created += res.created || 0;
      updated += res.updated || 0;
      skipped += res.skipped || 0;
      undec += res.undecryptable_skipped || 0;
    }
    const stopNote = stopped ? "（已停止）" : "";
    toast(`密码保险箱导入完成${stopNote}：新增 ${created}，更新 ${updated}，跳过重复 ${skipped}，不可解密跳过 ${undec}`);
    if ($("bldPwdSummary")) $("bldPwdSummary").textContent = `${baseText} · 已导入保险箱${stopNote}：新增 ${created}，更新 ${updated}，跳过重复 ${skipped}，不可解密跳过 ${undec}。`;
  } catch (err) {
    toast(err.message || "导入密码失败", true);
  } finally {
    btn.disabled = false;
    if (stopBtn) stopBtn.hidden = true;
  }
});

$("bldScanExtBtn")?.addEventListener("click", async () => {
  if (!_bldMatched.length) return;
  const btn = $("bldScanExtBtn");
  btn.disabled = true;
  try {
    const items = _bldMatched.map((m) => ({ profile_id: m.profile_id, profile_name: m.profile_name, source_dir: m.source_dir }));
    const data = await api("/import-local-dir/extensions/scan", { method: "POST", body: JSON.stringify({ items }) });
    _bldExtData = data;
    const s = data.summary || {};
    const list = data.extensions || [];
    $("bldExtSummary").textContent = `已扫描 ${s.profiles_scanned || 0} 个环境，发现 ${s.unique_extensions || 0} 个独立扩展（已安装 ${s.already_installed_count || 0} 个，待安装 ${s.to_install_count || 0} 个）。`;
    if ($("bldExtRows")) {
      $("bldExtRows").innerHTML = list.map((ex, idx) => `<tr>
        <td style="text-align:center"><input type="checkbox" class="bld-ext-check" data-idx="${idx}" checked></td>
        <td>${esc(ex.display_name || ex.chrome_id)}</td>
        <td class="mono" style="font-size:11px">${esc(ex.chrome_id)}</td>
        <td>${ex.profile_count} 个</td>
        <td data-bld-ext-status="${esc(ex.chrome_id)}" style="color:${ex.already_installed ? "#16a34a" : "var(--muted)"}">${ex.already_installed ? "已安装(可补绑)" : "待安装"}</td>
      </tr>`).join("");
    }
    if ($("bldExtTableWrap")) $("bldExtTableWrap").hidden = list.length === 0;
    if ($("bldInstallExtBtn")) $("bldInstallExtBtn").hidden = list.length === 0;
    if ($("bldExtPanel")) $("bldExtPanel").hidden = false;
  } catch (err) {
    toast(err.message || "扫描扩展失败", true);
  } finally {
    btn.disabled = false;
  }
});
$("bldExtSelectAll")?.addEventListener("change", (e) => {
  document.querySelectorAll(".bld-ext-check").forEach((cb) => { cb.checked = e.target.checked; });
});
$("bldInstallExtBtn")?.addEventListener("click", async () => {
  const list = _bldExtData?.extensions || [];
  const chosen = [...document.querySelectorAll(".bld-ext-check:checked")].map((cb) => list[Number(cb.dataset.idx)]).filter(Boolean);
  if (!chosen.length) return toast("请至少勾选一个扩展", true);
  const btn = $("bldInstallExtBtn");
  btn.disabled = true;
  let ok = 0;
  let fail = 0;
  try {
    for (let i = 0; i < chosen.length; i += 1) {
      const ex = chosen[i];
      const cell = document.querySelector(`[data-bld-ext-status="${CSS.escape(ex.chrome_id)}"]`);
      if (cell) { cell.textContent = "处理中…"; cell.style.color = "var(--accent)"; }
      if ($("bldExtSummary")) $("bldExtSummary").textContent = `正在安装并绑定扩展 ${i + 1} / ${chosen.length}：${ex.display_name || ex.chrome_id}…`;
      try {
        await api("/extensions/from-store", {
          method: "POST",
          body: JSON.stringify({ source: ex.chrome_id, profile_ids: ex.profile_ids }),
        });
        ok += 1;
        if (cell) { cell.textContent = "已安装并绑定"; cell.style.color = "#16a34a"; }
      } catch (err) {
        fail += 1;
        if (cell) { cell.textContent = "失败"; cell.style.color = "#dc2626"; cell.title = err?.message || "安装失败"; }
      }
    }
    if ($("bldExtSummary")) $("bldExtSummary").textContent = `扩展批量处理完成：成功 ${ok} / ${chosen.length}，失败 ${fail}。`;
    toast(`扩展批量安装绑定完成：成功 ${ok}，失败 ${fail}`, fail > 0);
    if (typeof refresh === "function") await refresh({ silent: true });
  } finally {
    btn.disabled = false;
  }
});

