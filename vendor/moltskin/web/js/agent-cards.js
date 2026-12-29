/* Side Agent cards & voice: voice dictation, markdown renderer, dataset & interactive confirm cards. */
/* ---------------- Turn Bubbles, Relative Timestamps & Action Toolbars ---------------- */
function formatAgentTurnTime(tsInput) {
  if (!tsInput) return "";
  const d = tsInput instanceof Date ? tsInput : new Date(tsInput);
  if (!Number.isFinite(d.getTime())) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  const lang = (window.MoltskinI18n && window.MoltskinI18n.getLang && window.MoltskinI18n.getLang()) || "zh-CN";
  const isZh = String(lang).startsWith("zh");
  const isTw = lang === "zh-TW";
  if (diffSec < 45) return isTw ? "剛剛" : (isZh ? "刚刚" : "just now");
  if (diffSec < 3600) {
    const m = Math.max(1, Math.floor(diffSec / 60));
    return isTw ? `${m} 分鐘前` : (isZh ? `${m} 分钟前` : `${m}m ago`);
  }
  if (diffSec < 86400) {
    const h = Math.floor(diffSec / 3600);
    return isTw ? `${h} 小時前` : (isZh ? `${h} 小时前` : `${h}h ago`);
  }
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const hm = d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  if (dayStart === todayStart - 86400000) {
    return isZh ? `昨天 ${hm}` : `Yesterday ${hm}`;
  }
  const md = `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}/${md}`;
}

function refreshAgentTurnTimes() {
  document.querySelectorAll("#agentTimeline time.agent-turn-time[data-ts]").forEach((el) => {
    const txt = formatAgentTurnTime(el.dataset.ts);
    if (txt && el.textContent !== txt) el.textContent = txt;
  });
}
setInterval(refreshAgentTurnTimes, 30000);

function flashAgentTurnBtn(btn) {
  if (!btn) return;
  const useEl = btn.querySelector("use");
  const prevHref = useEl ? (useEl.getAttribute("href") || "#i-copy") : "";
  if (useEl) useEl.setAttribute("href", "#i-check");
  btn.classList.add("is-done");
  clearTimeout(btn._flashTimer);
  btn._flashTimer = setTimeout(() => {
    if (useEl && prevHref) useEl.setAttribute("href", prevHref);
    btn.classList.remove("is-done");
  }, 1400);
}

function buildAgentUserTurnEl({ text = "", pinned = [], endpoints = [], media = [], ts = "" } = {}) {
  const isoTs = ts || new Date().toISOString();
  const wrap = document.createElement("div");
  wrap.className = "agent-turn-user";
  wrap._turnPayload = {
    text: String(text || ""),
    pinned: Array.isArray(pinned) ? [...pinned] : [],
    endpoints: Array.isArray(endpoints) ? [...endpoints] : [],
    media: Array.isArray(media) ? [...media] : [],
    ts: isoTs,
  };

  const bubble = document.createElement("div");
  bubble.className = "agent-msg-user";
  bubble.title = "双击可回退并重新编辑";
  const pins = wrap._turnPayload.pinned;
  const eps = wrap._turnPayload.endpoints;
  const mediaParts = renderAgentUserMediaHtml(wrap._turnPayload.media);
  if (pins.length || eps.length || mediaParts.videoPinsHtml || mediaParts.thumbsHtml) {
    const winPinsHtml = pins.map((pid) => {
      const p = state.profiles.find((x) => x.id === pid);
      return `<span class="agent-user-pin">@ ${esc(p ? `#${profileSeq(pid)} ${p.name}` : pid)}</span>`;
    }).join("");
    const epPinsHtml = eps.map((ep) =>
      `<span class="agent-user-pin is-endpoint">⚡ ${esc(ep.title || ep.endpoint || `${ep.platform}/${ep.action}`)}</span>`
    ).join("");
    const allPins = `${winPinsHtml}${epPinsHtml}${mediaParts.videoPinsHtml}`;
    bubble.innerHTML = `${allPins ? `<div class="agent-user-pins">${allPins}</div>` : ""}${mediaParts.thumbsHtml}<div class="agent-msg-user-text">${esc(wrap._turnPayload.text)}</div>`;
  } else {
    const txtDiv = document.createElement("div");
    txtDiv.className = "agent-msg-user-text";
    txtDiv.textContent = wrap._turnPayload.text;
    bubble.appendChild(txtDiv);
  }

  const timeStr = formatAgentTurnTime(isoTs);
  const fullTimeTitle = (() => {
    const d = new Date(isoTs);
    return Number.isFinite(d.getTime()) ? d.toLocaleString() : "";
  })();
  const meta = document.createElement("div");
  meta.className = "agent-user-meta";
  meta.innerHTML = `
    ${timeStr ? `<time class="agent-turn-time" datetime="${esc(isoTs)}" data-ts="${esc(isoTs)}" title="${esc(fullTimeTitle)}">${esc(timeStr)}</time>` : ""}
    <button type="button" class="agent-turn-act" data-user-act="copy" title="复制消息" aria-label="复制消息"><svg class="i" aria-hidden="true"><use href="#i-copy"></use></svg></button>
    <button type="button" class="agent-turn-act" data-user-act="rewind" title="回退并重新编辑此条指令" aria-label="回退并重新编辑"><svg class="i" aria-hidden="true"><use href="#i-undo"></use></svg></button>`;

  wrap.append(bubble, meta);
  return wrap;
}

function _shortAgentModelTag(rawModel) {
  const s = String(rawModel || "").trim();
  if (!s) return "";
  const bare = s.includes("::") ? s.split("::").slice(1).join("::") : s;
  for (const prov of agentState.providers || []) {
    const hit = (prov.models || []).find((m) => m.id === bare);
    if (hit?.label) return hit.label;
  }
  return bare;
}

function extractAgentBotCopyText(botContainer) {
  if (!botContainer) return "";
  if (typeof botContainer._rawMarkdown === "string" && botContainer._rawMarkdown.trim()) {
    return botContainer._rawMarkdown.trim();
  }
  const chunks = [...botContainer.querySelectorAll(".agent-bot-text")]
    .map((el) => (el.innerText || el.textContent || "").trim())
    .filter(Boolean);
  if (chunks.length) return chunks.join("\n\n");
  const steps = [...botContainer.querySelectorAll(".agent-step-body")]
    .map((el) => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  return steps.join("\n");
}

function attachAgentBotMeta(botContainer, { durationMs = 0, model = "", ts = "" } = {}) {
  if (!botContainer) return;
  const hasCopyable = Boolean(
    botContainer.querySelector(".agent-bot-text") ||
    botContainer.querySelector(".agent-step") ||
    botContainer.querySelector(".agent-card, .agent-batch-card, .agent-memory-card")
  );
  if (!hasCopyable) return;
  botContainer.querySelector(":scope > .agent-bot-meta")?.remove();

  const statParts = [];
  if (Number(durationMs) >= 150) {
    statParts.push(`${(Number(durationMs) / 1000).toFixed(1)}s`);
  }
  const modelTag = _shortAgentModelTag(model);
  if (modelTag) statParts.push(modelTag);

  const timeStr = ts ? formatAgentTurnTime(ts) : "";
  const meta = document.createElement("div");
  meta.className = "agent-bot-meta";
  meta.innerHTML = `
    <button type="button" class="agent-turn-act has-label" data-bot-act="copy" title="复制回复内容" aria-label="复制回复内容"><svg class="i" aria-hidden="true"><use href="#i-copy"></use></svg><span>复制</span></button>
    <button type="button" class="agent-turn-act has-label" data-bot-act="regen" title="重新生成本轮回复" aria-label="重新生成"><svg class="i" aria-hidden="true"><use href="#i-refresh"></use></svg><span>重新生成</span></button>
    ${statParts.length ? `<span class="agent-bot-stat">${esc(statParts.join(" · "))}</span>` : ""}
    ${!durationMs && timeStr ? `<time class="agent-turn-time is-bot" datetime="${esc(ts)}" data-ts="${esc(ts)}">${esc(timeStr)}</time>` : ""}`;
  botContainer.appendChild(meta);
}

function scrollAgentBottom() {
  const box = $("agentChatScroll");
  box.scrollTop = box.scrollHeight;
}

const voiceState = {
  recording: false,
  mode: "", // "speech" | "media"
  recog: null,
  mediaRec: null,
  mediaStream: null,
  chunks: [],
  baseText: "",
  finalText: "",
  origPlaceholder: "",
};

function syncComposerActionButtons() {
  const busy = Boolean(agentState.streaming);
  const rec = Boolean(voiceState.recording);
  const sendBtn = $("agentSendBtn");
  const stopBtn = $("agentStopBtn");
  const voiceBtn = $("agentVoiceBtn");
  const hasDraft = Boolean(($("agentInput")?.value || "").trim());
  if (sendBtn) {
    sendBtn.hidden = rec || (busy && !hasDraft);
    sendBtn.title = busy ? "排队发送（本轮结束后自动发送）" : "发送 (Enter)";
  }
  if (stopBtn) {
    stopBtn.hidden = !(busy || rec);
    stopBtn.title = rec ? "停止录音" : "停止生成";
  }
  if (voiceBtn) {
    voiceBtn.classList.toggle("recording", rec);
    voiceBtn.title = rec ? "正在听写（点击完成）" : "语音输入指令";
  }
}

function setAgentStreaming(busy) {
  agentState.streaming = busy;
  syncComposerActionButtons();
}

function getSpeechLangTag() {
  const uiLang = (window.MoltskinI18n && window.MoltskinI18n.getLang && window.MoltskinI18n.getLang()) || "zh-CN";
  const map = {
    "zh-CN": "zh-CN", "zh-TW": "zh-TW", en: "en-US", ja: "ja-JP", ko: "ko-KR",
    ru: "ru-RU", pt: "pt-BR", vi: "vi-VN", de: "de-DE", es: "es-ES", fr: "fr-FR",
    tr: "tr-TR", id: "id-ID", th: "th-TH", uk: "uk-UA", hi: "hi-IN", pl: "pl-PL", it: "it-IT",
    fa: "fa-IR", ar: "ar-SA",
  };
  return map[uiLang] || "zh-CN";
}

function cleanupVoiceMedia() {
  if (voiceState.mediaStream) {
    voiceState.mediaStream.getTracks().forEach((t) => t.stop());
    voiceState.mediaStream = null;
  }
  voiceState.mediaRec = null;
}

async function startMediaRecorderFallback() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast("当前浏览器环境不支持麦克风录音", true);
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    voiceState.mediaStream = stream;
    voiceState.chunks = [];
    const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus"
      : (MediaRecorder.isTypeSupported("audio/mp4") ? "audio/mp4" : "");
    const mr = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    voiceState.mediaRec = mr;
    voiceState.mode = "media";
    voiceState.recording = true;
    const inp = $("agentInput");
    if (inp) {
      voiceState.origPlaceholder = voiceState.origPlaceholder || inp.placeholder;
      inp.placeholder = "正在录音，说完点击右侧红色按钮转写…";
    }
    syncComposerActionButtons();

    mr.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) voiceState.chunks.push(ev.data);
    };
    mr.onstop = async () => {
      const usedMime = mr.mimeType || "audio/webm";
      const blob = new Blob(voiceState.chunks, { type: usedMime });
      cleanupVoiceMedia();
      voiceState.recording = false;
      syncComposerActionButtons();
      if (inp && voiceState.origPlaceholder) inp.placeholder = voiceState.origPlaceholder;
      if (blob.size < 200) return;
      try {
        toast("正在识别语音…");
        const b64 = await new Promise((resolve, reject) => {
          const r = new FileReader();
          r.onloadend = () => resolve(String(r.result || ""));
          r.onerror = reject;
          r.readAsDataURL(blob);
        });
        const res = await api("/agent/transcribe", {
          method: "POST",
          body: JSON.stringify({ audio_base64: b64, mime_type: usedMime, lang: getSpeechLangTag() }),
        });
        if (res?.text && inp) {
          const sep = inp.value && !/\s$/.test(inp.value) ? " " : "";
          inp.value = inp.value + sep + res.text;
          syncAgentComposerInputState();
          inp.focus();
        }
      } catch (err) {
        toast(err.message || "语音识别失败", true);
      }
    };
    mr.start();
  } catch (err) {
    cleanupVoiceMedia();
    voiceState.recording = false;
    syncComposerActionButtons();
    toast("无法访问麦克风，请允许麦克风权限", true);
  }
}

function stopVoiceDictation() {
  if (!voiceState.recording) return;
  if (voiceState.mode === "speech" && voiceState.recog) {
    try { voiceState.recog.stop(); } catch (_) {}
    voiceState.recog = null;
  } else if (voiceState.mode === "media" && voiceState.mediaRec && voiceState.mediaRec.state !== "inactive") {
    try { voiceState.mediaRec.stop(); } catch (_) {}
    return; // mr.onstop resets state after uploading
  }
  voiceState.recording = false;
  const inp = $("agentInput");
  if (inp && voiceState.origPlaceholder) inp.placeholder = voiceState.origPlaceholder;
  syncComposerActionButtons();
  if (inp) inp.focus();
}

function toggleVoiceDictation() {
  if (agentState.streaming) return;
  if (voiceState.recording) {
    stopVoiceDictation();
    return;
  }
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const inp = $("agentInput");
  if (!SR) {
    startMediaRecorderFallback();
    return;
  }
  try {
    const recog = new SR();
    recog.lang = getSpeechLangTag();
    recog.continuous = true;
    recog.interimResults = true;
    voiceState.recog = recog;
    voiceState.mode = "speech";
    voiceState.recording = true;
    voiceState.baseText = inp ? inp.value : "";
    voiceState.finalText = "";
    if (inp) {
      voiceState.origPlaceholder = voiceState.origPlaceholder || inp.placeholder;
      inp.placeholder = "正在听写，直接说话即可转为文字…";
    }
    syncComposerActionButtons();

    recog.onresult = (ev) => {
      let interim = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const seg = ev.results[i][0]?.transcript || "";
        if (ev.results[i].isFinal) voiceState.finalText += seg;
        else interim += seg;
      }
      if (inp) {
        const sep = voiceState.baseText && !/\s$/.test(voiceState.baseText) ? " " : "";
        inp.value = voiceState.baseText + (voiceState.finalText || interim ? sep : "") + voiceState.finalText + interim;
        syncAgentComposerInputState();
      }
    };
    recog.onerror = (ev) => {
      const code = ev?.error || "";
      voiceState.recog = null;
      voiceState.recording = false;
      if (inp && voiceState.origPlaceholder) inp.placeholder = voiceState.origPlaceholder;
      syncComposerActionButtons();
      if (code === "network" || code === "service-not-allowed") {
        startMediaRecorderFallback();
        return;
      }
      if (code && code !== "aborted" && code !== "no-speech") {
        toast(code === "not-allowed" ? "请在系统或浏览器中允许麦克风权限" : `语音听写中断：${code}`, true);
      }
    };
    recog.onend = () => {
      if (voiceState.mode === "speech" && voiceState.recording) {
        voiceState.recording = false;
        voiceState.recog = null;
        if (inp && voiceState.origPlaceholder) inp.placeholder = voiceState.origPlaceholder;
        syncComposerActionButtons();
        if (inp) inp.focus();
      }
    };
    recog.start();
  } catch (_) {
    startMediaRecorderFallback();
  }
}

async function stopAgentStream() {
  if (voiceState.recording) {
    stopVoiceDictation();
    return;
  }
  if (agentState.abortCtrl) {
    agentState.abortCtrl.abort();
    agentState.abortCtrl = null;
  }
  if (agentState.sessionId) {
    try { await api("/agent/stop", { method: "POST", body: JSON.stringify({ session_id: agentState.sessionId }) }); } catch (_) {}
  }
  setAgentStreaming(false);
}
$("agentStopBtn").onclick = stopAgentStream;
$("agentVoiceBtn").onclick = toggleVoiceDictation;

/* ---------------- Streaming-Safe GFM Markdown Renderer & Clean Cards ---------------- */
function findProfileBySeq(seqNum) {
  const target = Number(seqNum);
  if (!Number.isInteger(target) || target <= 0) return null;
  for (const p of state.profiles || []) {
    if (p && Number(profileSeq(p.id)) === target) return p;
  }
  return null;
}

function renderAgentWinChipHtml(seqNum, suffixText = "") {
  const prof = findProfileBySeq(seqNum);
  if (!prof) return "";
  const running = prof.status === "running";
  const tip = running
    ? `点击聚焦窗口 #${seqNum} ${prof.name}（按住 Alt 引用到对话）`
    : `点击直接打开窗口 #${seqNum} ${prof.name}（按住 Alt 引用到对话）`;
  const extra = suffixText ? ` ${esc(suffixText)}` : "";
  return `<button type="button" class="ag-win-chip${running ? " is-running" : ""}" data-ag-win-id="${esc(prof.id)}" data-ag-win-seq="${seqNum}" title="${esc(tip)}"><span class="ag-win-dot" aria-hidden="true"></span><span>#${seqNum}${extra}</span></button>`;
}

function renderAgentInlineMd(rawLine) {
  const codes = [];
  const withPlaceholders = String(rawLine ?? "").replace(/`([^`\n]+)`/g, (_, codeTxt) => {
    const idx = codes.length;
    const winMatch = String(codeTxt).trim().match(/^#(\d{1,4})(?:\s+([^\n]{1,36}))?$/);
    const chipHtml = winMatch ? renderAgentWinChipHtml(Number(winMatch[1]), winMatch[2] || "") : "";
    codes.push(chipHtml || `<code>${esc(codeTxt)}</code>`);
    return `\x00CODE${idx}\x00`;
  });
  let html = esc(withPlaceholders);
  html = html.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;，。！？：；]|$)/g, "$1<em>$2</em>");
  html = html.replace(/(^|[\s(（：:、，,])#(\d{1,4})(?=\s+[\u4e00-\u9fffA-Za-z0-9]|[\s).,!?:;，。！？：；、）]|$)/g, (full, pre, numStr) => {
    const chip = renderAgentWinChipHtml(Number(numStr));
    return chip ? `${pre}${chip}` : full;
  });
  html = html.replace(/\x00CODE(\d+)\x00/g, (_, idx) => codes[Number(idx)] || "");
  return html;
}

function renderAgentMarkdown(rawText) {
  const src = String(rawText ?? "").replace(/\r\n/g, "\n");
  if (!src.trim()) return "";

  // Extract fenced code blocks (including unclosed trailing block during streaming)
  const blocks = [];
  const tokenized = src.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)(?:```|$)/g, (_, lang, body) => {
    const idx = blocks.length;
    const langTag = String(lang || "").trim();
    blocks.push(
      `<div class="ag-code-block"><div class="ag-code-bar"><span class="ag-code-lang">${esc(langTag || "code")}</span><button type="button" class="ag-code-copy" data-ag-copy-code="1" title="复制代码"><svg class="i" aria-hidden="true"><use href="#i-copy"></use></svg><span>复制</span></button></div><pre class="ag-pre"><code>${esc(body.replace(/\n$/, ""))}</code></pre></div>`
    );
    return `\n\x00BLOCK${idx}\x00\n`;
  });

  const lines = tokenized.split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) { i++; continue; }

    const blkMatch = trimmed.match(/^\x00BLOCK(\d+)\x00$/);
    if (blkMatch) {
      out.push(blocks[Number(blkMatch[1])] || "");
      i++;
      continue;
    }

    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      out.push("<hr>");
      i++;
      continue;
    }

    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const tag = hMatch[1].length <= 2 ? "h4" : "h5";
      out.push(`<${tag}>${renderAgentInlineMd(hMatch[2])}</${tag}>`);
      i++;
      continue;
    }

    // GFM Table
    if (trimmed.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const parseRow = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => renderAgentInlineMd(c.trim()));
      const headers = parseRow(line);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim().includes("|") && !lines[i].trim().startsWith("\x00BLOCK")) {
        bodyRows.push(parseRow(lines[i]));
        i++;
      }
      const thHtml = headers.map((h) => `<th>${h}</th>`).join("");
      const tbHtml = bodyRows.map((r) => `<tr>${headers.map((_, ci) => `<td>${r[ci] ?? ""}</td>`).join("")}</tr>`).join("");
      out.push(`<div class="ag-table-wrap"><table class="ag-table"><thead><tr>${thHtml}</tr></thead><tbody>${tbHtml}</tbody></table></div>`);
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        qLines.push(renderAgentInlineMd(lines[i].trim().replace(/^>\s?/, "")));
        i++;
      }
      out.push(`<blockquote class="ag-quote">${qLines.join("<br>")}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^[-*•]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderAgentInlineMd(lines[i].trim().replace(/^[-*•]\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderAgentInlineMd(lines[i].trim().replace(/^\d+\.\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraph
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(\x00BLOCK\d+\x00|#{1,4}\s+|[-*•]\s+|\d+\.\s+|>\s?|(-{3,}|\*{3,})$)/.test(lines[i].trim()) &&
      !(lines[i].includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]))
    ) {
      pLines.push(renderAgentInlineMd(lines[i].trim()));
      i++;
    }
    if (pLines.length) out.push(`<p>${pLines.join("<br>")}</p>`);
  }

  return out.join("");
}

function agentCardHead(title, sub, rightHtml = "") {
  return `<div class="agent-card-head">
    <div class="agent-card-title"><strong>${esc(title)}</strong>${sub ? `<small>${esc(sub)}</small>` : ""}</div>
    ${rightHtml}
  </div>`;
}

function agentStepSummary(ev) {
  const summary = ev.summary || "";
  if (ev.tool === "compare_windows_snapshots" && !ev.card) {
    // Older releases counted returned screenshots and saved no per-window read status.
    const legacy = /^已并发采集 (\d+\/\d+) 个窗口的实时快照$/.exec(summary);
    if (legacy) return `截图 ${legacy[1]} · 未记录逐窗页面读取状态`;
  }
  return summary;
}

async function downloadAgentDataset(fmt, card) {
  try {
    const res = await fetch("/api/v1/agent/export-data", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + TOKEN,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        format: fmt,
        title: card.title || card.endpoint || "moltskin-data",
        rows: Array.isArray(card.rows) ? card.rows : [],
        raw: card.raw ?? null,
        summary: `接口：${card.endpoint || ""}${card.query ? ` · 关键词：${card.query}` : ""}${card.profile ? ` · 窗口：${card.profile}` : ""}`,
      }),
    });
    if (!res.ok) throw new Error(`导出失败 (${res.status})`);
    const blob = await res.blob();
    const disp = res.headers.get("Content-Disposition") || "";
    const m = disp.match(/filename\*=UTF-8''([^;]+)/i);
    const filename = m ? decodeURIComponent(m[1]) : `${(card.endpoint || "data").replace(/[^\w-]+/g, "_")}.${fmt}`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    toast(`已导出 ${filename}`);
  } catch (err) {
    toast(err.message || "导出失败", true);
  }
}

function renderStructuredCard(card) {
  const el = document.createElement("div");
  if (card.card_type === "scrape_data") {
    el.className = "agent-data-card";
    const rows = Array.isArray(card.rows) ? card.rows : [];
    const cols = [];
    const colSeen = new Set();
    for (const r of rows.slice(0, 20)) {
      if (!r || typeof r !== "object") continue;
      for (const k of Object.keys(r)) {
        if (!colSeen.has(k) && cols.length < 8) { colSeen.add(k); cols.push(k); }
      }
    }
    const fmtCell = (v) => {
      if (v == null) return "";
      const s = typeof v === "object" ? JSON.stringify(v) : String(v);
      return s.length > 80 ? s.slice(0, 80) + "…" : s;
    };
    const previewRows = rows.slice(0, 10);
    const hasShot = typeof card.screenshot === "string" && card.screenshot.startsWith("data:image/");
    const shotCaption = card.blocked
      ? "页面现场截图 · 触发登录或验证码限制（点击查看大图）"
      : (previewRows.length
          ? "页面现场截图 · 采集完成时的页面画面（点击查看大图）"
          : "页面现场截图 · 本次未解析到列表数据，可直接查看页面实际状态（点击查看大图）");
    const safeCardUrl = safeHttpUrl(card.url);
    const shotHtml = hasShot
      ? `<div class="agent-data-shot">
          <div class="agent-data-shot-head">
            <span>${esc(shotCaption)}</span>
            ${safeCardUrl ? `<a href="${esc(safeCardUrl)}" target="_blank" rel="noopener noreferrer" class="agent-data-shot-url" title="${esc(safeCardUrl)}">${esc(card.page_title || safeCardUrl)}</a>` : (card.page_title ? `<span class="agent-data-shot-url">${esc(card.page_title)}</span>` : "")}
          </div>
          <button type="button" class="agent-data-shot-btn" data-shot-zoom="1" title="点击放大查看完整截图">
            <img src="${esc(card.screenshot)}" alt="采集页面现场截图" loading="lazy">
          </button>
        </div>`
      : "";
    const hasTable = Boolean(cols.length && previewRows.length);
    const defaultView = (!hasTable || card.blocked) && hasShot ? "shot" : "table";
    const tableHtml = hasTable
      ? `<div class="agent-data-table-wrap"><table class="agent-data-table"><thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${previewRows.map((r) => `<tr>${cols.map((c) => `<td title="${esc(typeof r[c] === "object" ? JSON.stringify(r[c]) : String(r[c] ?? ""))}">${esc(fmtCell(r[c]))}</td>`).join("")}</tr>`).join("")}</tbody></table></div>${rows.length > 10 ? `<div class="agent-data-more">仅预览前 10 条（共 ${rows.length} 条），导出文件包含全部数据</div>` : ""}`
      : `<div class="agent-data-empty">暂无表格行，请切换 JSON 或现场截图查看</div>`;
    const jsonText = JSON.stringify(card.raw ?? rows, null, 2);
    const metaBadges = [
      `<span class="agent-data-pill ep">${esc(card.endpoint || card.title)}</span>`,
      card.profile ? `<span class="agent-data-pill">窗口 · ${esc(card.profile)}</span>` : `<span class="agent-data-pill">公共直连</span>`,
      `<span class="agent-data-pill">${Number(card.count || rows.length)} 条</span>`,
      card.elapsed_ms ? `<span class="agent-data-pill">${Number(card.elapsed_ms)}ms</span>` : "",
    ].filter(Boolean).join("");
    el.innerHTML = `
      <div class="agent-data-head">
        <div class="agent-data-title"><strong>本次调用</strong>${metaBadges}</div>
        <div class="agent-data-tabs" role="tablist">
          <button type="button" class="agent-data-tab${defaultView === "table" ? " active" : ""}" data-view="table">表格预览</button>
          ${hasShot ? `<button type="button" class="agent-data-tab${defaultView === "shot" ? " active" : ""}" data-view="shot">现场截图</button>` : ""}
          <button type="button" class="agent-data-tab" data-view="json">JSON</button>
        </div>
      </div>
      <div class="agent-data-pane" data-pane="table"${defaultView !== "table" ? " hidden" : ""}>${tableHtml}</div>
      ${hasShot ? `<div class="agent-data-pane" data-pane="shot"${defaultView !== "shot" ? " hidden" : ""}>${shotHtml}</div>` : ""}
      <div class="agent-data-pane" data-pane="json" hidden>
        <div class="agent-data-json-bar"><button type="button" class="btn small" data-copy-json="1">复制 JSON</button></div>
        <pre class="agent-data-json">${esc(jsonText.length > 24000 ? jsonText.slice(0, 24000) + "\n…（已截断，请点击下方 JSON 按钮导出完整文件）" : jsonText)}</pre>
      </div>
      <div class="agent-data-foot">
        <span class="agent-data-foot-label">导出：</span>
        <button type="button" class="btn small primary" data-export="xlsx">Excel (.xlsx)</button>
        <button type="button" class="btn small" data-export="csv">CSV</button>
        <button type="button" class="btn small" data-export="json">JSON</button>
        <button type="button" class="btn small" data-export="md">Markdown</button>
      </div>`;
    el.querySelectorAll("[data-view]").forEach((btn) => {
      btn.onclick = () => {
        const v = btn.dataset.view;
        el.querySelectorAll("[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === v));
        el.querySelectorAll("[data-pane]").forEach((p) => { p.hidden = p.dataset.pane !== v; });
      };
    });
    el.querySelector("[data-copy-json]")?.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(jsonText);
        toast("已复制 JSON 到剪贴板");
      } catch {
        toast("复制失败，请使用导出 JSON 按钮", true);
      }
    });
    el.querySelectorAll("[data-export]").forEach((btn) => {
      btn.onclick = () => downloadAgentDataset(btn.dataset.export, card);
    });
    el.querySelector("[data-shot-zoom]")?.addEventListener("click", () => {
      if (!hasShot) return;
      const dlg = document.createElement("dialog");
      dlg.className = "agent-shot-lightbox";
      dlg.setAttribute("closedby", "any");
      dlg.innerHTML = `<div class="agent-shot-lightbox-bar"><span>${esc(card.page_title || card.endpoint || "页面截图")}</span><form method="dialog"><button class="btn small">关闭</button></form></div><img src="${esc(card.screenshot)}" alt="采集页面现场截图">`;
      bindDialogLightDismissFallback(dlg);
      dlg.addEventListener("close", () => dlg.remove());
      document.body.appendChild(dlg);
      dlg.showModal();
    });
    return el;
  }

  if (card.card_type === "memory_saved") {
    el.className = "agent-memory-card";
    const p = card.profile || {};
    const factsHtml = (card.facts || []).slice(-6).map((f) =>
      `<span class="agent-mem-fact" title="${esc(f.key)}：${esc(f.value)}"><span><b>${esc(f.key)}</b> · ${esc(f.value)}</span></span>`
    ).join("");
    el.innerHTML = `
      ${agentCardHead("已更新窗口记忆", `#${p.seq || "?"} ${p.name || ""}${p.account_username ? " · " + p.account_username : ""}`)}
      ${(card.persona || card.sop_playbook || factsHtml) ? `<div class="agent-card-body">
        ${card.persona ? `<div><div class="agent-sub-label" style="margin-bottom:3px">定位与语气</div><div class="agent-mem-persona">${esc(card.persona)}</div></div>` : ""}
        ${card.sop_playbook ? `<div><div class="agent-sub-label" style="margin-bottom:4px">标准操作流程 SOP</div><pre class="agent-mem-sop-pre">${esc(card.sop_playbook)}</pre></div>` : ""}
        ${factsHtml ? `<div><div class="agent-sub-label" style="margin-bottom:5px">规则</div><div class="agent-mem-facts">${factsHtml}</div></div>` : ""}
      </div>` : ""}`;
    return el;
  }

  if (card.card_type === "snapshot_report") {
    el.className = "agent-batch-card";
    const items = card.items || [];
    const readCount = items.filter((it) => it.ok).length;
    const imageCount = items.filter((it) => it.has_preview).length;
    const fields = card.requested_fields || [];
    let locatedCount = 0;
    const rows = items.map((it) => {
      const status = [it.ok ? "页面已读取" : "读取失败", it.has_preview ? "已截图" : "无截图"];
      if (it.ok && it.next_text_offset != null) status.push("还有后续正文");
      let fieldStatus = "";
      if (fields.length) {
        if (!it.ok || !Array.isArray(it.missing_fields)) {
          fieldStatus = "指定文本未核对";
        } else if (it.missing_fields.length) {
          fieldStatus = `未定位：${it.missing_fields.join("、")}`;
        } else {
          fieldStatus = "指定文本均已定位";
          locatedCount++;
        }
      }
      return `<div class="agent-batch-row">
        <div class="agent-prof-main">
          <div class="agent-prof-line">
            ${it.seq != null ? `<span class="agent-prof-seq">#${esc(it.seq)}</span>` : ""}
            <strong>${esc(it.name || it.profile_id)}</strong>
          </div>
          <div class="agent-prof-sub">${status.join(" · ")}</div>
          ${fieldStatus ? `<div class="agent-snapshot-source">${esc(fieldStatus)}</div>` : ""}
          ${[it.title, it.url, it.error].filter(Boolean).map((s) => `<div class="agent-snapshot-source">${esc(s)}</div>`).join("")}
        </div>
      </div>`;
    }).join("");
    let counts = `页面读取 ${readCount}/${items.length} · 截图 ${imageCount}/${items.length}`;
    if (fields.length) counts += ` · 指定文本全部定位 ${locatedCount}/${items.length} 窗`;
    el.innerHTML = agentCardHead("多窗口页面快照", counts) +
      `<div class="agent-card-body"><div class="agent-batch-list">${rows}</div></div>`;
    return el;
  }

  if (card.card_type === "batch_report") {
    el.className = "agent-batch-card";
    const items = card.items || [];
    const okCount = items.filter((it) => it.ok).length;
    const failCount = items.length - okCount;
    const pills = `<div class="agent-batch-stats">
      <span class="agent-pill ok">${okCount} 个窗口操作完成</span>
      ${failCount ? `<span class="agent-pill warn">${failCount} 失败</span>` : ""}
    </div>`;
    const rowsHtml = items.map((it) => `
      <div class="agent-batch-row">
        <span class="agent-row-status${it.ok ? "" : " err"}">${icon(it.ok ? "check" : "x")}</span>
        <div class="agent-prof-main">
          <div class="agent-prof-line"><span class="agent-prof-seq">#${esc(it.seq ?? "?")}</span><strong>${esc(it.name || it.profile_id)}</strong></div>
          <div class="agent-prof-sub"><span title="${esc(it.detail || it.error || "")}">${esc(it.detail || it.error || "已完成")}</span></div>
        </div>
        ${it.preview_image ? `<img src="${esc(it.preview_image)}" data-focus-frame="${esc(it.profile_id)}" width="52" height="34" alt="窗口预览">` : ""}
      </div>`).join("");
    el.innerHTML = `
      ${agentCardHead(card.title || "多窗口执行结果", `共 ${items.length} 个窗口`, pills)}
      <div class="agent-card-body"><div class="agent-batch-list">${rowsHtml}</div></div>`;
    el.querySelectorAll("[data-focus-frame]").forEach((img) => {
      img.onclick = () => {
        agentState.activeMonitorPid = img.dataset.focusFrame;
        agentState.monitorGrid = false;
        renderAgentMonitor();
      };
    });
    return el;
  }
  return el;
}

function buildInteractiveConfirmCard(ev, botContainer) {
  const card = document.createElement("div");
  const kind = ev.confirm_kind || "account";
  card.className = ("agent-confirm-card " + (kind === "takeover" ? "takeover" : kind === "publish" ? "publish" : (kind === "picker" || kind === "scrape_window") ? "picker" : "")).trim();

  // Card Type 0: Human Takeover Card (AI paused for CAPTCHA / QR login / 2FA or user clicked Takeover)
  if (kind === "takeover") {
    const prof = ev.profile || (Array.isArray(ev.profiles) ? ev.profiles[0] : null);
    const targetPid = String(prof?.id || "");
    const title = ev.title || "等待人工接管处理";
    const reason = ev.reason || "AI 已暂停执行，请在窗口中完成当前操作后交还 AI 继续";
    const instructions = String(ev.instructions || "").trim();
    const profHtml = prof ? `
      <div class="agent-confirm-profs">
        <div class="agent-confirm-prof">
          ${agentAvatar(prof, true)}
          ${agentProfileMain(prof)}
          ${agentProfileState(prof)}
        </div>
      </div>` : "";
    card.innerHTML = `
      ${agentCardHead(title, reason, `<span class="agent-pill takeover-pill">已暂停 · 等待接管</span>`)}
      <div class="agent-card-body">
        ${profHtml}
        ${instructions ? `<div class="agent-takeover-instructions">${esc(instructions)}</div>` : ""}
        <input type="text" class="agent-takeover-note" data-takeover-note placeholder="可选：给 AI 留一句备注（如：已过验证码 / 已扫码登录）" autocomplete="off">
      </div>
      <div class="agent-card-foot agent-confirm-btns">
        ${targetPid ? `<button type="button" class="btn small" data-takeover-open="${esc(targetPid)}">打开接管大屏</button>` : ""}
        <button type="button" class="btn small" data-cfm="no">中止任务</button>
        <button type="button" class="btn small primary" data-cfm="yes">交还 AI 继续</button>
      </div>`;

    let takeoverResolved = false;
    const resolveTakeover = async (approved, noteOverride) => {
      if (takeoverResolved || agentState.streaming || card.dataset.superseded === "1") return;
      takeoverResolved = true;
      card.dataset.resolved = "1";
      const noteInput = card.querySelector("[data-takeover-note]");
      const note = typeof noteOverride === "string" && noteOverride.trim()
        ? noteOverride.trim()
        : (noteInput?.value || "").trim();
      if (noteInput) noteInput.disabled = true;
      card.querySelectorAll("button").forEach((b) => { b.disabled = true; });
      if (agentState.pendingTakeover?.confirm_id === ev.confirm_id) {
        agentState.pendingTakeover = null;
      }
      agentState.pausedForTakeoverPid = "";
      agentState.awaitingConfirmPids.clear();
      syncAgentMonitorChrome();
      card.querySelector(".agent-confirm-btns").innerHTML = approved
        ? agentResolvedHtml(true, note ? `已交还 AI 继续（${note}）` : "已交还 AI 继续")
        : agentResolvedHtml(false, "已中止当前任务");
      await consumeAgentSSE("/agent/confirm", {
        session_id: agentState.sessionId,
        confirm_id: ev.confirm_id,
        approved,
        reject_note: note || undefined,
        mode: agentState.mode,
        input_mode: agentState.inputMode,
      }, botContainer);
    };

    agentState.pausedForTakeoverPid = targetPid;
    agentState.pendingTakeover = {
      confirm_id: ev.confirm_id,
      profile_id: targetPid,
      submit: (noteText) => resolveTakeover(true, noteText),
      cancel: () => resolveTakeover(false, ""),
    };
    window._resumeAgentTakeover = (noteText) => {
      if (agentState.pendingTakeover?.submit) {
        return agentState.pendingTakeover.submit(noteText);
      }
    };
    if (targetPid && typeof window._syncLiveStageAiAura === "function") {
      window._syncLiveStageAiAura(targetPid, 0);
    }

    card.querySelector("[data-takeover-open]")?.addEventListener("click", () => {
      if (targetPid && typeof openLiveViewport === "function") {
        openLiveViewport(targetPid);
      }
    });
    card.querySelector('[data-cfm="yes"]').onclick = () => resolveTakeover(true);
    card.querySelector('[data-cfm="no"]').onclick = () => resolveTakeover(false);
    return card;
  }

  // Card Type A: Interactive Multi-Account Picker (`ask_account_choice`) and pre-scrape window picker (`scrape_window`)
  if (kind === "picker" || kind === "scrape_window") {
    const isScrape = kind === "scrape_window";
    const candidates = ev.profiles || (ev.profile ? [ev.profile] : []);
    const inputType = ev.allow_multiple === false ? "radio" : "checkbox";
    const optsHtml = candidates.map((p, idx) => {
      const checked = isScrape ? p.id === ev.default_id : idx === 0;
      const stateHtml = p.virtual
        ? `<span class="agent-prof-state">将新建</span>`
        : agentProfileState(p);
      const tag = p.ops_account ? `<span class="agent-pill warn" title="绑定了社媒账号，不建议用于采集">运营号</span>` : "";
      return `
      <label class="agent-picker-opt">
        <input type="${inputType}" name="cfm_${esc(ev.confirm_id)}" value="${esc(p.id)}" ${checked ? "checked" : ""}>
        ${p.virtual ? `<span class="agent-avatar" aria-hidden="true">${icon("plus")}</span>` : agentAvatar(p)}
        ${agentProfileMain(p)}
        ${tag}${stateHtml}
      </label>`;
    }).join("");

    card.innerHTML = `
      ${agentCardHead(isScrape ? "选择采集窗口" : "选择目标窗口", ev.question || "勾选本次要操作的浏览器窗口",
        `<span class="agent-pill">${inputType === "radio" ? "单选" : "可多选"}</span>`)}
      <div class="agent-card-body"><div class="agent-confirm-profs">${optsHtml}</div></div>
      <div class="agent-card-foot agent-confirm-btns">
        <button type="button" class="btn small" data-cfm="no">取消</button>
        <button type="button" class="btn small primary" data-cfm="yes">${isScrape ? "开始采集" : "继续"}</button>
      </div>`;

    const updateCount = () => {
      if (isScrape) return;
      const n = card.querySelectorAll("input:checked").length;
      const btn = card.querySelector('[data-cfm="yes"]');
      if (btn) btn.textContent = n ? `继续 (${n})` : "继续";
    };
    card.querySelectorAll("input").forEach((i) => { i.onchange = updateCount; });
    updateCount();

    let pickerResolved = false;
    const submitPicker = async (approved) => {
      if (pickerResolved || agentState.streaming || card.dataset.superseded === "1") return;
      const selected = [...card.querySelectorAll("input:checked")].map((i) => i.value);
      if (approved && !selected.length) return toast("请至少勾选 1 个目标窗口", true);
      pickerResolved = true;
      card.dataset.resolved = "1";
      card.querySelectorAll("input").forEach((i) => { i.disabled = true; });
      const pickedName = (candidates.find((c) => c.id === selected[0]) || {}).name || "";
      card.querySelector(".agent-confirm-btns").innerHTML = approved
        ? agentResolvedHtml(true, isScrape ? `使用窗口：${pickedName}` : `已选定 ${selected.length} 个窗口`)
        : agentResolvedHtml(false, "已取消");
      await consumeAgentSSE("/agent/confirm", {
        session_id: agentState.sessionId,
        confirm_id: ev.confirm_id,
        approved,
        selected_profile_ids: selected,
        mode: agentState.mode,
        input_mode: agentState.inputMode,
      }, botContainer);
    };
    card.querySelector('[data-cfm="yes"]').onclick = () => submitPicker(true);
    card.querySelector('[data-cfm="no"]').onclick = () => submitPicker(false);
    return card;
  }

  // Card Type B & C: Clean Approval Gate Card (zero demo boilerplate)
  const profList = (ev.profiles && ev.profiles.length) ? ev.profiles : (ev.profile ? [ev.profile] : []);
  const isPublish = kind === "publish";
  const actionsArr = Array.isArray(ev.actions) ? ev.actions : [];
  const hasAutofill = actionsArr.some((a) => a.tool === "autofill_login");
  const isMultiWin = profList.length > 1;
  card.classList.add("gate-card");
  if (hasAutofill) card.classList.add("cred-gate");

  const headTitle = hasAutofill
    ? "确认填入账号凭据"
    : (isMultiWin ? `确认操作 ${profList.length} 个窗口` : "确认执行窗口操作");

  const gateRowsHtml = profList.map((prof) => {
    const pid = String(prof.id || "");
    const matched = actionsArr.filter((a) => a.profile?.id === pid);
    const autofillAct = matched.find((a) => a.tool === "autofill_login")
      || (!isMultiWin ? actionsArr.find((a) => a.tool === "autofill_login") : null);
    const isRunning = prof.status === "running";
    const stateDot = `<span class="agent-win-dot${isRunning ? " on" : ""}" title="${isRunning ? "窗口运行中" : "待后台启动"}"></span>`;
    const proxyRaw = String(prof.proxy || "").replace("（跟随本机 IP）", "");
    const hasSavedCred = Boolean(prof.account_username || prof.has_password || prof.has_totp);
    const autoOpenCred = Boolean(autofillAct && !hasSavedCred);
    const defaultSubmit = Boolean(autofillAct && autofillAct.submit);

    let credMetaHtml = "";
    if (autofillAct) {
      if (hasSavedCred) {
        const parts = [];
        if (prof.account_username) parts.push(`账号 ${esc(prof.account_username)}`);
        if (prof.has_password) parts.push("已存密码");
        if (prof.has_totp) parts.push("2FA");
        credMetaHtml = `<span class="agent-cred-tag ok">${parts.join(" · ")}</span>`;
      } else {
        credMetaHtml = `<span class="agent-cred-tag missing">未保存账密</span>`;
      }
    } else if (prof.account_username) {
      credMetaHtml = `<span class="agent-gate-handle">${esc(prof.account_username)}</span>`;
    }

    const chipTxt = isMultiWin && matched.length
      ? matched.map((a) => a.chip || a.title).slice(0, 2).join(" · ")
      : "";

    const credDrawerHtml = autofillAct ? `
      <div class="agent-cred-drawer" data-cred-box="${esc(pid)}" ${autoOpenCred ? "" : "hidden"}>
        <div class="agent-cred-fields">
          <input type="text" class="agent-cred-input" data-cred-user="${esc(pid)}" value="${esc(prof.account_username || "")}" placeholder="账号 / 手机号 / 邮箱" autocomplete="off" spellcheck="false">
          <input type="password" class="agent-cred-input" data-cred-pass="${esc(pid)}" placeholder="${prof.has_password ? "已托管（留空不变）" : "登录密码（本地加密）"}" autocomplete="new-password">
        </div>
        <div class="agent-cred-opts">
          <label class="agent-inline-chk"><input type="checkbox" data-cred-save="${esc(pid)}" checked><span>保存到窗口凭据</span></label>
          <label class="agent-inline-chk"><input type="checkbox" data-cred-submit="${esc(pid)}" ${defaultSubmit ? "checked" : ""}><span>自动点击登录</span></label>
        </div>
      </div>` : "";

    return `<div class="agent-gate-item" data-gate-pid="${esc(pid)}">
      <div class="agent-gate-row">
        ${isMultiWin ? `<input type="checkbox" class="agent-gate-win-chk" data-win-chk value="${esc(pid)}" checked aria-label="勾选窗口 #${esc(prof.seq ?? "?")}">` : ""}
        ${agentAvatar(prof, true)}
        <div class="agent-gate-win-main">
          <div class="agent-gate-win-top">
            <span class="agent-prof-seq">#${esc(prof.seq ?? "?")}</span>
            <strong>${esc(prof.name || pid)}</strong>
            ${stateDot}
            ${chipTxt ? `<span class="agent-gate-act">${esc(chipTxt)}</span>` : ""}
          </div>
          <div class="agent-gate-win-sub">
            ${proxyRaw ? `<span class="agent-gate-proxy">${esc(proxyRaw)}</span>` : ""}
            ${credMetaHtml}
          </div>
        </div>
        <div class="agent-gate-win-btns">
          ${autofillAct ? `<button type="button" class="agent-mini-btn${autoOpenCred ? " active" : ""}" data-toggle-cred="${esc(pid)}" title="在本地直接补填或修改账号密码">${hasSavedCred ? "改账密" : "补填"}</button>` : ""}
          <button type="button" class="agent-mini-btn icon-only" data-preview-win="${esc(pid)}" data-win-running="${isRunning ? "1" : "0"}" title="${isRunning ? "打开内嵌画面" : "窗口尚未启动"}"><svg class="i"><use href="#i-eye"/></svg></button>
        </div>
      </div>
      ${credDrawerHtml}
    </div>`;
  }).join("");

  const showPlanList = !(actionsArr.length === 1 && actionsArr[0].tool === "autofill_login");
  const planItemsHtml = showPlanList ? actionsArr.slice(0, 6).map((a, idx) => {
    const cleanTitle = String(a.title || a.chip || a.tool || "").replace(/\s*·\s*#\d+\s+.+$/, "");
    const extra = a.url || a.selector || a.detail || "";
    const showExtra = extra && extra !== "Page.createIsolatedWorld" && !cleanTitle.includes(extra);
    return `<li class="agent-plan-step">
      ${actionsArr.length > 1 ? `<span class="agent-plan-idx">${idx + 1}</span>` : ""}
      <span class="agent-plan-title">${esc(cleanTitle || a.chip || a.tool)}</span>
      ${showExtra ? `<code class="agent-plan-detail" title="${esc(extra)}">${esc(extra)}</code>` : ""}
    </li>`;
  }).join("") : "";
  const moreStepsCount = showPlanList ? Math.max(0, actionsArr.length - 6) : 0;

  const drafts = ev.editable_drafts || [];
  const draftsHtml = drafts.map((d) => {
    const p = d.profile || {};
    const label = p.name ? `#${p.seq || "?"} ${p.name}` : "待输入文案";
    return `<div class="agent-draft-editor">
      <div class="agent-draft-editor-head">${agentAvatar(p, true)}<strong>${esc(label)}</strong><small data-count>${String(d.text || "").length} 字</small></div>
      <textarea data-draft-key="${esc(d.key)}" aria-label="${esc(label)} 草稿">${esc(d.text)}</textarea>
    </div>`;
  }).join("");

  const baseApproveText = "批准执行";
  const initApproveLabel = isMultiWin ? `${baseApproveText} (${profList.length})` : baseApproveText;

  card.innerHTML = `
    ${agentCardHead(headTitle, "")}
    <div class="agent-card-body">
      ${gateRowsHtml ? `<div class="agent-gate-list">${gateRowsHtml}</div>` : ""}
      ${planItemsHtml ? `<div class="agent-gate-plan">${actionsArr.length > 1 ? `<div class="agent-sub-label">执行步骤（${actionsArr.length}）</div>` : ""}<ol class="agent-plan-list">${planItemsHtml}</ol>${moreStepsCount ? `<div class="agent-plan-more">其余 ${moreStepsCount} 步按序执行</div>` : ""}</div>` : ""}
      ${draftsHtml ? `<div style="display:flex;flex-direction:column;gap:8px"><div class="agent-sub-label">草稿内容</div>${draftsHtml}</div>` : ""}
    </div>
    <div class="agent-card-foot agent-confirm-btns">
      ${!isPublish
        ? `<label class="agent-trust-chk" title="勾选后，本对话后续操控该窗口不再重复询问"><input type="checkbox" data-trust-session><span>本对话免审此窗</span></label>`
        : ""}
      <button type="button" class="btn small" data-cfm="no">取消</button>
      <button type="button" class="btn small primary" data-cfm="yes" title="快捷键 ⌘Enter / Ctrl+Enter"><span data-approve-lbl>${initApproveLabel}</span></button>
    </div>`;

  card.querySelectorAll("textarea[data-draft-key]").forEach((ta) => {
    ta.addEventListener("input", () => {
      const counter = ta.parentElement.querySelector("[data-count]");
      if (counter) counter.textContent = `${ta.value.length} 字`;
    });
  });

  // Multi-window selective checkboxes
  const winChks = [...card.querySelectorAll("[data-win-chk]")];
  if (winChks.length) {
    const syncWinCount = () => {
      const n = winChks.filter((c) => c.checked).length;
      const lbl = card.querySelector("[data-approve-lbl]");
      const yesBtn = card.querySelector('[data-cfm="yes"]');
      if (lbl) lbl.textContent = n ? `${baseApproveText} (${n})` : baseApproveText;
      if (yesBtn) yesBtn.disabled = n === 0;
      winChks.forEach((c) => {
        const item = c.closest(".agent-gate-item");
        if (item) item.classList.toggle("is-unchecked", !c.checked);
      });
    };
    winChks.forEach((c) => { c.onchange = syncWinCount; });
  }

  // Toggle inline local credential drawer
  card.querySelectorAll("[data-toggle-cred]").forEach((btn) => {
    btn.onclick = () => {
      const pid = btn.dataset.toggleCred;
      const box = card.querySelector(`[data-cred-box="${CSS.escape(pid)}"]`);
      if (!box) return;
      const willShow = box.hasAttribute("hidden");
      if (willShow) {
        box.removeAttribute("hidden");
        btn.classList.add("active");
        const firstInput = box.querySelector("input");
        if (firstInput) firstInput.focus();
      } else {
        box.setAttribute("hidden", "");
        btn.classList.remove("active");
      }
    };
  });

  // One-click live viewport preview
  card.querySelectorAll("[data-preview-win]").forEach((btn) => {
    btn.onclick = () => {
      const pid = btn.dataset.previewWin;
      if (btn.dataset.winRunning !== "1" && !agentState.windowFrames.has(pid)) {
        return toast("该窗口尚未启动，点击「批准执行」后将自动启动", false);
      }
      if (typeof openLiveViewport === "function") {
        openLiveViewport(pid);
      }
    };
  });

  let isResolved = false;
  const onKeyShortcut = (e) => {
    if (isResolved || !card.isConnected || card.dataset.superseded === "1") {
      document.removeEventListener("keydown", onKeyShortcut);
      return;
    }
    if (!agentState.open || agentState.streaming) return;
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      resolveCard(true);
    }
  };
  document.addEventListener("keydown", onKeyShortcut);

  const resolveCard = async (approved) => {
    if (isResolved || agentState.streaming || card.dataset.superseded === "1") return;
    const selectedPids = winChks.length
      ? winChks.filter((c) => c.checked).map((c) => c.value)
      : undefined;
    if (approved && selectedPids && !selectedPids.length) {
      return toast("请至少勾选 1 个目标窗口", true);
    }

    const autofillOverrides = {};
    card.querySelectorAll("[data-cred-box]").forEach((box) => {
      const pid = box.dataset.credBox;
      const uEl = box.querySelector(`[data-cred-user="${CSS.escape(pid)}"]`);
      const pEl = box.querySelector(`[data-cred-pass="${CSS.escape(pid)}"]`);
      const sEl = box.querySelector(`[data-cred-save="${CSS.escape(pid)}"]`);
      const subEl = box.querySelector(`[data-cred-submit="${CSS.escape(pid)}"]`);
      const uVal = uEl ? uEl.value.trim() : "";
      const pVal = pEl ? pEl.value : "";
      autofillOverrides[pid] = {
        ...(uVal ? { username: uVal } : {}),
        ...(pVal ? { password: pVal } : {}),
        save: sEl ? Boolean(sEl.checked) : true,
        submit: subEl ? Boolean(subEl.checked) : false,
      };
      if (pEl) pEl.value = "";
    });

    isResolved = true;
    card.dataset.resolved = "1";
    document.removeEventListener("keydown", onKeyShortcut);
    agentState.awaitingConfirmPids.clear();
    syncAgentMonitorChrome();

    const trustChk = card.querySelector("[data-trust-session]");
    const trustSession = Boolean(approved && trustChk && trustChk.checked);

    const overrides = {};
    card.querySelectorAll("textarea[data-draft-key]").forEach((ta) => {
      overrides[ta.dataset.draftKey] = ta.value;
      ta.readOnly = true;
    });
    card.querySelectorAll("input, button.agent-mini-btn").forEach((el) => {
      el.disabled = true;
    });

    const resolvedLabel = approved
      ? `已批准执行${selectedPids ? ` (${selectedPids.length} 窗)` : ""}${trustSession ? " · 本对话免审" : ""}`
      : "已取消";
    card.querySelector(".agent-confirm-btns").innerHTML = agentResolvedHtml(approved, resolvedLabel);

    await consumeAgentSSE("/agent/confirm", {
      session_id: agentState.sessionId,
      confirm_id: ev.confirm_id,
      approved,
      selected_profile_ids: selectedPids,
      draft_overrides: Object.keys(overrides).length ? overrides : undefined,
      autofill_overrides: Object.keys(autofillOverrides).length ? autofillOverrides : undefined,
      trust_session: trustSession,
      mode: agentState.mode,
      input_mode: agentState.inputMode,
    }, botContainer);
  };
  card.querySelector('[data-cfm="yes"]').onclick = () => resolveCard(true);
  card.querySelector('[data-cfm="no"]').onclick = () => resolveCard(false);
  return card;
}

