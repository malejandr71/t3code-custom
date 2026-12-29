/* ============================================================================
 * AI 多账号与额度工作台 — 状态与基础工具模块 (Zero-Build, Strict CSP-Safe)
 * ============================================================================ */
(function initAiAccountsState() {
  "use strict";

  const EXT_API = "/ext/ai-accounts";

  const aia = {
    providers: [],
    accounts: [],
    allAccounts: [],
    stats: { total: 0, running: 0, authenticated: 0, healthy: 0, exhausted: 0, alerts: 0 },
    settings: { sync_interval_mins: 0, default_run_mode: "web", auto_launch_on_smart_switch: false, warm_pool_limit: 3 },
    activeProviderFilter: "all",
    searchQuery: "",
    activeAccountId: localStorage.getItem("moltskin.aia.activeId") || "",
    stageMode: localStorage.getItem("moltskin.aia.stageMode") || "dock", // dock | embed | window
    stageView: localStorage.getItem("moltskin.aia.stageView") === "web" ? "web" : "quota", // dock | web | quota
    detailOpen: false,
    sortByQuota: false,
    embedAccountId: "",
    activateSeq: 0,
    refreshing: new Set(),
    addTab: "new",
    pageOpen: false,
    restoredAgentDock: false,
    busyIds: new Set(),
  };

  /* ---- Side-by-Side Docked True Chromium 159 Workspace State ---- */
  const dock = {
    active: false,
    savedBounds: null,
    panelBounds: null,
    watchTimer: null,
    resizeTimer: null,
    lastWatchKey: "",
  };

  /* ---- Embedded Live Chromium Viewport State (reuses Moltskin binary WS bridge) ---- */
  const embed = {
    profileId: "",
    lastStreamProfileId: "",
    targetId: "",
    ws: null,
    connectSeq: 0,
    connectedAt: 0,
    reconnectTimer: null,
    resizeTimer: null,
    resizeObserver: null,
    lastFitW: 0,
    lastFitH: 0,
    decoding: false,
    latestBuf: null,
    deviceWidth: 1280,
    deviceHeight: 800,
    pendingMove: null,
    moveRaf: 0,
    wheelAcc: null,
    wheelRaf: 0,
    composing: false,
    frameCache: new Map(), // accountId -> ImageBitmap (0ms instant switch preview)
    touchedProfiles: new Set(), // relays to release cleanly when leaving AI Accounts page
    decoder: new TextDecoder("utf-8"),
  };

  const PROVIDER_UI_ORDER = [
    "chatgpt", "claude", "gemini", "muse", "cue", "hark",
    "deepseek", "grok", "xiaodou", "perplexity", "instinct",
  ];
  const QUICK_CREATE_PROVIDERS = [
    "chatgpt", "claude", "gemini",
    "muse", "cue", "hark",
    "deepseek", "grok", "xiaodou",
  ];

  const ctx = (window.__aia = {
    EXT_API,
    aia,
    dock,
    embed,
    PROVIDER_UI_ORDER,
    QUICK_CREATE_PROVIDERS,
  });

  function sortProvidersForUi(list) {
    return [...(list || [])].sort((a, b) => {
      if (Boolean(a.is_custom) !== Boolean(b.is_custom)) return a.is_custom ? 1 : -1;
      const ra = PROVIDER_UI_ORDER.indexOf(a.id || a.provider_id);
      const rb = PROVIDER_UI_ORDER.indexOf(b.id || b.provider_id);
      const ka = ra >= 0 ? ra : PROVIDER_UI_ORDER.length + 1;
      const kb = rb >= 0 ? rb : PROVIDER_UI_ORDER.length + 1;
      if (ka !== kb) return ka - kb;
      return String(a.name || "").localeCompare(String(b.name || ""));
    });
  }

  function providerById(pid) {
    return aia.providers.find((p) => p.id === pid) || null;
  }

  function getActiveAccount() {
    return aia.accounts.find((x) => x.id === aia.activeAccountId) || null;
  }

  function iconHref(iconName) {
    if (!iconName) return "#i-ai-custom";
    if (iconName.startsWith("b-")) return `#${iconName}`;
    return `#i-${iconName}`;
  }

  function quotaTone(left) {
    if (!Number.isFinite(left)) return "";
    if (left <= 0) return "err";
    return left < 20 ? "warn" : "ok";
  }

  function remaining(acc) {
    const pct = acc.quota_remaining_percent;
    return Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : null;
  }

  function accountStatusText(acc) {
    if (acc.auth_state === "logged_out" || (acc.auth_state === "authenticated" && acc.cookie_expiry?.expired)) {
      return { text: "登录已失效", tone: "err" };
    }
    if (acc.auth_state === "error" || acc.last_error) return { text: "同步失败", tone: "err" };
    if (acc.cooldown_remaining_secs > 0) return { text: "冷却中", tone: "warn" };
    if (acc.exhausted) return { text: "已用尽", tone: "err" };
    if (acc.auth_state !== "authenticated") {
      return { text: Number(acc.cookie_count || 0) > 0 ? "待同步" : "待登录", tone: "" };
    }
    const left = remaining(acc);
    if (left === 0 && acc.has_extra_quota) return { text: "额外额度可用", tone: "ok" };
    if (quotaTone(left) === "warn") return { text: "额度偏低", tone: "warn" };
    return { text: "在线可用", tone: "ok" };
  }

  function setDetails(open) {
    aia.detailOpen = open;
    $("aiaShell").classList.toggle("detail-closed", !open);
    $("aiaDetailCol").hidden = !open;
    $("aiaToggleDetailBtn").setAttribute("aria-expanded", String(open));
    if (open) {
      ctx.hideHoverCard();
      ctx.renderDetailDrawer();
      $("aiaDetailCloseBtn").focus();
    }
  }

  function providerIcon(acc) {
    if (acc.provider_id === "xiaodou" || acc.provider_id === "doubao") {
      return `<span class="aia-brand aia-brand-img"><img src="/assets/brands/doubao.png" alt=""></span>`;
    }
    const color = ["chatgpt", "grok", "hark"].includes(acc.provider_id) ? "var(--text)" : acc.provider_color;
    return `<span class="aia-brand" style="color:${esc(color)}">
      <svg aria-hidden="true"><use href="${esc(iconHref(acc.provider_icon))}"/></svg>
    </span>`;
  }

  function visibleAccounts() {
    if (!aia.sortByQuota) return aia.accounts;
    return [...aia.accounts].sort((a, b) => (remaining(b) ?? -1) - (remaining(a) ?? -1));
  }

  function clearFilters() {
    aia.activeProviderFilter = "all";
    aia.searchQuery = "";
    $("aiaSearchInput").value = "";
    $("aiaProviderFilter").value = "all";
  }

  // The state endpoint already returns all accounts. Filter immediately so
  // an earlier search cannot undo a subsequent account switch.
  function applyFilters() {
    const query = aia.searchQuery.trim().toLowerCase();
    aia.accounts = aia.allAccounts.filter((acc) => {
      if (aia.activeProviderFilter !== "all" && acc.provider_id !== aia.activeProviderFilter) return false;
      return !query || [acc.display_name, acc.email, acc.profile_name, acc.provider_name,
        acc.provider_short, acc.proxy_name, acc.proxy_exit_ip, acc.proxy_country]
        .some((value) => value?.toLowerCase().includes(query));
    });
    const previousId = aia.activeAccountId;
    if (!getActiveAccount()) {
      aia.activeAccountId = visibleAccounts()[0]?.id || "";
      aia.embedAccountId = "";
      setDetails(false);
    }
    if (dock.active && aia.activeAccountId && previousId !== aia.activeAccountId) {
      ctx.dockActiveAccount(getActiveAccount());
    }
    ctx.renderPlatformRail();
    ctx.renderPoolBar();
    ctx.renderAccountList();
    ctx.renderStageHeaderAndBody();
    if (aia.detailOpen) ctx.renderDetailDrawer();
  }

  let loadVersion = 0;
  async function loadState({ silent = false } = {}) {
    const version = ++loadVersion;
    try {
      const data = await api(`${EXT_API}/state`);
      if (version !== loadVersion) return;
      aia.providers = sortProvidersForUi(data.providers || []);
      // Keep the platform rail stable while surfacing new accounts across all providers.
      aia.allAccounts = (data.accounts || []).sort((a, b) =>
        Number(b.pinned) - Number(a.pinned) || String(b.created_at).localeCompare(String(a.created_at)));
      aia.stats = data.stats;
      aia.settings = data.settings;
      setNavBadge("navAiAccountsCount", aia.stats.total);
      const badge = $("aiaOverviewAlertBadge");
      badge.hidden = !aia.stats.alerts;
      badge.textContent = aia.stats.alerts > 99 ? "99+" : String(aia.stats.alerts);

      const filter = $("aiaProviderFilter");
      filter.options.length = 1;
      for (const p of aia.providers) {
        if (p.count || p.id === aia.activeProviderFilter) filter.add(new Option(p.short_name, p.id));
      }
      filter.value = aia.activeProviderFilter;
      applyFilters();
    } catch (err) {
      if (!silent && version === loadVersion) toast(err.message, true);
    }
  }

  Object.assign(ctx, {
    sortProvidersForUi,
    providerById,
    getActiveAccount,
    iconHref,
    quotaTone,
    remaining,
    accountStatusText,
    setDetails,
    providerIcon,
    visibleAccounts,
    clearFilters,
    applyFilters,
    loadState,
  });
})();
