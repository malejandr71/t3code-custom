/* ============================================================================
 * AI 多账号与额度工作台 — 弹窗模块 (添加 / 绑定 / 编辑 / 总览弹窗)
 * ============================================================================ */
(function initAiAccountsModals() {
  "use strict";

  const ctx = window.__aia;
  const { EXT_API, aia } = ctx;

  function proxySelectOptionsHtml(selectedId = "") {
    const opts = ['<option value="">直连网络（使用系统网络）</option>'];
    for (const px of state.proxies || []) {
      const label = [flagOf(px.country), px.name || px.host, px.exit_ip ? `(${px.exit_ip})` : ""].filter(Boolean).join(" ");
      opts.push(`<option value="${esc(px.id)}" ${px.id === selectedId ? "selected" : ""}>${esc(label)}</option>`);
    }
    return opts.join("");
  }

  function applyProviderToProfileEditor(providerId) {
    const prov = ctx.providerById(providerId);
    if (!prov) return;
    if (typeof renderModuleCheckboxes === "function") {
      renderModuleCheckboxes("fModule", ["ai_accounts"]);
    }
    if (typeof setSelectedSocialPlatforms === "function" && typeof SOCIAL_META === "object" && SOCIAL_META) {
      const socialKey = prov.id === "xiaodou" ? "doubao" : prov.id;
      if (SOCIAL_META[socialKey]) {
        setSelectedSocialPlatforms([socialKey], socialKey);
      } else {
        setSelectedSocialPlatforms([], "");
      }
    }
    const fName = $("fName");
    if (fName && !fName.value.trim()) {
      fName.placeholder = `例如：${prov.short_name} · 主力号（留空将自动随机命名）`;
    }
    if ($("fStartupPage") && $("fStartupUrls") && prov.entry_url) {
      $("fStartupPage").value = "custom";
      $("fStartupUrls").value = prov.entry_url;
      if (typeof renderStartupHint === "function") renderStartupHint("f");
    }
    if (typeof renderEditorSettings === "function") renderEditorSettings();
  }

  function renderBindProfileSelect(providerId) {
    const sel = $("aiaProfBindSelect");
    if (!sel) return;
    const boundProfileIds = new Set(
      aia.allAccounts.filter((x) => x.provider_id === providerId).map((x) => x.profile_id)
    );
    const profs = state.profiles || [];
    if (!profs.length) {
      sel.innerHTML = '<option value="">暂无已有窗口，请切换「新建隔离窗口」</option>';
      return;
    }
    sel.innerHTML = profs.map((p) => {
      const boundTag = boundProfileIds.has(p.id) ? "（已绑定该平台）" : "";
      const platTag = p.social_platform ? ` · ${p.social_platform}` : "";
      return `<option value="${esc(p.id)}">#${profileSeq(p.id)} ${esc(p.name)}${esc(platTag)}${esc(boundTag)}</option>`;
    }).join("");
  }

  function teardownProfileModalExtension() {
    $("aiaProfBar")?.remove();
    $("aiaProfBindPane")?.remove();
    $("aiaProfBindSubmitBtn")?.remove();
    const mask = $("profileMask");
    if (mask) {
      const layout = mask.querySelector(".editor-layout");
      if (layout) layout.hidden = false;
    }
    if ($("previewPreset")) $("previewPreset").hidden = false;
    if ($("confirmProfile")) {
      $("confirmProfile").hidden = false;
      $("confirmProfile").textContent = "创建窗口";
    }
    if ($("fName")) $("fName").placeholder = "例如：店铺-菲律宾-01";
  }

  async function openAddAccountModal(defaultProviderId = "", { initialMode = "new" } = {}) {
    const targetProv = defaultProviderId || (aia.activeProviderFilter !== "all" ? aia.activeProviderFilter : (aia.providers[0]?.id || "chatgpt"));

    // Reuse Moltskin's native full-featured Create Window modal (#profileMask) when available!
    if (typeof openProfileModal === "function" && $("profileMask")) {
      let currentMode = initialMode === "bind" ? "bind" : "new";
      let selectedProvId = targetProv;
      const provOptionsHtml = aia.providers.map((p) =>
        `<option value="${esc(p.id)}" ${p.id === targetProv ? "selected" : ""}>${esc(p.name)}</option>`
      ).join("");

      const syncModeUi = () => {
        const mask = $("profileMask");
        if (!mask) return;
        const isBind = currentMode === "bind";
        const layout = mask.querySelector(".editor-layout");
        if (layout) layout.hidden = isBind;
        if ($("aiaProfBindPane")) $("aiaProfBindPane").hidden = !isBind;
        if ($("aiaProfCkToggle")) $("aiaProfCkToggle").hidden = isBind;
        if ($("aiaProfCookiesWrap") && isBind) $("aiaProfCookiesWrap").hidden = true;
        if ($("previewPreset")) $("previewPreset").hidden = isBind;
        if ($("confirmProfile")) $("confirmProfile").hidden = isBind;
        if ($("aiaProfBindSubmitBtn")) $("aiaProfBindSubmitBtn").hidden = !isBind;
        $("aiaProfBar")?.querySelectorAll("[data-aia-prof-mode]").forEach((b) => {
          const act = b.dataset.aiaProfMode === currentMode;
          b.classList.toggle("active", act);
          b.setAttribute("aria-selected", String(act));
        });
        if (isBind) renderBindProfileSelect(selectedProvId);
      };

      await openProfileModal(null, {
        engine: "chromium",
        section: "profileBasics",
        beforeOpen() {
          teardownProfileModalExtension();
          const modalEl = $("profileMask")?.querySelector(".modal.profile-editor");
          const headEl = modalEl?.querySelector(".head");
          const layoutEl = modalEl?.querySelector(".editor-layout");
          const footEl = modalEl?.querySelector(".foot");
          if (!modalEl || !headEl || !layoutEl || !footEl) return;

          $("profileModalTitle").textContent = "添加 AI 隔离账号 · 创建窗口";
          $("confirmProfile").textContent = "创建并接入叠号台";

          const bar = document.createElement("div");
          bar.id = "aiaProfBar";
          bar.className = "aia-prof-bar";
          bar.innerHTML = `
            <div class="aia-prof-bar-row">
              <div class="aia-prof-seg" role="tablist" aria-label="添加方式">
                <button type="button" class="active" data-aia-prof-mode="new" role="tab" aria-selected="true">新建防封隔离窗口</button>
                <button type="button" data-aia-prof-mode="bind" role="tab" aria-selected="false">绑定已有浏览器窗口</button>
              </div>
              <div class="aia-prof-plat-wrap">
                <label for="aiaProfProvider">AI 平台</label>
                <select class="select" id="aiaProfProvider">${provOptionsHtml}</select>
              </div>
              <button type="button" class="aia-prof-ck-btn" id="aiaProfCkToggle" aria-expanded="false">
                <svg class="i"><use href="#i-cookie"/></svg><span>初始 Cookie</span>
              </button>
            </div>
            <div class="aia-prof-ck-wrap" id="aiaProfCookiesWrap" hidden>
              <textarea class="input mono" id="aiaProfCookies" rows="2" placeholder="可选：粘贴 JSON / Netscape / Cookie 请求头，创建后可直接免密同步额度与登录态"></textarea>
            </div>
          `;
          headEl.insertAdjacentElement("afterend", bar);

          const bindPane = document.createElement("div");
          bindPane.id = "aiaProfBindPane";
          bindPane.className = "aia-prof-bind-pane";
          bindPane.hidden = true;
          bindPane.innerHTML = `
            <p class="aia-prof-bind-hint">直接把 Moltskin 中已有的独立浏览器窗口接入 AI 叠号台，保留原有指纹、代理和已登录 Cookie，不重复创建环境。</p>
            <div class="field">
              <label for="aiaProfBindSelect">选择已有 Moltskin 窗口</label>
              <div class="aia-prof-bind-row">
                <select class="select" id="aiaProfBindSelect"></select>
                <button type="button" class="btn small" id="aiaProfBindDiscoverBtn"><svg class="i"><use href="#i-import"/></svg><span>自动扫描 AI 窗口</span></button>
              </div>
            </div>
            <div class="field">
              <label for="aiaProfBindAlias">账号备注 / 邮箱（可选，留空沿用窗口名称）</label>
              <input class="input" id="aiaProfBindAlias" placeholder="例如 alice@example.com 或 Plus 主号">
            </div>
            <div class="field">
              <label for="aiaProfBindCookies">补充或更新 Cookie（可选 · 支持 JSON / Netscape / Cookie 请求头）</label>
              <textarea class="input mono" id="aiaProfBindCookies" rows="3" placeholder="留空直接复用该窗口已有登录态"></textarea>
            </div>
          `;
          layoutEl.insertAdjacentElement("afterend", bindPane);

          const bindSubmit = document.createElement("button");
          bindSubmit.type = "button";
          bindSubmit.id = "aiaProfBindSubmitBtn";
          bindSubmit.className = "btn primary";
          bindSubmit.textContent = "绑定到叠号台";
          bindSubmit.hidden = true;
          footEl.appendChild(bindSubmit);

          bar.addEventListener("click", (ev) => {
            const tabBtn = ev.target.closest("[data-aia-prof-mode]");
            if (tabBtn) {
              currentMode = tabBtn.dataset.aiaProfMode === "bind" ? "bind" : "new";
              syncModeUi();
              return;
            }
            if (ev.target.closest("#aiaProfCkToggle")) {
              const wrap = $("aiaProfCookiesWrap");
              const btn = $("aiaProfCkToggle");
              if (wrap && btn) {
                const open = wrap.hidden;
                wrap.hidden = !open;
                btn.classList.toggle("active", open);
                btn.setAttribute("aria-expanded", String(open));
                if (open) $("aiaProfCookies")?.focus();
              }
            }
          });
          $("aiaProfProvider")?.addEventListener("change", (ev) => {
            selectedProvId = ev.target.value;
            applyProviderToProfileEditor(selectedProvId);
            if (currentMode === "bind") renderBindProfileSelect(selectedProvId);
          });
          $("aiaProfBindDiscoverBtn")?.addEventListener("click", async () => {
            closeModal("profileMask");
            await ctx.doDiscoverProfiles();
          });
          bindSubmit.addEventListener("click", async () => {
            const profileId = $("aiaProfBindSelect")?.value;
            if (!profileId) return toast("请先选择一个已有浏览器窗口", true);
            bindSubmit.disabled = true;
            try {
              const created = await api(`${EXT_API}/accounts`, {
                method: "POST",
                body: JSON.stringify({
                  provider_id: selectedProvId,
                  profile_id: profileId,
                  alias: $("aiaProfBindAlias")?.value.trim() || "",
                  cookies: $("aiaProfBindCookies")?.value.trim() || undefined,
                }),
              });
              closeModal("profileMask");
              toast(`已绑定到 AI 叠号台：${created.display_name}`);
              await ctx.selectAccount(created.id);
              await ctx.loadState({ silent: true });
            } catch (err) {
              toast(err.message, true);
            } finally {
              bindSubmit.disabled = false;
            }
          });

          applyProviderToProfileEditor(selectedProvId);
          syncModeUi();
        },
        async onCreated(createdProfile) {
          const provId = $("aiaProfProvider")?.value || selectedProvId || "chatgpt";
          const rawCookies = $("aiaProfCookies")?.value.trim() || undefined;
          try {
            const bound = await api(`${EXT_API}/accounts`, {
              method: "POST",
              body: JSON.stringify({
                provider_id: provId,
                profile_id: createdProfile.id,
                alias: createdProfile.name || "",
                cookies: rawCookies,
              }),
            });
            toast(`已创建并接入 AI 叠号台：${bound.display_name}`);
            await ctx.selectAccount(bound.id);
            await ctx.loadState({ silent: true });
          } catch (err) {
            toast(`窗口已创建，但接入叠号台失败：${err.message}`, true);
          }
        },
        onClose() {
          teardownProfileModalExtension();
        },
      });
      return;
    }

    // Fallback: standalone lightweight modal (#aiaAddMask)
    const provSel = $("aiaAddProvider");
    if (provSel) {
      provSel.innerHTML = aia.providers.map((p) =>
        `<option value="${esc(p.id)}" ${p.id === targetProv ? "selected" : ""}>${esc(p.name)}</option>`
      ).join("");
    }
    if ($("aiaAddProxy")) $("aiaAddProxy").innerHTML = proxySelectOptionsHtml("");
    if ($("aiaAddProfileSelect")) {
      const profs = (state.profiles || []).map((p) =>
        `<option value="${esc(p.id)}">#${profileSeq(p.id)} ${esc(p.name)}${p.social_platform ? ` · ${esc(p.social_platform)}` : ""}</option>`
      );
      $("aiaAddProfileSelect").innerHTML = profs.length ? profs.join("") : '<option value="">暂无已有窗口</option>';
    }
    if ($("aiaAddAlias")) $("aiaAddAlias").value = "";
    if ($("aiaAddTimezone")) $("aiaAddTimezone").value = "";
    if ($("aiaAddCookies")) $("aiaAddCookies").value = "";
    setAddModalTab(initialMode);
    openModal("aiaAddMask");
  }

  function setAddModalTab(tab) {
    aia.addTab = tab === "bind" ? "bind" : "new";
    $("aiaAddModeSeg")?.querySelectorAll("[data-aia-add-tab]").forEach((b) => {
      const act = b.dataset.aiaAddTab === aia.addTab;
      b.classList.toggle("active", act);
      b.setAttribute("aria-selected", String(act));
    });
    if ($("aiaAddNewWrap")) $("aiaAddNewWrap").hidden = aia.addTab !== "new";
    if ($("aiaAddBindWrap")) $("aiaAddBindWrap").hidden = aia.addTab !== "bind";
  }

  function openEditAccountModal(acc) {
    if (!acc) return;
    $("aiaEditId").value = acc.id;
    $("aiaEditAlias").value = acc.alias || acc.display_name || "";
    $("aiaEditProxy").innerHTML = proxySelectOptionsHtml(acc.proxy_id || "");
    $("aiaEditTimezone").value = acc.browser_timezone || "";
    $("aiaEditCookies").value = "";
    $("aiaEditCookieMode").value = "merge";
    openModal("aiaEditMask");
  }

  async function openOverviewModal() {
    try {
      const ov = await api(`${EXT_API}/overview`);
      const st = ov?.stats || {};
      const plats = ctx.sortProvidersForUi(Array.isArray(ov?.by_provider) ? ov.by_provider : []);
      const alerts = Array.isArray(ov?.alerts) ? ov.alerts : [];

      const platsHtml = plats.length
        ? `<div class="aia-ov-grid">${plats.map((p) => {
            const pid = p.provider_id || p.id;
            const spec = ctx.providerById(pid);
            const hasAvg = typeof p.avg_remaining_percent === "number";
            const rem = hasAvg ? Math.max(0, Math.min(100, p.avg_remaining_percent)) : null;
            const avg = hasAvg ? `均余 ${rem}%` : "待同步";
            const barTone = ctx.quotaTone(rem);
            return `<div class="aia-ov-plat">
              <div class="aia-ov-plat-head">
                ${ctx.providerIcon({ provider_id: pid, provider_color: spec?.color || p.color, provider_icon: spec?.icon || p.icon })}
                <strong style="font-size:13px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.name)}</strong>
                <span class="aia-plat-pill">${p.total} 号</span>
              </div>
              <div style="font-size:11.5px;color:var(--muted)">在线 ${p.authenticated} · 运行 ${p.running} · 限额 ${p.exhausted}</div>
              ${rem !== null ? `<div class="aia-qbar-track"><div class="aia-qbar-fill ${barTone}" style="width:${rem}%"></div></div>` : ""}
              <div style="font-size:11.5px;font-weight:600;color:${barTone === "err" ? "var(--err)" : (barTone === "warn" ? "var(--warn)" : "var(--accent-strong)")}">${esc(avg)}</div>
            </div>`;
          }).join("")}</div>`
        : '<div class="muted" style="font-size:12.5px;margin-bottom:12px">暂无已添加的平台账号</div>';

      const alertsHtml = alerts.length
        ? `<div class="aia-ov-alerts">${alerts.map((al) => `
            <div class="aia-ov-alert ${esc(al.severity)}">
              <div>
                <strong>${esc(al.display_name)}</strong>
                <span class="aia-plat-pill" style="margin-left:6px">${esc(al.provider_short)}</span>
                <div style="font-size:11.5px;color:var(--muted);margin-top:2px">${esc(al.message)}</div>
              </div>
              <div style="display:flex;gap:6px;flex:none">
                ${al.kind === "exhausted" || al.kind === "low_quota"
                  ? `<button type="button" class="btn small primary" data-ov-smart="${esc(al.provider_id)}">智能切号</button>` : ""}
                <button type="button" class="btn small" data-ov-focus="${esc(al.account_id)}">定位</button>
              </div>
            </div>
          `).join("")}</div>`
        : '<div class="muted" style="font-size:12.5px">所有账号额度与 Cookie 状态正常，暂无异常预警。</div>';

      $("aiaOverviewBody").innerHTML = `
        <div class="aia-ov-kpis">
          <div class="aia-ov-kpi"><span>总账号数</span><strong>${st.total || 0}</strong></div>
          <div class="aia-ov-kpi"><span>健康可用</span><strong style="color:var(--ok)">${st.healthy || 0}</strong></div>
          <div class="aia-ov-kpi"><span>运行中</span><strong>${st.running || 0}</strong></div>
          <div class="aia-ov-kpi"><span>预警提醒</span><strong style="color:${(st.alerts || 0) > 0 ? "var(--err)" : "var(--text)"}">${st.alerts || 0}</strong></div>
        </div>
        <div class="aia-sec-title" style="margin-bottom:8px">各平台账号与额度分布</div>
        ${platsHtml}
        <div class="aia-sec-title" style="margin-bottom:8px">异常与预警 (${alerts.length})</div>
        ${alertsHtml}
      `;
      openModal("aiaOverviewMask");
    } catch (err) {
      toast(err.message, true);
    }
  }

  Object.assign(ctx, {
    proxySelectOptionsHtml,
    applyProviderToProfileEditor,
    renderBindProfileSelect,
    teardownProfileModalExtension,
    openAddAccountModal,
    setAddModalTab,
    openEditAccountModal,
    openOverviewModal,
  });
})();
