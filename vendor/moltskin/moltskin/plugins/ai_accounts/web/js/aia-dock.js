/* ============================================================================
 * AI 多账号与额度工作台 — 贴合真窗模块 (Side-by-Side Docked True-Window Mode)
 * ============================================================================ */
(function initAiAccountsDock() {
  "use strict";

  const ctx = window.__aia;
  const { EXT_API, aia, dock } = ctx;

  function setDockBanner(text, title = "") {
    const el = $("aiaDockBannerText");
    if (!el) return;
    el.textContent = text;
    if (title) el.title = title;
  }

  function computeTargetPanelRect() {
    const availLeft = Math.round(typeof window.screen?.availLeft === "number" ? window.screen.availLeft : 0);
    const availTop = Math.round(typeof window.screen?.availTop === "number" ? window.screen.availTop : 25);
    const availW = Math.round(window.screen?.availWidth || window.innerWidth || 1440);
    const availH = Math.round(window.screen?.availHeight || window.innerHeight || 900);
    const width = Math.min(400, Math.max(360, Math.round(availW * 0.24)));
    return { left: availLeft, top: availTop, width, height: availH, availLeft, availTop, availW, availH };
  }

  function computeRightWindowBounds(actualPanel = null) {
    const spec = computeTargetPanelRect();
    let pLeft = spec.left;
    let pTop = spec.top;
    let pW = spec.width;
    let pH = spec.height;

    if (actualPanel && Number.isFinite(actualPanel.width) && actualPanel.width <= spec.availW * 0.55) {
      pLeft = Math.round(actualPanel.left);
      pTop = Math.round(actualPanel.top);
      pW = Math.round(actualPanel.width);
      pH = Math.round(actualPanel.height);
    } else if (window.outerWidth > 0 && window.outerWidth <= spec.availW * 0.52) {
      pLeft = Math.round(window.screenX);
      pTop = Math.round(window.screenY);
      pW = Math.round(window.outerWidth);
      pH = Math.round(window.outerHeight);
    }

    const rightLeft = Math.round(pLeft + pW);
    const rightWidth = Math.max(600, Math.round(spec.availLeft + spec.availW - rightLeft));
    const rightHeight = Math.max(480, Math.round(pH));
    return { left: rightLeft, top: pTop, width: rightWidth, height: rightHeight };
  }

  async function applyPanelBounds(bounds) {
    if (!bounds) return null;
    try {
      const res = await api(`${EXT_API}/dock/panel`, {
        method: "POST",
        body: JSON.stringify({
          bounds: {
            left: Math.round(bounds.left),
            top: Math.round(bounds.top),
            width: Math.round(bounds.width),
            height: Math.round(bounds.height),
          },
        }),
      });
      if (res?.ok && res?.bounds) return res.bounds;
    } catch (_) {
      /* fallback to DOM moveTo/resizeTo below */
    }
    try {
      window.moveTo(Math.round(bounds.left), Math.round(bounds.top));
      window.resizeTo(Math.round(bounds.width), Math.round(bounds.height));
    } catch (_) {}
    return null;
  }

  function stopDockWatch() {
    if (dock.watchTimer) {
      clearInterval(dock.watchTimer);
      dock.watchTimer = null;
    }
    if (dock.resizeTimer) {
      clearTimeout(dock.resizeTimer);
      dock.resizeTimer = null;
    }
    dock.lastWatchKey = "";
  }

  function scheduleDockRealign() {
    if (!dock.active || !aia.pageOpen) return;
    clearTimeout(dock.resizeTimer);
    dock.resizeTimer = setTimeout(() => {
      if (!dock.active || !aia.pageOpen) return;
      const spec = computeTargetPanelRect();
      if (window.outerWidth <= 0 || window.outerWidth > spec.availW * 0.55) return;
      dock.panelBounds = {
        left: Math.round(window.screenX),
        top: Math.round(window.screenY),
        width: Math.round(window.outerWidth),
        height: Math.round(window.outerHeight),
      };
      const acc = ctx.getActiveAccount();
      if (acc && !aia.busyIds.has(acc.id)) dockActiveAccount(acc, { forceBounds: true, realignOnly: true });
    }, 320);
  }

  function startDockWatch() {
    stopDockWatch();
    const snapshotKey = () => `${Math.round(window.screenX / 12)},${Math.round(window.screenY / 12)},${Math.round(window.outerWidth / 12)},${Math.round(window.outerHeight / 12)}`;
    dock.lastWatchKey = snapshotKey();
    dock.watchTimer = setInterval(() => {
      if (!dock.active || !aia.pageOpen || document.visibilityState !== "visible") return;
      const key = snapshotKey();
      if (key !== dock.lastWatchKey) {
        dock.lastWatchKey = key;
        scheduleDockRealign();
      }
    }, 1100);
  }

  async function dockActiveAccount(acc, { forceBounds = false, realignOnly = false } = {}) {
    if (!acc || !aia.pageOpen) return;
    const seq = ++aia.activateSeq;
    const isWarm = acc.profile_status === "running";
    setDockBanner(isWarm ? `秒切中 · ${acc.display_name}` : `正在拉起真窗 · ${acc.display_name}`);
    aia.busyIds.add(acc.id);
    try {
      const rightBounds = computeRightWindowBounds(dock.panelBounds);
      const res = await api(`${EXT_API}/accounts/${encodeURIComponent(acc.id)}/dock`, {
        method: "POST",
        body: JSON.stringify({ bounds: rightBounds, force_bounds: Boolean(forceBounds) }),
      });
      const current = () => seq === aia.activateSeq && aia.pageOpen && dock.active && aia.activeAccountId === acc.id;
      if (!current()) return;
      if (!realignOnly) await ctx.providerTab(acc, current, { cold: res?.launched, activate: true });
      if (!current()) return;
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
      const ms = Number.isFinite(res?.elapsed_ms) ? `${Math.round(res.elapsed_ms)}ms` : "";
      setDockBanner(`已贴合 · ${acc.display_name}`, ms ? `原生真窗切换耗时 ${ms}` : "");
      ctx.renderPoolBar();
      ctx.renderAccountList();
      if (typeof refresh === "function") refresh({ silent: true, background: true }).catch(() => {});
    } catch (err) {
      if (seq !== aia.activateSeq) return;
      setDockBanner("贴合失败，点击重试");
      toast(err.message, true);
    } finally {
      aia.busyIds.delete(acc.id);
    }
  }

  async function enterDockMode(accOverride = null) {
    if (!aia.pageOpen) return;
    const target = accOverride || ctx.getActiveAccount();
    if (!target) return toast("请先添加一个 AI 账号", true);

    const spec = computeTargetPanelRect();
    if (spec.availW < 960) {
      toast("当前屏幕宽度不足以分屏贴合，已为您切换为投影内嵌模式");
      return ctx.setStageView("web");
    }

    ctx.teardownEmbedStream({ releaseIdleRelay: true });
    aia.embedAccountId = "";
    ctx.setDetails(false);
    ctx.hideHoverCard();

    if (!dock.active) {
      dock.savedBounds = {
        left: Math.round(window.screenX),
        top: Math.round(window.screenY),
        width: Math.round(window.outerWidth),
        height: Math.round(window.outerHeight),
      };
    }

    dock.active = true;
    aia.stageView = "dock";
    aia.stageMode = "dock";
    localStorage.setItem("moltskin.aia.stageMode", "dock");
    document.body.classList.add("aia-docked-shell");
    ctx.renderAccountList();
    ctx.renderStageHeaderAndBody();
    setDockBanner(`正在贴合 · ${target.display_name}`);

    const actualPanel = await applyPanelBounds(spec);
    if (!dock.active || !aia.pageOpen) return;
    dock.panelBounds = actualPanel || {
      left: Math.round(window.screenX),
      top: Math.round(window.screenY),
      width: Math.round(window.outerWidth),
      height: Math.round(window.outerHeight),
    };
    startDockWatch();
    await dockActiveAccount(target, { forceBounds: true });
  }

  async function exitDockMode({ restoreWindow = true, nextView = "quota" } = {}) {
    const wasActive = dock.active;
    stopDockWatch();
    dock.active = false;
    dock.panelBounds = null;
    document.body.classList.remove("aia-docked-shell");
    const saved = dock.savedBounds;
    dock.savedBounds = null;

    if (aia.stageView === "dock") {
      aia.stageView = nextView === "web" ? "web" : "quota";
      localStorage.setItem("moltskin.aia.stageView", aia.stageView);
    }
    if (wasActive && restoreWindow && saved && saved.width >= 640 && saved.height >= 480) {
      await applyPanelBounds(saved);
    }
    if (aia.pageOpen) {
      ctx.renderAccountList();
      ctx.renderStageHeaderAndBody();
    }
  }

  Object.assign(ctx, {
    setDockBanner,
    computeTargetPanelRect,
    computeRightWindowBounds,
    applyPanelBounds,
    stopDockWatch,
    scheduleDockRealign,
    startDockWatch,
    dockActiveAccount,
    enterDockMode,
    exitDockMode,
  });
})();
