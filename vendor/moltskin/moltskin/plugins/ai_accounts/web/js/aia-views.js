/* ============================================================================
 * AI 多账号与额度工作台 — 视图渲染模块 (平台栏 / 账号列表 / 悬浮卡 / 舞台 / 详情抽屉)
 * ============================================================================ */
(function initAiAccountsViews() {
  "use strict";

  const ctx = window.__aia;
  const { aia, embed, QUICK_CREATE_PROVIDERS } = ctx;

  function renderPlatformRail() {
    const rail = $("aiaRail");
    if (!rail) return;
    const total = aia.allAccounts.length;
    const withAccounts = aia.providers.filter((p) => p.count > 0);
    const activeIds = new Set(withAccounts.map((p) => p.id));
    const quickOthers = QUICK_CREATE_PROVIDERS
      .map((id) => ctx.providerById(id))
      .filter((p) => p && !activeIds.has(p.id));

    const allBtn = `<button type="button" class="aia-rail-btn ${aia.activeProviderFilter === "all" ? "active" : ""}" data-aia-rail="all" title="全部 AI 平台 (${total})">
      <svg class="i" aria-hidden="true"><use href="#i-aia-overview"/></svg>
      ${total > 0 ? `<span class="aia-rail-cnt">${total > 99 ? "99+" : total}</span>` : ""}
    </button>`;

    const activeBtns = withAccounts.map((p) => `
      <button type="button" class="aia-rail-btn ${aia.activeProviderFilter === p.id ? "active" : ""}" data-aia-rail="${esc(p.id)}" title="${esc(p.name)} (${p.count} 个账号)">
        ${ctx.providerIcon({ provider_id: p.id, provider_color: p.color, provider_icon: p.icon })}
        <span class="aia-rail-cnt">${p.count > 99 ? "99+" : p.count}</span>
      </button>`).join("");

    const quickBtns = quickOthers.map((p) => `
      <button type="button" class="aia-rail-btn" data-aia-rail-add="${esc(p.id)}" title="快速添加 ${esc(p.name)} 账号" style="opacity:.62">
        ${ctx.providerIcon({ provider_id: p.id, provider_color: p.color, provider_icon: p.icon })}
      </button>`).join("");

    rail.innerHTML = [
      allBtn,
      activeBtns ? `<span class="aia-rail-sep" aria-hidden="true"></span>${activeBtns}` : "",
      quickBtns ? `<span class="aia-rail-sep" aria-hidden="true"></span>${quickBtns}` : "",
    ].join("");
  }

  function renderPoolBar() {
    const bar = $("aiaPoolBar");
    if (!bar) return;
    const running = aia.allAccounts.filter((x) => x.profile_status === "running").length;
    const limit = Number(aia.settings?.warm_pool_limit || 3);
    bar.hidden = running === 0;
    if (running > 0 && $("aiaPoolText")) {
      $("aiaPoolText").textContent = `热驻留 ${running}/${limit} · 秒切就绪`;
    }
  }

  function renderAccountList() {
    const host = $("aiaAccountGroups");
    const focused = host.contains(document.activeElement) && document.activeElement.dataset.aiaAccount;
    hideHoverCard();
    $("aiaCount").textContent = String(aia.accounts.length);
    $("aiaSortQuotaBtn").setAttribute("aria-pressed", String(aia.sortByQuota));
    $("aiaSortQuotaBtn").querySelector("span").textContent = aia.sortByQuota ? "恢复默认" : "额度排序";
    const listHtml = ctx.visibleAccounts().map((acc) => {
      const active = acc.id === aia.activeAccountId;
      const left = ctx.remaining(acc);
      const state = ctx.accountStatusText(acc);
      const label = acc.exhausted
        ? "已用尽"
        : left === null
          ? (acc.auth_state === "unknown" && !acc.cookie_count ? "待登录" : "待同步")
          : `剩 ${left}%`;
      const title = `${acc.provider_short} · ${acc.display_name}`;
      const isRunning = acc.profile_status === "running";
      const flag = isRunning ? "运行中" : "";
      const alert = state.tone === "err" || acc.cooldown_remaining_secs > 0;
      const tag = alert && state.text !== label ? state.text : flag;
      const shortReset = String(acc.reset_text || "")
        .replace(/^Weekly limit resets on\s+/i, "")
        .replace(/^Resets\s+/i, "")
        .replace(/\s*重置$/, "")
        .trim();
      const rowHint = aia.stageView === "dock"
        ? "点击秒切右侧真窗 · 再次点击对齐窗口"
        : "双击进入贴合真窗";
      return `<button type="button" class="aia-row ${active ? "active" : ""}" data-aia-account="${esc(acc.id)}" aria-pressed="${active}" title="${esc(title)}（${rowHint}）">
        <span class="aia-brand-wrap">
          ${ctx.providerIcon(acc)}
          ${isRunning ? '<i class="aia-live-dot" title="后台热驻留 · 秒切就绪"></i>' : ""}
        </span>
        <span class="aia-row-main">
          <span class="aia-row-top">
            <strong data-no-i18n>${esc(title)}</strong>
            ${acc.pinned ? '<svg class="i"><use href="#i-pin"/></svg>' : ""}
            ${tag ? `<small class="${alert ? state.tone : "ok"}">${esc(tag)}</small>` : ""}
            ${active ? '<svg class="i"><use href="#i-check"/></svg>' : ""}
          </span>
          <span class="aia-row-quota ${ctx.quotaTone(left)}">
            <span class="aia-mini-bar"><span style="width:${left ?? 0}%"></span></span>
            <span>${esc(label)}</span>
            ${shortReset ? `<span class="aia-row-reset" title="${esc(acc.reset_text)}">${esc(shortReset)}</span>` : ""}
          </span>
        </span>
      </button>`;
    }).join("");
    if (host.dataset.sig !== listHtml) {
      host.dataset.sig = listHtml;
      host.innerHTML = listHtml;
      if (focused) Array.from(host.children).find((el) => el.dataset.aiaAccount === focused)?.focus({ preventScroll: true });
    }
  }

  /* ---------------- Hover Quota Detail Card ---------------- */
  function showHoverCard(rowEl, accountId) {
    const card = $("aiaHoverCard");
    if (!card) return;
    const acc = aia.accounts.find((x) => x.id === accountId);
    if (!acc) return;
    const d = acc.quota_detail;
    const st = ctx.accountStatusText(acc);
    const used = d?.plan_used_percent ?? acc.quota_used_percent;
    const tone = ctx.quotaTone(Number.isFinite(used) ? 100 - used : null);

    let quotaHtml = "";
    if (d) {
      const pct = typeof d.plan_used_percent === "number" ? Math.max(0, Math.min(100, d.plan_used_percent)) : null;
      quotaHtml = `<div class="aia-qbar-wrap">
        <div class="aia-qbar-top"><strong>${esc(d.plan_label || "套餐额度")}</strong><span>${esc(d.plan_value || "")}</span></div>
        ${pct !== null ? `<div class="aia-qbar-track"><div class="aia-qbar-fill ${tone}" style="width:${pct}%"></div></div>` : ""}
        ${d.plan_subtext ? `<div class="aia-qbar-foot"><span>${esc(d.plan_subtext)}</span></div>` : ""}
      </div>`;
      if (d.extra_label || d.extra_value) {
        const ep = typeof d.extra_used_percent === "number" ? Math.max(0, Math.min(100, d.extra_used_percent)) : null;
        quotaHtml += `<div class="aia-qbar-wrap" style="padding-top:4px;border-top:1px solid var(--border-soft)">
          <div class="aia-qbar-top"><span>${esc(d.extra_label || "额外额度")}</span><span>${esc(d.extra_value || "")}</span></div>
          ${ep !== null ? `<div class="aia-qbar-track"><div class="aia-qbar-fill" style="width:${ep}%"></div></div>` : ""}
          ${d.extra_subtext ? `<div class="aia-qbar-foot"><span>${esc(d.extra_subtext)}</span></div>` : ""}
        </div>`;
      }
    } else {
      quotaHtml = `<div class="aia-kv"><span class="aia-kv-k">额度</span><span class="aia-kv-v">${esc(acc.quota_text || "点击「刷新额度」同步")}</span></div>`;
    }

    card.innerHTML = `
      <div class="aia-card-head">
        <strong data-no-i18n class="aia-card-title">${esc(acc.display_name)}</strong>
        <span class="aia-plat-pill">${esc(acc.provider_short)}</span>
      </div>
      <div class="aia-kv"><span class="aia-kv-k">状态</span><span class="aia-kv-v ${st.tone}">${esc(st.text)}</span></div>
      ${quotaHtml}
      <div class="aia-kv"><span class="aia-kv-k">Cookie</span><span class="aia-kv-v">${esc(acc.cookie_expiry?.short || "—")}</span></div>
      <div class="aia-kv"><span class="aia-kv-k">代理</span><span class="aia-kv-v">${esc(acc.proxy_name || acc.proxy_exit_ip || "直连网络")}</span></div>
    `;
    card.hidden = false;
    const r = rowEl.getBoundingClientRect();
    const preferred = document.dir === "rtl" ? r.left - card.offsetWidth - 10 : r.right + 10;
    const left = Math.max(12, Math.min(window.innerWidth - card.offsetWidth - 12, preferred));
    const top = Math.max(10, Math.min(window.innerHeight - card.offsetHeight - 10, r.top));
    card.style.left = `${left}px`;
    card.style.top = `${top}px`;
  }

  let hoverTimer;
  function hideHoverCard() {
    clearTimeout(hoverTimer);
    const card = $("aiaHoverCard");
    if (card) card.hidden = true;
  }

  function scheduleHoverCard(rowEl, accountId, delayMs = 500) {
    hideHoverCard();
    hoverTimer = setTimeout(() => showHoverCard(rowEl, accountId), delayMs);
  }

  function syncViewToggleUi() {
    const seg = $("aiaViewSeg");
    if (!seg) return;
    seg.querySelectorAll("[data-aia-view]").forEach((btn) => {
      const act = btn.dataset.aiaView === aia.stageView;
      btn.classList.toggle("active", act);
      btn.setAttribute("aria-selected", String(act));
    });
    $("aiaStageCol")?.classList.toggle("is-web-view", aia.stageView === "web");
  }

  function renderStageHeaderAndBody() {
    const acc = ctx.getActiveAccount();
    const inWebView = !!acc && aia.pageOpen && (aia.stageView === "web" || acc.id === aia.embedAccountId);
    const liveReady = inWebView && acc.profile_status === "running" && acc.id === aia.embedAccountId;
    syncViewToggleUi();
    $("aiaStageHead").hidden = !acc;
    $("aiaStagePlaceholder").hidden = inWebView;
    $("aiaEmbedChrome").hidden = !inWebView;
    $("aiaEmbedCanvasWrap").hidden = !inWebView;
    $("aiaDashboard").hidden = !acc || inWebView;
    $("aiaEmpty").hidden = !!acc;
    if (!inWebView) ctx.teardownEmbedStream();
    if (!acc) {
      const filtered = Boolean(aia.searchQuery || aia.activeProviderFilter !== "all");
      const emptyEl = $("aiaEmpty");
      if (filtered) {
        emptyEl.classList.remove("has-quick");
        emptyEl.innerHTML = `<svg class="i"><use href="#i-ai-hub"/></svg>
          <h2>未找到匹配的账号</h2>
          <button type="button" class="btn" data-aia-clear>清除筛选</button>`;
      } else {
        const quickList = QUICK_CREATE_PROVIDERS.map((id) => ctx.providerById(id)).filter(Boolean);
        const quickHtml = quickList.length
          ? `<div class="aia-quick-grid">${quickList.map((p) => `
              <button type="button" class="aia-quick-tile" data-aia-quick-prov="${esc(p.id)}">
                ${ctx.providerIcon({ provider_id: p.id, provider_color: p.color, provider_icon: p.icon })}
                <span class="aia-quick-name" data-no-i18n>${esc(p.short_name)}</span>
                <svg class="i" aria-hidden="true"><use href="#i-plus"/></svg>
              </button>`).join("")}</div>`
          : "";
        emptyEl.classList.toggle("has-quick", Boolean(quickHtml));
        emptyEl.innerHTML = `<svg class="i"><use href="#i-ai-hub"/></svg>
          <h2>暂无账号</h2>
          <p class="aia-empty-sub">优先选择同平台剩余额度最多的可用账号</p>
          ${quickHtml}
          <div class="aia-empty-actions">
            <button type="button" class="btn primary" data-aia-empty-add>添加账号</button>
            <button type="button" class="aia-tool" data-aia-empty-discover><svg class="i"><use href="#i-import"/></svg>导入已有窗</button>
            <button type="button" class="aia-tool" data-aia-empty-custom><svg class="i"><use href="#i-globe"/></svg>自定义站点</button>
          </div>`;
      }
      return;
    }

    const left = ctx.remaining(acc);
    const label = acc.quota_window_label;
    const plan = label && label !== acc.provider_short ? `${acc.provider_short} · ${label}` : acc.provider_short;
    const status = ctx.accountStatusText(acc);
    const identityEl = $("aiaIdentity");
    const idSig = `${acc.id}|${acc.provider_id}|${acc.display_name}|${plan}`;
    if (identityEl.dataset.sig !== idSig) {
      identityEl.dataset.sig = idSig;
      identityEl.innerHTML = `${ctx.providerIcon(acc)}<div><strong data-no-i18n title="${esc(acc.display_name)}">${esc(acc.display_name)}</strong>
        <span title="${esc(plan)}">${esc(plan)}</span></div>`;
    }
    $("aiaStatus").className = status.tone;
    $("aiaStatus").textContent = inWebView && left !== null
      ? `${status.text} · 剩 ${left}%`
      : status.text;
    $("aiaStageRefreshQuotaBtn").disabled = aia.refreshing.has(acc.id);
    if (inWebView) {
      if (aia.busyIds.has(acc.id)) return;
      if (liveReady) {
        if (embed.profileId !== acc.profile_id || embed.ws?.readyState > WebSocket.OPEN) {
          ctx.connectEmbedStream(acc);
        }
      } else {
        ctx.activateAccountForEmbed(acc);
      }
      return;
    }

    const ring = $("aiaRing");
    ring.setAttribute("stroke-dasharray", `${left ?? 0} 100`);
    ring.style.opacity = left ? "1" : "0";
    ring.setAttribute("class", ctx.quotaTone(left));
    $("aiaRemainingPct").innerHTML = left === null ? "—" : `${left}<small>%</small>`;
    $("aiaUsageLabel").textContent = left === null ? "额度信息" : "已用额度";
    $("aiaUsed").textContent = left === null
      ? acc.quota_detail?.plan_value || acc.quota_text || (acc.auth_state === "unknown" && !acc.cookie_count ? "请先打开网页登录" : "待同步")
      : `${100 - left}%`;
    $("aiaReset").textContent = acc.reset_text?.replace(/\s*重置$/, "") || "未提供";
    $("aiaExpiry").textContent = acc.cookie_expiry?.short?.replace(/^Cookie\s*/, "") || "未提供";
    const notice = $("aiaQuotaNotice");
    notice.hidden = !(acc.last_error && left !== null);
    notice.textContent = "仅显示上次同步的额度";
    $("aiaDashboard").querySelectorAll("[data-aia-launch-mode]").forEach((btn) => {
      btn.disabled = aia.busyIds.has(acc.id);
    });
    $("aiaDashboard").querySelector("[data-aia-stop-active]").hidden = acc.profile_status !== "running";
  }

  /* ---------------- Right Details Panel ("详细信息") ---------------- */
  function renderDetailDrawer() {
    const body = $("aiaDetailBody");
    if (!body) return;
    const acc = ctx.getActiveAccount();
    if (!acc) return;

    const st = ctx.accountStatusText(acc);
    const ce = acc.cookie_expiry || { tone: "none", short: "未检测到 Cookie" };
    const ceTone = ce.tone === "expired" || ce.tone === "critical" ? "err" : (ce.tone === "warn" ? "warn" : (ce.tone === "normal" ? "ok" : ""));
    const d = acc.quota_detail;
    const usedPct = d?.plan_used_percent ?? acc.quota_used_percent;
    const tone = ctx.quotaTone(Number.isFinite(usedPct) ? 100 - usedPct : null);

    let quotaCardInner = "";
    if (d) {
      const fillW = typeof d.plan_used_percent === "number" ? Math.max(0, Math.min(100, d.plan_used_percent)) : 0;
      const pctText = d.plan_value || (typeof d.plan_used_percent === "number" ? `已用 ${d.plan_used_percent}%` : "—");
      quotaCardInner = `
        <div class="aia-qbar-wrap">
          <div class="aia-qbar-top">
            <strong>${esc(d.plan_label || "套餐额度")}</strong>
            <span class="aia-kv-v ${tone}">${esc(pctText)}</span>
          </div>
          ${typeof d.plan_used_percent === "number" ? `<div class="aia-qbar-track"><div class="aia-qbar-fill ${tone}" style="width:${fillW}%"></div></div>` : ""}
          <div class="aia-qbar-foot">
            <span>${esc(d.plan_subtext || "—")}</span>
            ${typeof d.extra_used_percent !== "number" && (d.extra_label || d.extra_value) ? `<span>${esc([d.extra_label, d.extra_value].filter(Boolean).join(" "))}</span>` : ""}
          </div>
        </div>`;
      if (typeof d.extra_used_percent === "number") {
        const ew = Math.max(0, Math.min(100, d.extra_used_percent));
        quotaCardInner += `
          <div class="aia-qbar-wrap" style="padding-top:6px;border-top:1px solid var(--border-soft)">
            <div class="aia-qbar-top">
              <span>${esc(d.extra_label || "额外额度")}</span>
              <span>${esc(d.extra_value || `${ew}%`)}</span>
            </div>
            <div class="aia-qbar-track"><div class="aia-qbar-fill ${ctx.quotaTone(100 - ew)}" style="width:${ew}%"></div></div>
            ${d.extra_subtext ? `<div class="aia-qbar-foot"><span>${esc(d.extra_subtext)}</span></div>` : ""}
          </div>`;
      }
    } else {
      quotaCardInner = `<div class="aia-kv"><span class="aia-kv-k">当前额度</span><span class="aia-kv-v">${esc(acc.quota_text || "尚未检测，点击下方刷新")}</span></div>`;
    }
    if (acc.last_error) {
      quotaCardInner += `<div style="font-size:11px;color:var(--warn)">${esc(acc.last_error)}</div>`;
    }

    const proxyText = acc.proxy_id
      ? [flagOf(acc.proxy_country), acc.proxy_name || acc.proxy_exit_ip, acc.proxy_latency != null ? `${acc.proxy_latency}ms` : ""].filter(Boolean).join(" · ")
      : "直连网络";
    const tzText = acc.browser_timezone || "跟随系统";
    const fpText = acc.fp_mode === "isolated_persona" ? "微噪隔离 · 防关联" : "纯净真机 · 防降智";
    const modeLabel = aia.stageMode === "dock" ? "贴合真窗" : (aia.stageMode === "embed" ? "投影内嵌" : "独立窗口");
    const isCooling = acc.cooldown_remaining_secs > 0;

    body.innerHTML = `
      <div class="aia-card">
        <div class="aia-detail-hero">
          ${ctx.providerIcon(acc)}
          <div class="aia-detail-hero-info">
            <div data-no-i18n class="aia-detail-hero-name" title="${esc(acc.display_name)}">${esc(acc.display_name)}</div>
            <div class="aia-detail-hero-sub">
              <span>${esc(acc.provider_short)}</span>
              <span>·</span>
              <span class="${st.tone ? `aia-kv-v ${st.tone}` : ""}" title="${esc(st.text)}">${esc(st.text)}</span>
            </div>
          </div>
          <button type="button" class="aia-pin-btn ${acc.pinned ? "pinned" : ""}" data-aia-act="pin" title="${acc.pinned ? "取消置顶该账号" : "置顶该账号"}">
            <svg class="i"><use href="#i-pin"/></svg>
          </button>
        </div>
        <div class="aia-kv-list">
          <div class="aia-kv"><span class="aia-kv-k">运行模式</span><span class="aia-kv-v">${esc(modeLabel)}</span></div>
          <div class="aia-kv"><span class="aia-kv-k">Cookie</span><span class="aia-kv-v ${ceTone}">${esc(ce.short)}</span></div>
        </div>
      </div>

      <div class="aia-sec-head">
        <span class="aia-sec-title">额度与套餐</span>
        <button type="button" class="aia-sec-mini-btn" data-aia-act="refresh-quota" title="刷新额度">
          <svg class="i"><use href="#i-refresh"/></svg><span>刷新额度</span>
        </button>
      </div>
      <div class="aia-card">
        ${quotaCardInner}
        <div class="aia-kv" style="border-top:1px solid var(--border-soft);padding-top:7px"><span class="aia-kv-k">最近同步</span><span class="aia-kv-v">${esc(acc.last_sync_at ? relTime(acc.last_sync_at) : "未同步")}</span></div>
      </div>

      <div class="aia-sec-head"><span class="aia-sec-title">网络与环境隔离</span></div>
      <div class="aia-card">
        <div class="aia-kv-list">
          <div class="aia-kv"><span class="aia-kv-k">代理路由</span><span class="aia-kv-v" title="${esc(proxyText)}">${esc(proxyText)}</span></div>
          <div class="aia-kv"><span class="aia-kv-k">伪装时区</span><span class="aia-kv-v">${esc(tzText)}</span></div>
          <div class="aia-kv"><span class="aia-kv-k">指纹画像</span><span class="aia-kv-v">${esc(fpText)}</span></div>
          <div class="aia-kv"><span class="aia-kv-k">WebRTC</span><span class="aia-kv-v ${acc.webrtc_policy === "proxy" || acc.webrtc_policy === "disabled" || acc.webrtc_policy === "forward" ? "ok" : "warn"}">${acc.webrtc_policy === "proxy" ? "仅走代理" : (acc.webrtc_policy === "disabled" ? "已禁用" : (acc.webrtc_policy === "forward" ? "转发" : (acc.webrtc_policy === "local" ? "本地真实" : "标准")))}</span></div>
        </div>
      </div>

      <div class="aia-sec-head"><span class="aia-sec-title">快捷操作</span></div>
      <div class="aia-action-grid">
        <button type="button" class="aia-act-tile" data-aia-act="edit" title="编辑名称 / 代理 / Cookie">
          <svg class="i"><use href="#i-edit"/></svg><span>编辑配置</span>
        </button>
        <button type="button" class="aia-act-tile" data-aia-act="copy-cookie" title="复制 Cookie">
          <svg class="i"><use href="#i-copy"/></svg><span>复制 Cookie</span>
        </button>
        <button type="button" class="aia-act-tile" data-aia-act="toggle-mode" title="贴合真窗无缝打开">
          <svg class="i"><use href="#i-columns"/></svg><span>贴合真窗</span>
        </button>
        <button type="button" class="aia-act-tile" data-aia-act="reload-page" title="刷新账号页面">
          <svg class="i"><use href="#i-refresh"/></svg><span>刷新页面</span>
        </button>
        <button type="button" class="aia-act-tile ${isCooling ? "active-warn" : ""}" data-aia-act="cooldown" title="${isCooling ? "解除限流冷却" : "标记冷却（15 分钟）"}">
          <svg class="i"><use href="#i-clock"/></svg><span>${isCooling ? "解除冷却" : "冷却 15m"}</span>
        </button>
        <button type="button" class="aia-act-tile" data-aia-act="refresh-quota" title="刷新额度与状态">
          <svg class="i"><use href="#i-bolt"/></svg><span>刷新额度</span>
        </button>
      </div>
      <div class="aia-danger-pair">
        <button type="button" class="aia-act-tile subtle-warn" data-aia-act="clear-session" title="清理会话并重登">
          <svg class="i"><use href="#i-cookie"/></svg><span>清理重登</span>
        </button>
        <button type="button" class="aia-act-tile danger" data-aia-act="remove" title="移除该账号">
          <svg class="i"><use href="#i-trash"/></svg><span>移除账号</span>
        </button>
      </div>
    `;
  }

  Object.assign(ctx, {
    renderPlatformRail,
    renderPoolBar,
    renderAccountList,
    showHoverCard,
    hideHoverCard,
    scheduleHoverCard,
    syncViewToggleUi,
    renderStageHeaderAndBody,
    renderDetailDrawer,
  });
})();
