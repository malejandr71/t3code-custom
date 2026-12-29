/* ============================================================================
 * AI 多账号与额度工作台插件前端控制器 — 动作调度、事件绑定与页面钩子入口
 * (Zero-Build, Strict CSP-Safe; loaded after aia-state / aia-views / aia-embed / aia-dock / aia-modals)
 * ============================================================================ */
(function initAiAccountsPlugin() {
  "use strict";

  const ctx = window.__aia;
  const { EXT_API, aia, dock, embed } = ctx;

  /* ---------------- Actions ---------------- */
  async function setStageView(view) {
    if (view === "dock") {
      await ctx.enterDockMode();
      return;
    }
    const next = view === "web" ? "web" : "quota";
    if (dock.active) {
      await ctx.exitDockMode({ restoreWindow: true, nextView: next });
    }
    aia.stageView = next;
    localStorage.setItem("moltskin.aia.stageView", next);
    if (next === "quota") {
      aia.embedAccountId = "";
      ctx.teardownEmbedStream({ releaseIdleRelay: true });
      ctx.renderStageHeaderAndBody();
    } else {
      ctx.renderStageHeaderAndBody();
    }
  }

  async function activateAccountForEmbed(acc) {
    if (!acc || !aia.pageOpen) return;
    if (aia.embedAccountId === acc.id && embed.profileId === acc.profile_id && embed.ws?.readyState <= WebSocket.OPEN) return;
    if (embed.profileId) ctx.teardownEmbedStream();
    const seq = ++aia.activateSeq;
    aia.stageView = "web";
    localStorage.setItem("moltskin.aia.stageView", "web");
    aia.stageMode = "embed";
    localStorage.setItem("moltskin.aia.stageMode", "embed");
    aia.embedAccountId = acc.id;
    ctx.syncViewToggleUi();

    // Paint cached preview immediately (0ms perceived switch) while activating & connecting WS
    const overlay = $("aiaEmbedOverlay");
    const hadCached = ctx.paintCachedFrame(acc.id);
    if (!hadCached) {
      $("aiaEmbedCanvas").width = 0;
    }
    if (overlay) {
      overlay.hidden = false;
      overlay.classList.toggle("subtle", hadCached);
      $("aiaEmbedOverlayText").textContent = acc.profile_status === "running"
        ? (hadCached ? "秒切同步实时画面…" : "正在接管已驻留的隔离视口…")
        : `正在热启动 ${acc.display_name} 的反检测隔离会话…`;
    }
    ctx.setEmbedStatus(acc.profile_status === "running" ? "秒切中…" : "启动中…", false);

    aia.busyIds.add(acc.id);
    try {
      const res = await api(`${EXT_API}/accounts/${encodeURIComponent(acc.id)}/activate`, {
        method: "POST",
        body: "{}",
      });
      if (seq !== aia.activateSeq || !aia.pageOpen || aia.activeAccountId !== acc.id || aia.stageView !== "web") {
        return;
      }
      const updatedAcc = res?.account;
      if (updatedAcc) {
        const row = aia.allAccounts.find((x) => x.id === updatedAcc.id);
        if (row) Object.assign(row, updatedAcc);
      }
      if (Array.isArray(res?.evicted) && res.evicted.length) {
        const names = res.evicted.map((x) => x.display_name).join("、");
        for (const ev of res.evicted) {
          const r = aia.allAccounts.find((x) => x.id === ev.account_id);
          if (r) r.profile_status = "ready";
        }
        toast(`已自动休眠旧后台号（${names}）以遵守热池上限 ${res.warm_pool_limit || 3}`);
      }
      ctx.renderPoolBar();
      ctx.renderAccountList();
      await ctx.connectEmbedStream(acc, res?.launched);
      if (typeof refresh === "function") refresh({ silent: true, background: true }).catch(() => {});
    } catch (err) {
      if (seq !== aia.activateSeq) return;
      ctx.setEmbedStatus("启动失败", false);
      if (overlay) overlay.classList.remove("subtle");
      if ($("aiaEmbedOverlayText")) $("aiaEmbedOverlayText").textContent = err.message || "无法启动隔离会话";
      toast(err.message, true);
    } finally {
      aia.busyIds.delete(acc.id);
    }
  }

  async function releaseWarmPool() {
    const btn = $("aiaReleasePoolBtn");
    if (btn) btn.disabled = true;
    try {
      ctx.teardownEmbedStream({ releaseIdleRelay: true });
      aia.embedAccountId = "";
      if (dock.active) {
        await ctx.exitDockMode({ restoreWindow: true, nextView: "quota" });
      } else if (aia.stageView === "web") {
        aia.stageView = "quota";
        localStorage.setItem("moltskin.aia.stageView", "quota");
      }
      const res = await api(`${EXT_API}/warm-pool/release`, { method: "POST", body: "{}" });
      ctx.clearFrameCache();
      toast(res?.released ? `已释放 ${res.released} 个后台热驻留账号并持久化 Cookie` : "当前没有运行中的后台账号");
      await ctx.loadState({ silent: true });
      if (typeof refresh === "function") refresh({ silent: true, background: true }).catch(() => {});
    } catch (err) {
      toast(err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function selectAccount(accountId, { forceWeb = false, forceDock = false } = {}) {
    if (!accountId) return;
    if (forceWeb) {
      if (dock.active) await ctx.exitDockMode({ restoreWindow: true, nextView: "web" });
      aia.stageView = "web";
      localStorage.setItem("moltskin.aia.stageView", "web");
    }
    const changed = accountId !== aia.activeAccountId;
    if (changed && aia.stageView !== "web" && aia.stageView !== "dock") {
      aia.embedAccountId = "";
      ctx.setDetails(false);
    }
    aia.activeAccountId = accountId;
    localStorage.setItem("moltskin.aia.activeId", accountId);
    // A smart switch or an overview alert can target an account outside the current search.
    if (!ctx.getActiveAccount()) {
      ctx.clearFilters();
      if (aia.allAccounts.some((a) => a.id === accountId)) ctx.applyFilters();
      else await ctx.loadState();
    } else {
      ctx.renderAccountList();
      ctx.renderStageHeaderAndBody();
      if (aia.detailOpen) ctx.renderDetailDrawer();
    }
    $("aiaAccountGroups").querySelector(".active")?.scrollIntoView({ block: "nearest" });
    const active = ctx.getActiveAccount();
    if (!active) return;
    if (forceDock) {
      await ctx.enterDockMode(active);
      return;
    }
    if (aia.stageView === "dock" && dock.active) {
      ctx.dockActiveAccount(active, { forceBounds: !changed });
      return;
    }
    if (aia.stageView === "web" && !aia.busyIds.has(active.id) && (changed || forceWeb || embed.profileId !== active.profile_id)) {
      activateAccountForEmbed(active);
    }
  }

  async function launchActiveAccount(mode) {
    const acc = ctx.getActiveAccount();
    if (!acc) return;
    ctx.setDetails(false);
    aia.stageMode = mode;
    localStorage.setItem("moltskin.aia.stageMode", mode);
    if (mode === "dock") {
      await ctx.enterDockMode(acc);
      return;
    }
    if (mode === "embed") {
      if (dock.active) await ctx.exitDockMode({ restoreWindow: true, nextView: "web" });
      await activateAccountForEmbed(acc);
      return;
    }
    aia.busyIds.add(acc.id);
    ctx.renderStageHeaderAndBody();
    try {
      const res = await api(`/profiles/${encodeURIComponent(acc.profile_id)}/focus`, {
        method: "POST",
        body: JSON.stringify({ launch_if_stopped: true }),
      });
      await ctx.providerTab(acc, () => aia.activeAccountId === acc.id && aia.pageOpen, {
        cold: res?.launched_now, activate: true,
      });
      if (aia.activeAccountId === acc.id && aia.pageOpen) {
        aia.embedAccountId = "";
      }
      await ctx.loadState({ silent: true });
      if (typeof refresh === "function") refresh({ silent: true, background: true }).catch(() => {});
    } catch (err) {
      toast(err.message, true);
    } finally {
      aia.busyIds.delete(acc.id);
      ctx.renderStageHeaderAndBody();
    }
  }

  async function stopActiveAccount() {
    const acc = ctx.getActiveAccount();
    if (!acc) return;
    aia.embedAccountId = "";
    ctx.teardownEmbedStream({ releaseIdleRelay: true });
    if (aia.stageView === "web") {
      aia.stageView = "quota";
      localStorage.setItem("moltskin.aia.stageView", "quota");
    }
    try {
      await api(`/profiles/${encodeURIComponent(acc.profile_id)}/stop`, { method: "POST" });
      toast("已关闭隔离会话并保存登录态");
      await ctx.loadState({ silent: true });
      if (typeof refresh === "function") refresh({ silent: true, background: true }).catch(() => {});
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function doSmartSwitch(providerIdOverride = "") {
    const active = ctx.getActiveAccount();
    const targetProv = providerIdOverride || active?.provider_id;
    const btn = $("aiaSmartSwitchBtn");
    if (!targetProv || btn.disabled) return;
    btn.disabled = true;
    try {
      const res = await api(`${EXT_API}/smart-switch`, {
        method: "POST",
        body: JSON.stringify({ provider_id: targetProv, open_browser: false }),
      });
      if (!aia.pageOpen || ctx.getActiveAccount()?.id !== active?.id || !res.account?.id) return;
      const chosen = res.account;
      const row = aia.allAccounts.find((a) => a.id === chosen.id);
      if (row) Object.assign(row, chosen);
      await selectAccount(chosen.id);
      if (!aia.pageOpen || aia.activeAccountId !== chosen.id || !ctx.getActiveAccount()) return;
      if (chosen.id === active?.id) return toast("当前账号已是最优选择");
      toast(res.reason || `已切换至 ${chosen.display_name}`);
      if (aia.stageView !== "web" && aia.stageView !== "dock" && aia.settings.auto_launch_on_smart_switch) {
        await launchActiveAccount(aia.stageMode);
      }
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  }

  function doSortByQuota() {
    aia.sortByQuota = !aia.sortByQuota;
    ctx.renderAccountList();
    $("aiaAccountGroups").scrollTop = 0;
  }

  async function doRefreshAll() {
    const btn = $("aiaRefreshAllBtn");
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const res = await api(`${EXT_API}/refresh-all`, {
        method: "POST",
        body: JSON.stringify({ provider_id: "all" }),
      });
      toast(`已刷新 ${res?.refreshed || 0} 个账号额度与 Cookie 状态`);
      await ctx.loadState({ silent: true });
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  }

  async function doRefreshSingle(accountId) {
    if (aia.refreshing.has(accountId)) return;
    aia.refreshing.add(accountId);
    $("aiaStageRefreshQuotaBtn").disabled = true;
    try {
      const updated = await api(`${EXT_API}/accounts/${encodeURIComponent(accountId)}/refresh`, { method: "POST", body: "{}" });
      const msg = updated.last_error
        || (updated.auth_state === "unknown" && !updated.cookie_count ? "尚未检测到登录 Cookie，请先打开「内嵌网页」或「独立窗口」登录" : "已更新账号额度与状态");
      toast(msg, !!updated.last_error);
      await ctx.loadState({ silent: true });
    } catch (err) {
      toast(err.message, true);
    } finally {
      aia.refreshing.delete(accountId);
      $("aiaStageRefreshQuotaBtn").disabled = aia.refreshing.has(aia.activeAccountId);
    }
  }

  async function doDiscoverProfiles() {
    try {
      const res = await api(`${EXT_API}/accounts/discover`, { method: "POST" });
      const n = Number(res?.discovered || 0);
      toast(n > 0 ? `已自动导入 ${n} 个已有 AI 浏览器窗口` : "未发现新的未关联 AI 窗口");
      await ctx.loadState({ silent: true });
    } catch (err) {
      toast(err.message, true);
    }
  }

  Object.assign(ctx, {
    setStageView,
    activateAccountForEmbed,
    releaseWarmPool,
    selectAccount,
    launchActiveAccount,
    stopActiveAccount,
    doSmartSwitch,
    doSortByQuota,
    doRefreshAll,
    doRefreshSingle,
    doDiscoverProfiles,
  });

  /* ---------------- Event Wiring ---------------- */
  function bindEvents() {
    ctx.bindEmbedCanvasInput();

    const tools = $("aiaTools");
    tools.addEventListener("click", (event) => {
      if (event.target.closest("button")) tools.open = false;
    });
    document.addEventListener("click", (event) => {
      if (tools.open && !tools.contains(event.target)) tools.open = false;
    });
    $("aiaProviderFilter").addEventListener("change", (event) => {
      aia.activeProviderFilter = event.target.value;
      ctx.applyFilters();
    });
    $("aiaRail")?.addEventListener("click", (event) => {
      const addBtn = event.target.closest("[data-aia-rail-add]");
      if (addBtn) {
        ctx.openAddAccountModal(addBtn.dataset.aiaRailAdd);
        return;
      }
      const btn = event.target.closest("[data-aia-rail]");
      if (!btn) return;
      aia.activeProviderFilter = btn.dataset.aiaRail || "all";
      if ($("aiaProviderFilter")) $("aiaProviderFilter").value = aia.activeProviderFilter;
      ctx.applyFilters();
    });
    $("aiaViewSeg")?.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-aia-view]");
      if (btn) setStageView(btn.dataset.aiaView);
    });
    $("aiaExitDockBtn")?.addEventListener("click", () => ctx.exitDockMode({ restoreWindow: true, nextView: "quota" }));
    $("aiaDockAlignBtn")?.addEventListener("click", () => {
      const acc = ctx.getActiveAccount();
      if (acc) ctx.dockActiveAccount(acc, { forceBounds: true });
    });
    $("aiaDockSmartBtn")?.addEventListener("click", () => doSmartSwitch());
    $("aiaDockRefreshBtn")?.addEventListener("click", () => {
      if (aia.activeAccountId) doRefreshSingle(aia.activeAccountId);
    });
    $("aiaReleasePoolBtn")?.addEventListener("click", () => releaseWarmPool());
    window.addEventListener("resize", () => {
      if (dock.active && aia.pageOpen) ctx.scheduleDockRealign();
    });

    // Search input
    $("aiaSearchInput")?.addEventListener("input", (e) => {
      aia.searchQuery = e.target.value || "";
      ctx.applyFilters();
    });

    // Workspace actions
    $("aiaAddBtn")?.addEventListener("click", () => ctx.openAddAccountModal());
    $("aiaSmartSwitchBtn")?.addEventListener("click", () => doSmartSwitch());
    $("aiaSortQuotaBtn")?.addEventListener("click", () => doSortByQuota());
    $("aiaRefreshAllBtn")?.addEventListener("click", () => doRefreshAll());
    $("aiaOverviewBtn")?.addEventListener("click", () => ctx.openOverviewModal());
    $("aiaCustomSiteBtn")?.addEventListener("click", () => {
      $("aiaCpName").value = "";
      $("aiaCpUrl").value = "";
      $("aiaCpHosts").value = "";
      openModal("aiaCustomProvMask");
    });
    $("aiaDiscoverBtn")?.addEventListener("click", () => doDiscoverProfiles());
    $("aiaSettingsBtn")?.addEventListener("click", () => {
      if ($("aiaSetWarmPoolLimit")) $("aiaSetWarmPoolLimit").value = String(aia.settings.warm_pool_limit || 3);
      $("aiaSetSyncInterval").value = String(aia.settings.sync_interval_mins || 0);
      $("aiaSetAutoLaunch").checked = Boolean(aia.settings.auto_launch_on_smart_switch);
      openModal("aiaSettingsMask");
    });

    const list = $("aiaAccountGroups");
    list.addEventListener("click", (e) => {
      const row = e.target.closest("[data-aia-account]");
      if (row) selectAccount(row.dataset.aiaAccount);
    });
    list.addEventListener("dblclick", (e) => {
      const row = e.target.closest("[data-aia-account]");
      if (!row) return;
      if (aia.stageView === "web") selectAccount(row.dataset.aiaAccount, { forceWeb: true });
      else if (aia.stageView === "dock" && dock.active) {
        const acc = aia.allAccounts.find((x) => x.id === row.dataset.aiaAccount);
        if (acc) ctx.dockActiveAccount(acc, { forceBounds: true });
      } else selectAccount(row.dataset.aiaAccount, { forceDock: true });
    });
    list.addEventListener("mouseover", (e) => {
      const row = e.target.closest("[data-aia-account]");
      if (row && e.relatedTarget instanceof Node && row.contains(e.relatedTarget)) return;
      ctx.hideHoverCard();
      if (row && !row.classList.contains("active") && !aia.detailOpen && matchMedia("(hover: hover)").matches) {
        ctx.scheduleHoverCard(row, row.dataset.aiaAccount, 500);
      }
    });
    list.addEventListener("mouseleave", ctx.hideHoverCard);
    list.addEventListener("scroll", ctx.hideHoverCard);
    $("aiaStageSmartBtn")?.addEventListener("click", () => doSmartSwitch());
    $("aiaStageRefreshQuotaBtn").addEventListener("click", () => {
      if (aia.activeAccountId) doRefreshSingle(aia.activeAccountId);
    });
    $("aiaStagePopoutBtn")?.addEventListener("click", () => launchActiveAccount("window"));
    $("aiaToggleDetailBtn").addEventListener("click", () => ctx.setDetails(!aia.detailOpen));
    $("aiaDetailCloseBtn").addEventListener("click", () => {
      ctx.setDetails(false);
      $("aiaToggleDetailBtn").focus();
    });
    $("aiaBackToQuota")?.addEventListener("click", () => setStageView("quota"));

    // Embed toolbar buttons
    $("aiaEmbedBackBtn")?.addEventListener("click", () => ctx.embedControl("back"));
    $("aiaEmbedFwdBtn")?.addEventListener("click", () => ctx.embedControl("forward"));
    $("aiaEmbedReloadBtn")?.addEventListener("click", () => ctx.embedControl("reload"));
    $("aiaPopoutBtn")?.addEventListener("click", () => launchActiveAccount("window"));
    $("aiaEmbedStopBtn")?.addEventListener("click", () => stopActiveAccount());
    $("aiaEmbedUrlInput")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        const url = $("aiaEmbedUrlInput").value.trim();
        if (url) ctx.embedControl("navigate", { url });
      }
    });
    $("aiaEmbedTabs")?.addEventListener("click", (e) => {
      const closeBtn = e.target.closest("[data-aia-tab-close]");
      if (closeBtn) {
        e.stopPropagation();
        ctx.embedControl("close_tab", { target_id: closeBtn.dataset.aiaTabClose });
        return;
      }
      if (e.target.closest("[data-aia-tab-new]")) {
        const acc = ctx.getActiveAccount();
        ctx.embedControl("new_tab", { url: acc?.entry_url || "https://www.google.com" });
        return;
      }
      const tab = e.target.closest("[data-aia-tab]");
      if (tab) ctx.embedControl("switch_tab", { target_id: tab.dataset.aiaTab });
    });

    // Stage placeholder buttons
    $("aiaStagePlaceholder")?.addEventListener("click", (e) => {
      const quickProv = e.target.closest("[data-aia-quick-prov]");
      if (quickProv) return ctx.openAddAccountModal(quickProv.dataset.aiaQuickProv);
      if (e.target.closest("[data-aia-empty-add]")) return ctx.openAddAccountModal();
      if (e.target.closest("[data-aia-empty-discover]")) return doDiscoverProfiles();
      if (e.target.closest("[data-aia-empty-custom]")) return $("aiaCustomSiteBtn")?.click();
      if (e.target.closest("[data-aia-clear]")) {
        ctx.clearFilters();
        return ctx.applyFilters();
      }
      const launchBtn = e.target.closest("[data-aia-launch-mode]");
      if (launchBtn) return launchActiveAccount(launchBtn.dataset.aiaLaunchMode);
      if (e.target.closest("[data-aia-stop-active]")) return stopActiveAccount();
    });

    // Right details drawer quick actions
    $("aiaDetailBody")?.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-aia-act]");
      if (!btn) return;
      const acc = ctx.getActiveAccount();
      if (!acc) return;
      const act = btn.dataset.aiaAct;
      try {
        if (act === "pin") {
          await api(`${EXT_API}/accounts/${encodeURIComponent(acc.id)}/pin`, {
            method: "POST",
            body: JSON.stringify({ pinned: !acc.pinned }),
          });
          toast(acc.pinned ? "已取消置顶" : "已置顶该账号");
          await ctx.loadState({ silent: true });
        } else if (act === "edit") {
          ctx.openEditAccountModal(acc);
        } else if (act === "toggle-mode") {
          await launchActiveAccount("dock");
        } else if (act === "copy-cookie") {
          const res = await api(`${EXT_API}/accounts/${encodeURIComponent(acc.id)}/cookies?format=header`);
          if (!res?.text) return toast("该账号暂无可复制的平台 Cookie", true);
          await navigator.clipboard.writeText(res.text);
          toast(`已复制 ${res.count} 条 Cookie 到剪贴板`);
        } else if (act === "refresh-quota") {
          await doRefreshSingle(acc.id);
        } else if (act === "reload-page") {
          if (acc.profile_status !== "running") return toast("请先启动该账号页面", true);
          if (embed.profileId === acc.profile_id) ctx.embedControl("reload");
          else await api(`/profiles/${encodeURIComponent(acc.profile_id)}/pages/navigate`, { method: "POST", body: JSON.stringify({ url: acc.entry_url }) });
          toast("已刷新账号页面");
        } else if (act === "cooldown") {
          const mins = acc.cooldown_remaining_secs > 0 ? 0 : 15;
          await api(`${EXT_API}/accounts/${encodeURIComponent(acc.id)}/cooldown`, {
            method: "POST",
            body: JSON.stringify({ minutes: mins }),
          });
          toast(mins > 0 ? "已标记限流冷却 15 分钟（智能切号将自动跳过）" : "已解除冷却状态");
          await ctx.loadState({ silent: true });
        } else if (act === "clear-session") {
          const ok = await askConfirm({
            title: "清理会话并重登",
            text: `确定清空 <strong>${esc(acc.display_name)}</strong> 的全部 Cookie 并重新登录吗？`,
            okText: "清理并重登",
            danger: true,
          });
          if (!ok) return;
          ctx.teardownEmbedStream();
          await api(`${EXT_API}/accounts/${encodeURIComponent(acc.id)}/clear-session`, {
            method: "POST",
            body: JSON.stringify({ relaunch: true }),
          });
          toast("已清理会话并重新打开登录页");
          await ctx.loadState({ silent: true });
        } else if (act === "remove") {
          const ok = await askConfirm({
            title: "移除该 AI 账号",
            text: `确定将 <strong>${esc(acc.display_name)}</strong> 从 AI 叠号台移除吗？（底层浏览器窗口和数据将保留在基础环境中）`,
            okText: "确认移除",
            danger: true,
          });
          if (!ok) return;
          ctx.teardownEmbedStream();
          await api(`${EXT_API}/accounts/${encodeURIComponent(acc.id)}`, { method: "DELETE" });
          toast("已移除该账号");
          await ctx.loadState({ silent: true });
        }
      } catch (err) {
        toast(err.message, true);
      }
    });

    // Add Account modal
    $("aiaAddModeSeg")?.addEventListener("click", (e) => {
      const b = e.target.closest("[data-aia-add-tab]");
      if (b) ctx.setAddModalTab(b.dataset.aiaAddTab);
    });
    $("aiaAddSubmitBtn")?.addEventListener("click", async () => {
      const btn = $("aiaAddSubmitBtn");
      btn.disabled = true;
      try {
        const body = {
          provider_id: $("aiaAddProvider").value,
          alias: $("aiaAddAlias").value.trim(),
          cookies: $("aiaAddCookies").value.trim() || undefined,
        };
        if (aia.addTab === "bind") {
          body.profile_id = $("aiaAddProfileSelect").value;
          if (!body.profile_id) throw new Error("请先选择一个已有浏览器窗口");
        } else {
          body.proxy_id = $("aiaAddProxy").value || undefined;
          body.timezone = $("aiaAddTimezone").value.trim() || undefined;
          body.fp_mode = $("aiaAddFpMode").value;
        }
        const created = await api(`${EXT_API}/accounts`, { method: "POST", body: JSON.stringify(body) });
        closeModal("aiaAddMask");
        toast(`已添加账号：${created.display_name}`);
        await selectAccount(created.id);
        if (typeof refresh === "function") refresh({ silent: true, background: true }).catch(() => {});
      } catch (err) {
        toast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    // Edit Account modal -> jump to full native #profileMask editor
    $("aiaEditFullProfileBtn")?.addEventListener("click", () => {
      const id = $("aiaEditId")?.value;
      const acc = aia.allAccounts.find((x) => x.id === id) || ctx.getActiveAccount();
      if (!acc?.profile_id || typeof openProfileModal !== "function") return;
      closeModal("aiaEditMask");
      openProfileModal(acc.profile_id, {
        onSaved() {
          ctx.loadState({ silent: true });
        },
      });
    });

    // Edit Account modal
    $("aiaEditSaveBtn")?.addEventListener("click", async () => {
      const id = $("aiaEditId").value;
      if (!id) return;
      const btn = $("aiaEditSaveBtn");
      btn.disabled = true;
      try {
        const body = {
          alias: $("aiaEditAlias").value.trim(),
          proxy_id: $("aiaEditProxy").value,
          timezone: $("aiaEditTimezone").value.trim(),
        };
        const rawCk = $("aiaEditCookies").value.trim();
        if (rawCk) {
          body.cookies = rawCk;
          body.cookie_mode = $("aiaEditCookieMode").value;
        }
        await api(`${EXT_API}/accounts/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) });
        closeModal("aiaEditMask");
        toast("已保存账号配置");
        await ctx.loadState({ silent: true });
      } catch (err) {
        toast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    // Custom Site modal
    $("aiaCpSubmitBtn")?.addEventListener("click", async () => {
      const btn = $("aiaCpSubmitBtn");
      btn.disabled = true;
      try {
        const created = await api(`${EXT_API}/providers`, {
          method: "POST",
          body: JSON.stringify({
            name: $("aiaCpName").value.trim(),
            entry_url: $("aiaCpUrl").value.trim(),
            allowed_hosts: $("aiaCpHosts").value.trim(),
            color: $("aiaCpColor").value,
          }),
        });
        closeModal("aiaCustomProvMask");
        toast(`已添加自定义站点：${created.name}`);
        await ctx.loadState({ silent: true });
      } catch (err) {
        toast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    // Overview modal actions
    $("aiaOverviewRefreshBtn")?.addEventListener("click", async () => {
      await doRefreshAll();
      await ctx.openOverviewModal();
    });
    $("aiaOverviewBody")?.addEventListener("click", (e) => {
      const smartBtn = e.target.closest("[data-ov-smart]");
      if (smartBtn) {
        closeModal("aiaOverviewMask");
        doSmartSwitch(smartBtn.dataset.ovSmart);
        return;
      }
      const focusBtn = e.target.closest("[data-ov-focus]");
      if (focusBtn) {
        closeModal("aiaOverviewMask");
        selectAccount(focusBtn.dataset.ovFocus);
      }
    });

    // Settings modal
    $("aiaSetSaveBtn")?.addEventListener("click", async () => {
      try {
        aia.settings = await api(`${EXT_API}/settings`, {
          method: "PUT",
          body: JSON.stringify({
            warm_pool_limit: Number($("aiaSetWarmPoolLimit")?.value || 3),
            sync_interval_mins: Number($("aiaSetSyncInterval").value || 0),
            auto_launch_on_smart_switch: Boolean($("aiaSetAutoLaunch").checked),
          }),
        });
        ctx.renderPoolBar();
        closeModal("aiaSettingsMask");
        toast("已保存插件偏好设置");
      } catch (err) {
        toast(err.message, true);
      }
    });

    // Keyboard shortcuts when inside AI Accounts page (Cmd/Ctrl + 1..9, Cmd/Ctrl + [ / ])
    document.addEventListener("keydown", (e) => {
      if (!aia.pageOpen || document.querySelector("dialog[open]")) return;
      if (e.key === "Escape") {
        if (tools.open) {
          tools.open = false;
          tools.querySelector("summary").focus();
        } else if (aia.detailOpen) $("aiaDetailCloseBtn").click();
        return;
      }
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const accounts = ctx.visibleAccounts();
      if (/^[1-9]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        if (accounts[idx]) {
          e.preventDefault();
          selectAccount(accounts[idx].id);
        }
      } else if (e.key === "[" || e.key === "]") {
        if (accounts.length <= 1) return;
        e.preventDefault();
        const curIdx = accounts.findIndex((x) => x.id === aia.activeAccountId);
        const delta = e.key === "[" ? -1 : 1;
        const nextIdx = (curIdx + delta + accounts.length) % accounts.length;
        selectAccount(accounts[nextIdx].id);
      }
    });
  }

  bindEvents();

  if (typeof window.registerPageHooks === "function") {
    const hooks = {
      open() {
        aia.pageOpen = true;
        if (typeof toggleSideAgent === "function" && typeof agentState === "object" && agentState?.open) {
          aia.restoredAgentDock = true;
          toggleSideAgent(false);
        }
        ctx.loadState({ silent: false });
      },
      leave() {
        if (!aia.pageOpen) return;
        aia.pageOpen = false;
        aia.activateSeq += 1;
        aia.embedAccountId = "";
        if (dock.active) ctx.exitDockMode({ restoreWindow: true, nextView: "quota" });
        $("aiaTools").open = false;
        ctx.setDetails(false);
        ctx.hideHoverCard();
        ctx.teardownEmbedStream({ releaseIdleRelay: true });
        ctx.clearFrameCache();
        if (aia.restoredAgentDock && typeof toggleSideAgent === "function" && typeof agentState === "object" && !agentState?.open) {
          toggleSideAgent(true);
        }
        aia.restoredAgentDock = false;
      },
      onRefresh() {
        if (aia.pageOpen) ctx.loadState({ silent: true });
      },
    };
    window.registerPageHooks("ai-accounts", hooks);
    // The core router can run before deferred extension scripts on a deep link.
    if ($("page-ai-accounts").classList.contains("active")) {
      window.syncWorkspaceModeForPage?.("ai-accounts");
      hooks.open();
    }
  }
})();
