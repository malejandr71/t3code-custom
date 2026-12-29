const AGENT_LOGO_SRC = {
  claude: "/assets/agents/claude.png",
  codex: "/assets/agents/codex.png",
  antigravity: "/assets/agents/antigravity.png",
  cursor: "/assets/agents/cursor.png",
  windsurf: "/assets/ai-providers/windsurf.svg",
  openclaw: "/assets/ai-providers/openclaw.svg",
};
function agentLogoImg(a) {
  const src = AGENT_LOGO_SRC[a?.id];
  if (src) return `<img src="${src}" alt="" width="22" height="22" loading="lazy" class="${a.id === "windsurf" ? "is-mono" : ""}">`;
  return `<span class="km-logo-txt">${esc(String(a?.name || "?").slice(0, 1).toUpperCase())}</span>`;
}

function renderAgentSkillsList(data) {
  const box = $("agentSkillsList");
  if (!box) return;
  if ($("helpMcpCmd") && data?.mcp_command) {
    $("helpMcpCmd").textContent = data.mcp_command;
  }
  const agents = Array.isArray(data?.agents) ? data.agents : [];
  if (!agents.length) {
    box.innerHTML = `<div class="st-row-desc">暂无可检测的外部 Agent</div>`;
    return;
  }
  const pathWarn = data?.bin_installed && data?.bin_in_path === false
    ? `<div class="st-row-desc" style="margin-bottom:8px;color:var(--warn)">提示：CLI 入口已写入 <code class="mono">${esc(data.bin_path || "~/.local/bin/moltskin-browser")}</code>，如终端提示找不到命令，请将 <code class="mono">~/.local/bin</code> 加入系统 PATH。</div>`
    : "";
  const toolsetLabels = { safe: "最小权限", core: "标准权限", full: "完整权限" };
  box.innerHTML = pathWarn + agents.map(a => {
    const legacyMaster = Boolean(a.mcp_installed && !a.mcp_scoped);
    const dotClass = a.installed
      ? (a.skill_outdated || a.symlink_broken || legacyMaster ? "warn" : "ok")
      : "";
    const skillBtn = a.installed
      ? (a.skill_outdated || a.symlink_broken
        ? `<button class="btn small" type="button" data-agent-skill-install="${esc(a.id)}">更新 Skill</button>`
        : `<span class="km-state ok">Skill 已接入</span>`)
      : `<button class="btn small" type="button" data-agent-skill-install="${esc(a.id)}">安装 Skill</button>`;
    let mcpBtn = "";
    let secPill = "";
    if (a.mcp_supported) {
      if (a.mcp_installed) {
        if (a.mcp_scoped) {
          const tsName = toolsetLabels[a.mcp_toolset] || "最小权限";
          const pillTone = a.mcp_toolset === "full" ? "warn" : "ok";
          const prefixTxt = a.mcp_token_prefix ? ` · ${a.mcp_token_prefix}…` : "";
          secPill = `<span class="km-sec-pill ${pillTone}">${esc(tsName)}<span class="mono" data-no-i18n>${esc(prefixTxt)}</span></span>`;
          mcpBtn = `<button class="btn small ghost" type="button" style="margin-left:6px" data-agent-mcp-install="${esc(a.id)}" title="按上方权限档位重新签发 MCP 令牌">更新权限</button>`;
        } else {
          secPill = `<span class="km-sec-pill warn">旧版主令牌 · 建议降权</span>`;
          mcpBtn = `<button class="btn small" type="button" style="margin-left:6px" data-agent-mcp-install="${esc(a.id)}">切换受限令牌</button>`;
        }
      } else {
        mcpBtn = `<button class="btn small" type="button" style="margin-left:6px" data-agent-mcp-install="${esc(a.id)}">安全接入 MCP</button>`;
      }
    }
    const hint = a.detected ? "已检测到本机配置目录" : "未检测到配置目录（点击安装会自动创建）";
    const extraInfo = Array.isArray(a.extra_skill_paths) && a.extra_skill_paths.length
      ? ` · 同步 ${a.extra_skill_paths.join(", ")}`
      : "";
    return `
      <div class="km-row">
        <div class="km-main">
          <span class="km-logo" aria-hidden="true">${agentLogoImg(a)}<span class="km-dot ${dotClass}"></span></span>
          <div class="km-info">
            <div class="km-title">
              <span class="km-ver">${esc(a.name)}</span>
              ${secPill}
              <span class="km-channel">${esc(hint)}</span>
            </div>
            <div class="km-desc mono">${esc((a.skill_path || "") + extraInfo)}</div>
          </div>
        </div>
        <div class="km-act">${skillBtn}${mcpBtn}</div>
      </div>`;
  }).join("");
}

document.addEventListener("click", (ev) => {
  const target = ev.target && ev.target.closest ? ev.target : null;
  if (!target) return;
  const instK = target.closest("[data-kernel-install]");
  if (instK) { installKernelVersion(instK.dataset.kernelInstall); return; }
  const uninstK = target.closest("[data-kernel-uninstall]");
  if (uninstK) { uninstallKernelVersion(uninstK.dataset.kernelUninstall); return; }
  const instA = target.closest("[data-agent-skill-install]");
  if (instA) { installAgentSkills([instA.dataset.agentSkillInstall]); return; }
  const instMcp = target.closest("[data-agent-mcp-install]");
  if (instMcp) { installAgentMcp([instMcp.dataset.agentMcpInstall]); return; }
  const revokeTok = target.closest("[data-revoke-ai-token]");
  if (revokeTok) { revokeAiScopedToken(revokeTok.dataset.revokeAiToken); }
});

function selectedAgentMcpToolset() {
  const val = $("agentMcpToolsetSelect")?.value || "safe";
  return ["safe", "core", "full"].includes(val) ? val : "safe";
}

let _aiDiscoverMissingIds = [];

function renderAiDiscoverBanner(data) {
  const banner = $("aiDiscoverBanner");
  if (!banner) return;
  const agents = Array.isArray(data?.agents) ? data.agents : [];
  const missing = agents.filter((a) => a.detected && !a.installed);
  _aiDiscoverMissingIds = missing.map((a) => a.id);
  if (data?.banner_dismissed || !missing.length) {
    banner.hidden = true;
    return;
  }
  const namesEl = $("aiDiscoverAgents");
  if (namesEl) {
    namesEl.textContent = missing.map((a) => a.name).join(" · ");
  }
  banner.hidden = false;
}

async function loadAgentSkills(silent = true) {
  try {
    const data = await api("/agent-skills");
    renderAgentSkillsList(data);
    renderAiDiscoverBanner(data);
  } catch (err) {
    if (!silent) toast(err.message, true);
  }
}

async function installAgentSkills(targets = null) {
  try {
    const toolset = selectedAgentMcpToolset();
    const payload = targets
      ? { targets, install_mcp: true, toolset, use_scoped_token: true }
      : { install_mcp: true, toolset, use_scoped_token: true };
    const data = await api("/agent-skills/install", { method: "POST", body: JSON.stringify(payload) });
    renderAgentSkillsList(data);
    renderAiDiscoverBanner(data);
    loadAiScopedTokens(true);
    toast(targets
      ? `已为 ${targets.join(", ")} 安装 Skill 并签发受限 MCP 令牌（${toolset}）`
      : `已为外部 AI Agent 一键安全接入 Skill 与受限 MCP 令牌（${toolset}）`);
  } catch (err) {
    toast(err.message, true);
  }
}

if ($("aiDiscoverConnectBtn")) {
  $("aiDiscoverConnectBtn").addEventListener("click", async () => {
    const btn = $("aiDiscoverConnectBtn");
    btn.disabled = true;
    try {
      const targets = _aiDiscoverMissingIds.length ? [..._aiDiscoverMissingIds] : null;
      const payload = targets
        ? { targets, install_mcp: false, auto_sync: true }
        : { install_mcp: false, auto_sync: true };
      const data = await api("/agent-skills/install", { method: "POST", body: JSON.stringify(payload) });
      renderAgentSkillsList(data);
      renderAiDiscoverBanner(data);
      toast("已为本机 AI 工具注册只读技能与 CLI，打开 Codex / Claude Code 即可直接使用");
    } catch (err) {
      toast(err.message || "接入失败", true);
    } finally {
      btn.disabled = false;
    }
  });
}

if ($("aiDiscoverDismissBtn")) {
  $("aiDiscoverDismissBtn").addEventListener("click", async () => {
    const banner = $("aiDiscoverBanner");
    if (banner) banner.hidden = true;
    try {
      await api("/agent-skills/preferences", {
        method: "POST",
        body: JSON.stringify({ banner_dismissed: true }),
      });
    } catch (_) { /* ignore */ }
  });
}

setTimeout(() => { loadAgentSkills(true); }, 600);

async function installAgentMcp(targets = null) {
  try {
    const toolset = selectedAgentMcpToolset();
    const payload = targets
      ? { targets, toolset, use_scoped_token: true }
      : { toolset, use_scoped_token: true };
    const data = await api("/agent-skills/install-mcp", { method: "POST", body: JSON.stringify(payload) });
    renderAgentSkillsList(data);
    loadAiScopedTokens(true);
    toast(targets
      ? `已为 ${targets.join(", ")} 写入受限 MCP 令牌（${toolset}）`
      : `已为外部 AI Agent 写入受限 MCP 令牌（${toolset}）`);
  } catch (err) {
    toast(err.message, true);
  }
}

if ($("installAllAgentSkillsBtn")) {
  $("installAllAgentSkillsBtn").addEventListener("click", () => installAgentSkills(null));
}

/* ---------------- 外部 AI 安全权限与受限令牌管理 ---------------- */
let _aiBlockedProfileIds = new Set();
let _aiScopedTokensCache = [];

const AI_SCOPE_LABELS = {
  "browser-control": "页面操控",
  evaluate: "JS 执行与抓包",
  cookies: "Cookie 读写",
  vault: "密码库",
  update: "系统更新",
  admin: "全部管理",
};

async function saveAiSecuritySwitch(key, value) {
  try {
    const saved = await api("/settings", { method: "PUT", body: JSON.stringify({ [key]: Boolean(value) }) });
    if (saved) settingsCache = saved;
    const labels = {
      ai_block_external_secret_routes: value ? "已开启外部 AI 凭据与备份接口硬拦截" : "已关闭外部 AI 凭据接口硬拦截（不推荐）",
      ai_redact_page_secrets: value ? "已开启网页快照敏感密钥自动脱敏" : "已关闭网页快照敏感密钥自动脱敏",
      ai_protect_default_browser: value ? "已禁止外部 AI 操作默认主浏览器" : "已允许外部 AI 操作默认主浏览器",
    };
    toast(labels[key] || "AI 安全设置已更新");
  } catch (err) {
    toast(err.message || "保存失败", true);
    loadSettings();
  }
}

function _aiCandidateProfiles() {
  return (Array.isArray(state.profiles) ? state.profiles : []).filter(
    (p) => p && p.id && p.id !== "pf_default_personal"
  );
}

function renderAiSecurityProfiles() {
  const lockBox = $("aiBlockedProfilesList");
  const mintBox = $("aiNewTokenProfilesList");
  const countEl = $("aiBlockedProfilesCount");
  const list = _aiCandidateProfiles();
  if (countEl) countEl.textContent = String(_aiBlockedProfileIds.size);

  if (lockBox) {
    if (!list.length) {
      lockBox.innerHTML = `<span class="st-row-desc">暂无可锁定的独立窗口</span>`;
    } else {
      lockBox.innerHTML = list.map((p) => {
        const locked = _aiBlockedProfileIds.has(p.id);
        const seq = p.sequence ? `#${p.sequence} ` : "";
        return `<label class="ai-lock-chip ${locked ? "is-locked" : ""}">
          <input type="checkbox" data-ai-block-profile="${esc(p.id)}" ${locked ? "checked" : ""}>
          <span data-no-i18n>${esc(seq + (p.name || p.id))}</span>
        </label>`;
      }).join("");
    }
  }

  if (mintBox) {
    const prevPicked = new Set(
      Array.from(mintBox.querySelectorAll("input[data-ai-mint-profile]:checked")).map((el) => el.dataset.aiMintProfile)
    );
    if (!list.length) {
      mintBox.innerHTML = `<span class="st-row-desc">暂无独立窗口</span>`;
    } else {
      mintBox.innerHTML = list.map((p) => {
        const picked = prevPicked.has(p.id);
        const seq = p.sequence ? `#${p.sequence} ` : "";
        return `<label class="ai-lock-chip ${picked ? "is-picked" : ""}">
          <input type="checkbox" data-ai-mint-profile="${esc(p.id)}" ${picked ? "checked" : ""}>
          <span data-no-i18n>${esc(seq + (p.name || p.id))}</span>
        </label>`;
      }).join("");
    }
  }
}

$("aiBlockedProfilesList")?.addEventListener("change", async (ev) => {
  const cb = ev.target.closest("input[data-ai-block-profile]");
  if (!cb) return;
  const pid = cb.dataset.aiBlockProfile;
  if (!pid) return;
  if (cb.checked) _aiBlockedProfileIds.add(pid);
  else _aiBlockedProfileIds.delete(pid);
  const chip = cb.closest(".ai-lock-chip");
  if (chip) chip.classList.toggle("is-locked", cb.checked);
  if ($("aiBlockedProfilesCount")) $("aiBlockedProfilesCount").textContent = String(_aiBlockedProfileIds.size);
  try {
    const saved = await api("/settings", {
      method: "PUT",
      body: JSON.stringify({ ai_blocked_profile_ids: Array.from(_aiBlockedProfileIds) }),
    });
    if (saved) settingsCache = saved;
    toast(cb.checked ? "已将该窗口加入外部 AI 隔离保护" : "已解除该窗口的外部 AI 隔离保护");
  } catch (err) {
    toast(err.message || "保存失败", true);
    loadSettings();
  }
});

$("aiNewTokenProfilesList")?.addEventListener("change", (ev) => {
  const cb = ev.target.closest("input[data-ai-mint-profile]");
  if (!cb) return;
  const chip = cb.closest(".ai-lock-chip");
  if (chip) chip.classList.toggle("is-picked", cb.checked);
});

function renderAiScopedTokens(tokens) {
  const box = $("aiScopedTokensList");
  if (!box) return;
  const items = (Array.isArray(tokens) ? tokens : []).filter((t) => t && t.active !== false);
  if (!items.length) {
    box.innerHTML = `<div class="st-row-desc">暂无已签发的受限令牌，点击上方「一键安全接入」或下方表单即可签发</div>`;
    return;
  }
  const profNameById = new Map(_aiCandidateProfiles().map((p) => [p.id, p.name || p.id]));
  box.innerHTML = items.map((t) => {
    const scopes = Array.isArray(t.scopes) ? t.scopes : [];
    const scopeBadges = scopes.map((sc) => {
      const tone = sc === "browser-control" ? "ok" : (sc === "admin" || sc === "vault" ? "warn" : "");
      return `<span class="ai-tok-badge ${tone}">${esc(AI_SCOPE_LABELS[sc] || sc)}</span>`;
    }).join("");
    const pids = Array.isArray(t.profile_ids) ? t.profile_ids : [];
    const aclBadge = pids.length
      ? `<span class="ai-tok-badge" title="${esc(pids.map((id) => profNameById.get(id) || id).join(", "))}">限定 ${pids.length} 个窗口</span>`
      : `<span class="ai-tok-badge">全部未锁定窗口</span>`;
    const expStr = t.expires_at ? `到期 ${fmtTime(t.expires_at)}` : "长期有效";
    const usedStr = t.last_used_at ? `最近使用 ${fmtTime(t.last_used_at)}` : "尚未使用";
    return `<div class="ai-tok-row">
      <div class="ai-tok-main">
        <div class="ai-tok-title">
          <span data-no-i18n>${esc(t.name || t.id)}</span>
          <span class="ai-tok-prefix mono" data-no-i18n>${esc((t.token_prefix || "msk_") + "…")}</span>
        </div>
        <div class="ai-tok-badges">${scopeBadges}${aclBadge}</div>
        <div class="ai-tok-meta" data-no-i18n>${esc(expStr)} · ${esc(usedStr)}</div>
      </div>
      <button class="btn small" type="button" data-revoke-ai-token="${esc(t.id)}">撤销</button>
    </div>`;
  }).join("");
}

async function loadAiScopedTokens(silent = false) {
  try {
    const data = await api("/auth/tokens");
    _aiScopedTokensCache = Array.isArray(data?.tokens) ? data.tokens : [];
    renderAiScopedTokens(_aiScopedTokensCache);
  } catch (err) {
    if (!silent) toast(err.message || "加载令牌列表失败", true);
  }
}

async function revokeAiScopedToken(tokenId) {
  if (!tokenId) return;
  try {
    await api(`/auth/tokens/${encodeURIComponent(tokenId)}`, { method: "DELETE" });
    toast("已撤销该受限令牌，对应外部 AI 将立即失去访问权限");
    await loadAiScopedTokens(true);
    loadAgentSkills(true);
  } catch (err) {
    toast(err.message || "撤销失败", true);
  }
}

$("aiRefreshTokensBtn")?.addEventListener("click", () => loadAiScopedTokens(false));

$("aiMintTokenBtn")?.addEventListener("click", async () => {
  const name = ($("aiNewTokenName")?.value || "").trim();
  if (!name) {
    toast("请先填写令牌名称", true);
    $("aiNewTokenName")?.focus();
    return;
  }
  const scopes = Array.from(document.querySelectorAll("#aiNewTokenScopes input:checked"))
    .map((el) => el.value)
    .filter(Boolean);
  if (!scopes.length) {
    toast("请至少勾选一项权限范围", true);
    return;
  }
  const profile_ids = Array.from(document.querySelectorAll("#aiNewTokenProfilesList input[data-ai-mint-profile]:checked"))
    .map((el) => el.dataset.aiMintProfile)
    .filter(Boolean);
  const expVal = Number($("aiNewTokenExpiry")?.value || 0);
  const payload = { name, scopes, profile_ids };
  if (expVal > 0) payload.expires_in_seconds = expVal;
  const btn = $("aiMintTokenBtn");
  btn.disabled = true;
  try {
    const item = await api("/auth/tokens", { method: "POST", body: JSON.stringify(payload) });
    if ($("aiNewTokenName")) $("aiNewTokenName").value = "";
    if ($("aiMintedTokenInput")) $("aiMintedTokenInput").value = item?.token || "";
    if ($("aiMintedTokenBox")) $("aiMintedTokenBox").hidden = !item?.token;
    toast("受限令牌已签发，请立即复制保存");
    await loadAiScopedTokens(true);
  } catch (err) {
    toast(err.message || "签发令牌失败", true);
  } finally {
    btn.disabled = false;
  }
});

$("aiMintedTokenCopyBtn")?.addEventListener("click", async () => {
  const val = $("aiMintedTokenInput")?.value || "";
  if (!val) return;
  try {
    await navigator.clipboard.writeText(val);
    toast("已复制受限令牌");
  } catch (_) {
    $("aiMintedTokenInput")?.select();
    document.execCommand("copy");
    toast("已复制受限令牌");
  }
});

$("aiMintedTokenCloseBtn")?.addEventListener("click", () => {
  if ($("aiMintedTokenInput")) $("aiMintedTokenInput").value = "";
  if ($("aiMintedTokenBox")) $("aiMintedTokenBox").hidden = true;
});

