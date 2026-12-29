/* ============================================================================
 * AI 多账号与额度工作台 — 内嵌投屏视口模块 (Binary WebSocket LiveView Client)
 * ============================================================================ */
(function initAiAccountsEmbed() {
  "use strict";

  const ctx = window.__aia;
  const { aia, embed } = ctx;

  function clearFrameCache() {
    for (const bmp of embed.frameCache.values()) {
      try { bmp.close(); } catch (_) {}
    }
    embed.frameCache.clear();
  }

  function storeCachedFrame(accountId, bmp) {
    if (!accountId || !bmp) return;
    const prev = embed.frameCache.get(accountId);
    if (prev && prev !== bmp) {
      try { prev.close(); } catch (_) {}
    }
    embed.frameCache.delete(accountId);
    embed.frameCache.set(accountId, bmp);
    while (embed.frameCache.size > 10) {
      const oldestKey = embed.frameCache.keys().next().value;
      const oldBmp = embed.frameCache.get(oldestKey);
      embed.frameCache.delete(oldestKey);
      try { oldBmp?.close(); } catch (_) {}
    }
  }

  function paintCachedFrame(accountId) {
    const bmp = embed.frameCache.get(accountId);
    const canvas = $("aiaEmbedCanvas");
    if (!bmp || !canvas) return false;
    try {
      if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
        canvas.width = bmp.width;
        canvas.height = bmp.height;
      }
      const ctx2d = canvas.getContext("2d", { alpha: false });
      ctx2d.drawImage(bmp, 0, 0);
      return true;
    } catch (_) {
      embed.frameCache.delete(accountId);
      return false;
    }
  }

  function releaseAllEmbedRelays() {
    const pids = new Set(embed.touchedProfiles);
    if (embed.profileId) pids.add(embed.profileId);
    if (embed.lastStreamProfileId) pids.add(embed.lastStreamProfileId);
    embed.touchedProfiles.clear();
    embed.lastStreamProfileId = "";
    for (const pid of pids) {
      api(`/profiles/${encodeURIComponent(pid)}/live`, { method: "DELETE" }).catch(() => {});
    }
  }

  function teardownEmbedStream({ releaseIdleRelay = false } = {}) {
    embed.connectSeq += 1;
    if (embed.reconnectTimer) {
      clearTimeout(embed.reconnectTimer);
      embed.reconnectTimer = null;
    }
    if (embed.resizeTimer) {
      clearTimeout(embed.resizeTimer);
      embed.resizeTimer = null;
    }
    if (embed.moveRaf) {
      cancelAnimationFrame(embed.moveRaf);
      embed.moveRaf = 0;
    }
    if (embed.wheelRaf) {
      cancelAnimationFrame(embed.wheelRaf);
      embed.wheelRaf = 0;
    }
    embed.pendingMove = null;
    embed.wheelAcc = null;
    embed.latestBuf = null;
    if (embed.ws) {
      const old = embed.ws;
      embed.ws = null;
      old.onopen = old.onmessage = old.onerror = old.onclose = null;
      try { old.close(); } catch (_) {}
    }
    embed.profileId = "";
    embed.targetId = "";
    if (releaseIdleRelay) {
      releaseAllEmbedRelays();
    }
  }

  function setEmbedStatus(text, isLive = false) {
    const el = $("aiaEmbedStatus");
    if (!el) return;
    el.textContent = text;
    el.classList.toggle("live", isLive);
  }

  function applyEmbedMeta(meta) {
    if (!meta) return;
    if (meta.target_id) embed.targetId = meta.target_id;
    if (meta.viewport?.width && meta.viewport?.height) {
      embed.deviceWidth = meta.viewport.width;
      embed.deviceHeight = meta.viewport.height;
    }
    const urlInput = $("aiaEmbedUrlInput");
    if (meta.url && urlInput && document.activeElement !== urlInput) {
      urlInput.value = meta.url;
    }
    if (Array.isArray(meta.tabs) && $("aiaEmbedTabs")) {
      const tabsEl = $("aiaEmbedTabs");
      const sig = meta.tabs.map((t) => `${t.target_id}:${t.active ? 1 : 0}:${t.title || t.url || ""}`).join("|");
      if (tabsEl.dataset.sig !== sig) {
        tabsEl.dataset.sig = sig;
        const tabsHtml = meta.tabs.map((t) => {
          const label = String(t.title || t.url || "新标签页").slice(0, 26);
          return `<div class="aia-embed-tab ${t.active ? "active" : ""}" role="tab" aria-selected="${t.active ? "true" : "false"}" data-aia-tab="${esc(t.target_id)}" title="${esc(t.url || label)}">
            <span class="aia-embed-tab-title">${esc(label)}</span>
            <button type="button" class="aia-embed-tab-x" data-aia-tab-close="${esc(t.target_id)}" title="关闭标签页" aria-label="关闭标签页"><svg class="i"><use href="#i-x"/></svg></button>
          </div>`;
        }).join("");
        tabsEl.innerHTML = `${tabsHtml}<button type="button" class="aia-embed-tab-add" data-aia-tab-new="1" title="新建标签页" aria-label="新建标签页"><svg class="i"><use href="#i-plus"/></svg></button>`;
      }
    }
  }

  async function pumpEmbedFrames() {
    if (embed.decoding) return;
    embed.decoding = true;
    const canvas = $("aiaEmbedCanvas");
    if (!canvas) { embed.decoding = false; return; }
    const ctx2d = canvas.getContext("2d", { alpha: false });
    try {
      while (embed.latestBuf) {
        const buf = embed.latestBuf;
        embed.latestBuf = null;
        if (buf.byteLength < 8) continue;
        const metaLen = new DataView(buf, 0, 4).getUint32(0, false);
        if (4 + metaLen >= buf.byteLength) continue;
        let header;
        try {
          header = JSON.parse(embed.decoder.decode(new Uint8Array(buf, 4, metaLen)));
        } catch (_) { continue; }
        if (header.w > 0 && header.h > 0) {
          embed.deviceWidth = header.w;
          embed.deviceHeight = header.h;
        }
        const urlInput = $("aiaEmbedUrlInput");
        if (header.url && urlInput && document.activeElement !== urlInput) {
          urlInput.value = header.url;
        }
        const blob = new Blob([new Uint8Array(buf, 4 + metaLen)], { type: "image/jpeg" });
        if (typeof createImageBitmap === "function") {
          const source = embed.ws;
          const accountAtDecode = aia.embedAccountId;
          const bmp = await createImageBitmap(blob);
          if (source !== embed.ws) {
            bmp.close();
            continue;
          }
          const needResize = canvas.width === 0 || canvas.height === 0
            || Math.abs((bmp.width / bmp.height) - (canvas.width / canvas.height)) > 0.015
            || bmp.width > canvas.width;
          if (needResize) {
            canvas.width = bmp.width;
            canvas.height = bmp.height;
          }
          ctx2d.drawImage(bmp, 0, 0, canvas.width, canvas.height);
          storeCachedFrame(accountAtDecode, bmp);
        }
        const overlay = $("aiaEmbedOverlay");
        if (overlay) {
          overlay.hidden = true;
          overlay.classList.remove("subtle");
        }
        setEmbedStatus("实时投屏", true);
      }
    } catch (_) {
      /* ignore transient decode errors */
    } finally {
      embed.decoding = false;
      if (embed.latestBuf) pumpEmbedFrames();
    }
  }

  function ensureEmbedResizeObserver() {
    if (embed.resizeObserver || typeof ResizeObserver !== "function") return;
    const wrap = $("aiaEmbedCanvasWrap");
    if (!wrap) return;
    embed.resizeObserver = new ResizeObserver(() => {
      if (!aia.pageOpen || !embed.profileId || !embed.ws || embed.ws.readyState !== WebSocket.OPEN) return;
      if (performance.now() - embed.connectedAt < 800) return;
      const w = Math.max(500, Math.round(wrap.clientWidth || 0));
      const h = Math.max(360, Math.round(wrap.clientHeight || 0));
      if (!w || !h) return;
      if (Math.abs(w - embed.lastFitW) <= 28 && Math.abs(h - embed.lastFitH) <= 28) return;
      clearTimeout(embed.resizeTimer);
      embed.resizeTimer = setTimeout(() => {
        if (!aia.pageOpen || !embed.profileId || !embed.ws || embed.ws.readyState !== WebSocket.OPEN) return;
        embed.lastFitW = w;
        embed.lastFitH = h;
        const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
        embedControl("fit_viewport", { width: w, height: h, dpr, quality: 85 });
      }, 350);
    });
    embed.resizeObserver.observe(wrap);
  }

  // A profile can host multiple providers. Keep project tabs intact and never use
  // shared sign-in domains (e.g. accounts.google.com) to identify a provider.
  async function providerTab(acc, isCurrent, { cold = false, activate = false } = {}) {
    if (!acc.entry_url) return "";
    const entry = new URL(acc.entry_url);
    const custom = ctx.providerById(acc.provider_id)?.is_custom;
    const path = `/profiles/${encodeURIComponent(acc.profile_id)}/pages`;
    const matches = (tab) => {
      try {
        const url = new URL(tab.url);
        return url.origin === entry.origin && (!custom || url.href === entry.href);
      } catch (_) { return false; }
    };
    // A just-launched Chromium may still expose an empty target before the startup URL.
    for (let attempt = 0; isCurrent(); attempt++) {
      const { pages = [] } = await api(path);
      if (!isCurrent()) return "";
      const tab = pages.find(matches);
      if (tab) {
        if (activate) await api(path + "/activate", {
          method: "POST", body: JSON.stringify({ target_id: tab.target_id }),
        });
        return tab.target_id;
      }
      if (!cold || attempt >= 6 || pages.some((p) => /^https?:/.test(p.url))) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!isCurrent()) return "";
    const created = await api(path, {
      method: "POST", body: JSON.stringify({ url: entry.href, background: !activate }),
    });
    return created.target_id;
  }

  async function connectEmbedStream(acc, cold = false) {
    const profileId = acc.profile_id;
    teardownEmbedStream();
    const cseq = ++embed.connectSeq;
    embed.profileId = profileId;
    embed.lastStreamProfileId = profileId;
    embed.touchedProfiles.add(profileId);
    embed.connectedAt = performance.now();
    ensureEmbedResizeObserver();

    const hadCached = paintCachedFrame(acc.id);
    if (!hadCached) {
      $("aiaEmbedCanvas").width = 0;
      $("aiaEmbedUrlInput").value = "";
      const tabsEl = $("aiaEmbedTabs");
      if (tabsEl) {
        tabsEl.dataset.sig = "";
        tabsEl.replaceChildren();
      }
    }
    const overlay = $("aiaEmbedOverlay");
    if (overlay) {
      overlay.hidden = false;
      overlay.classList.toggle("subtle", hadCached);
      $("aiaEmbedOverlayText").textContent = hadCached ? "秒切同步实时画面…" : "正在连接隔离浏览器实时视口…";
    }
    setEmbedStatus(hadCached ? "秒切中…" : "连接中…", false);
    try {
      const wrap = $("aiaEmbedCanvasWrap");
      const sw = Math.max(640, Math.round(wrap?.clientWidth || 1080));
      const sh = Math.max(420, Math.round(wrap?.clientHeight || 720));
      const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
      embed.lastFitW = sw;
      embed.lastFitH = sh;
      const current = () => cseq === embed.connectSeq && aia.pageOpen && aia.activeAccountId === acc.id;
      const targetId = await providerTab(acc, current, { cold });
      if (!current()) return;
      const sess = await api(`/profiles/${encodeURIComponent(profileId)}/live/session`, {
        method: "POST",
        body: JSON.stringify({ width: sw, height: sh, dpr, quality: 85, target_id: targetId }),
      });
      if (cseq !== embed.connectSeq || !aia.pageOpen || embed.profileId !== profileId) return;
      applyEmbedMeta(sess);
      const wsUrl = sess.ws_url || "";
      if (!wsUrl) {
        embed.profileId = "";
        setEmbedStatus("投屏不可用", false);
        return;
      }
      if (embed.ws) {
        const stale = embed.ws;
        embed.ws = null;
        stale.onopen = stale.onmessage = stale.onerror = stale.onclose = null;
        try { stale.close(); } catch (_) {}
      }
      const ws = new WebSocket(wsUrl);
      ws.binaryType = "arraybuffer";
      embed.ws = ws;
      embed.connectedAt = performance.now();
      ws.onopen = () => {
        if (embed.ws === ws) setEmbedStatus("已连接", true);
      };
      ws.onmessage = (ev) => {
        if (embed.ws !== ws) return;
        if (ev.data instanceof ArrayBuffer) {
          embed.latestBuf = ev.data;
          pumpEmbedFrames();
        } else if (typeof ev.data === "string") {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === "meta") applyEmbedMeta(msg);
          } catch (_) {}
        }
      };
      ws.onclose = () => {
        if (embed.ws === ws) {
          embed.ws = null;
          embed.profileId = "";
          setEmbedStatus("连接已断开", false);
        }
      };
    } catch (err) {
      if (cseq !== embed.connectSeq || embed.profileId !== profileId) return;
      embed.profileId = "";
      setEmbedStatus("连接失败", false);
      if (overlay) overlay.classList.remove("subtle");
      if ($("aiaEmbedOverlayText")) $("aiaEmbedOverlayText").textContent = err.message || "无法连接实时视口";
    }
  }

  function embedCoords(ev) {
    const canvas = $("aiaEmbedCanvas");
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: 0, y: 0 };
    const ratioCanvas = canvas.width && canvas.height ? canvas.width / canvas.height : (embed.deviceWidth / embed.deviceHeight);
    const ratioRect = rect.width / rect.height;
    let drawW = rect.width;
    let drawH = rect.height;
    let offX = 0;
    let offY = 0;
    if (ratioRect > ratioCanvas) {
      drawW = rect.height * ratioCanvas;
      offX = (rect.width - drawW) / 2;
    } else {
      drawH = rect.width / ratioCanvas;
      offY = (rect.height - drawH) / 2;
    }
    const x = Math.max(0, Math.min(embed.deviceWidth, ((ev.clientX - rect.left - offX) / drawW) * embed.deviceWidth));
    const y = Math.max(0, Math.min(embed.deviceHeight, ((ev.clientY - rect.top - offY) / drawH) * embed.deviceHeight));
    return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
  }

  function embedSendInput(events) {
    if (!embed.profileId || !events.length) return;
    if (embed.ws && embed.ws.readyState === WebSocket.OPEN) {
      embed.ws.send(JSON.stringify({ type: "input", events }));
    }
  }

  function embedControl(action, extra = {}) {
    if (!embed.profileId) return;
    if (embed.ws && embed.ws.readyState === WebSocket.OPEN) {
      embed.ws.send(JSON.stringify({ type: "control", action, ...extra }));
      return;
    }
    api(`/profiles/${encodeURIComponent(embed.profileId)}/live/control`, {
      method: "POST",
      body: JSON.stringify({ action, ...extra }),
    }).then(applyEmbedMeta).catch((err) => toast(err.message, true));
  }

  function bindEmbedCanvasInput() {
    const canvas = $("aiaEmbedCanvas");
    const ime = $("aiaEmbedImeInput");
    if (!canvas) return;

    const mods = (ev) => (ev.altKey ? 1 : 0) | (ev.ctrlKey ? 2 : 0) | (ev.metaKey ? 4 : 0) | (ev.shiftKey ? 8 : 0);
    const btnName = (b) => (b === 2 ? "right" : b === 1 ? "middle" : "left");

    canvas.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      canvas.focus({ preventScroll: true });
      if (ime) ime.focus({ preventScroll: true });
      const { x, y } = embedCoords(ev);
      embedSendInput([{ kind: "mouse", type: "mousePressed", x, y, button: btnName(ev.button), clickCount: ev.detail || 1, modifiers: mods(ev) }]);
    });
    canvas.addEventListener("pointerup", (ev) => {
      const { x, y } = embedCoords(ev);
      embedSendInput([{ kind: "mouse", type: "mouseReleased", x, y, button: btnName(ev.button), clickCount: ev.detail || 1, modifiers: mods(ev) }]);
    });
    canvas.addEventListener("pointermove", (ev) => {
      embed.pendingMove = { ...embedCoords(ev), modifiers: mods(ev) };
      if (!embed.moveRaf) {
        embed.moveRaf = requestAnimationFrame(() => {
          embed.moveRaf = 0;
          if (!embed.pendingMove) return;
          const m = embed.pendingMove;
          embed.pendingMove = null;
          embedSendInput([{ kind: "mouse", type: "mouseMoved", x: m.x, y: m.y, button: "none", modifiers: m.modifiers }]);
        });
      }
    });
    canvas.addEventListener("contextmenu", (ev) => ev.preventDefault());
    canvas.addEventListener("wheel", (ev) => {
      ev.preventDefault();
      const pos = embedCoords(ev);
      if (!embed.wheelAcc) embed.wheelAcc = { x: pos.x, y: pos.y, dx: 0, dy: 0, modifiers: mods(ev) };
      embed.wheelAcc.dx += ev.deltaX;
      embed.wheelAcc.dy += ev.deltaY;
      if (!embed.wheelRaf) {
        embed.wheelRaf = requestAnimationFrame(() => {
          embed.wheelRaf = 0;
          const w = embed.wheelAcc;
          embed.wheelAcc = null;
          if (w) embedSendInput([{ kind: "wheel", x: w.x, y: w.y, deltaX: Math.round(w.dx), deltaY: Math.round(w.dy), modifiers: w.modifiers }]);
        });
      }
    }, { passive: false });

    const onKeyDown = (ev) => {
      if (embed.composing || ev.isComposing || ev.keyCode === 229) return;
      // Preserve global quick-switch shortcuts (Cmd/Ctrl + 1..9 / [ / ]) even while inside embedded browser
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && /^[1-9\[\]]$/.test(ev.key)) return;
      const key = ev.key;
      const lower = key.toLowerCase();
      // Let browser fire native paste event on IME sink so clipboard text flows via insertText
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && lower === "v") return;

      const vk = ev.keyCode || ev.which;
      const m = mods(ev);
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey) {
        const cmdMap = {
          a: "selectAll",
          c: "copy",
          x: "cut",
          z: ev.shiftKey ? "redo" : "undo",
          y: "redo",
        };
        const cmd = cmdMap[lower];
        if (cmd) {
          ev.preventDefault();
          embedSendInput([{
            kind: "key",
            type: "rawKeyDown",
            key,
            code: ev.code,
            windowsVirtualKeyCode: vk,
            modifiers: m,
            commands: [cmd],
          }]);
          return;
        }
      }

      ev.preventDefault();
      const isPrintable = key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey;
      if (isPrintable) {
        embedSendInput([
          { kind: "key", type: "rawKeyDown", key, code: ev.code, windowsVirtualKeyCode: vk, modifiers: m },
          { kind: "key", type: "char", key, code: ev.code, text: key, unmodifiedText: key, windowsVirtualKeyCode: vk, modifiers: m },
        ]);
      } else {
        const batch = [{ kind: "key", type: "rawKeyDown", key, code: ev.code, windowsVirtualKeyCode: vk, modifiers: m }];
        if (key === "Enter") {
          batch.push({ kind: "key", type: "char", text: "\r", unmodifiedText: "\r", key: "Enter", windowsVirtualKeyCode: 13, modifiers: m });
        }
        embedSendInput(batch);
      }
    };
    const onKeyUp = (ev) => {
      if (embed.composing || ev.isComposing) return;
      embedSendInput([{ kind: "key", type: "keyUp", key: ev.key, code: ev.code, windowsVirtualKeyCode: ev.keyCode || ev.which, modifiers: mods(ev) }]);
    };
    const onPaste = (ev) => {
      const txt = ev.clipboardData?.getData("text");
      if (txt) {
        ev.preventDefault();
        embedSendInput([{ kind: "insertText", text: txt }]);
      }
    };

    canvas.addEventListener("keydown", onKeyDown);
    canvas.addEventListener("keyup", onKeyUp);
    canvas.addEventListener("paste", onPaste);
    if (ime) {
      ime.addEventListener("compositionstart", () => { embed.composing = true; });
      ime.addEventListener("compositionend", (ev) => {
        embed.composing = false;
        const txt = ev.data || ime.value;
        ime.value = "";
        if (txt) embedSendInput([{ kind: "insertText", text: txt }]);
      });
      ime.addEventListener("paste", onPaste);
      ime.addEventListener("keydown", onKeyDown);
      ime.addEventListener("keyup", onKeyUp);
    }
  }

  Object.assign(ctx, {
    clearFrameCache,
    storeCachedFrame,
    paintCachedFrame,
    releaseAllEmbedRelays,
    teardownEmbedStream,
    setEmbedStatus,
    applyEmbedMeta,
    pumpEmbedFrames,
    ensureEmbedResizeObserver,
    providerTab,
    connectEmbedStream,
    embedCoords,
    embedSendInput,
    embedControl,
    bindEmbedCanvasInput,
  });
})();
