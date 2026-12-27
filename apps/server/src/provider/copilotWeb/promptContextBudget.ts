// Pure context-budget, replay truncation, and fast-route capacity helpers for the Copilot Web bridge.
// Kept self-contained so Anthropic/OpenAI/Responses prompt assembly never wipes working history
// or evicts active Word lanes under multi-session load.

export const REPLAY_TOOL_MESSAGE_BUDGET_CHARS = 3_000;
export const REPLAY_TOOL_BLOCK_MIN_CHARS = 350;
export const REPLAY_TOOL_USE_MESSAGE_BUDGET_CHARS = 2_400;
export const REPLAY_TOOL_USE_BLOCK_MIN_CHARS = 250;
export const COMPACT_REPLAY_TOOL_MESSAGE_BUDGET_CHARS = 2_000;
export const LIVE_TOOL_BLOCK_MIN_CHARS = 1_500;

export function truncateMiddleWithNotice(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  const tailSlice = tail > 0 ? text.slice(-tail) : "";
  return `${text.slice(0, head)}\n\n[... ${text.length - max} characters omitted by Copilot Web bridge ...]\n\n${tailSlice}`;
}

/**
 * Water-filling budget allocator for multi-block messages (e.g. parallel Anthropic `tool_result`
 * or `tool_use` blocks inside one turn). Short blocks keep their full length while oversized blocks
 * share the remaining budget fairly, preventing a single turn from blowing up history or letting a
 * naive outer middle-cut obliterate middle tool outputs.
 */
export function computeWaterFillCaps(
  lengths: ReadonlyArray<number>,
  totalBudget: number,
  perItemMax: number,
  perItemMin: number,
): number[] {
  const n = lengths.length;
  if (n === 0) return [];
  const effectivePerMax = Math.max(1, perItemMax);
  const capped = lengths.map((len) => Math.min(Math.max(0, len), effectivePerMax));
  const totalNeeded = capped.reduce((sum, v) => sum + v, 0);
  if (totalNeeded <= totalBudget) {
    return lengths.map(() => effectivePerMax);
  }

  const effectiveMin = Math.min(effectivePerMax, Math.max(1, perItemMin));
  const caps = new Array<number>(n).fill(effectivePerMax);
  const settled = new Array<boolean>(n).fill(false);
  let remainingBudget = Math.max(totalBudget, effectiveMin * n);
  let remainingCount = n;

  // Iteratively settle any block whose actual capped length fits within the current equal share.
  while (remainingCount > 0) {
    const share = Math.max(effectiveMin, Math.floor(remainingBudget / remainingCount));
    let settledAny = false;
    for (let i = 0; i < n; i += 1) {
      if (settled[i]) continue;
      if (capped[i]! <= share) {
        caps[i] = capped[i]!;
        remainingBudget -= capped[i]!;
        remainingCount -= 1;
        settled[i] = true;
        settledAny = true;
      }
    }
    if (!settledAny) {
      const finalShare = Math.min(
        effectivePerMax,
        Math.max(effectiveMin, Math.floor(remainingBudget / remainingCount)),
      );
      for (let i = 0; i < n; i += 1) {
        if (!settled[i]) caps[i] = finalShare;
      }
      break;
    }
  }
  return caps;
}

export interface ContentReplayBudget {
  readonly perToolResultMax: number;
  readonly totalToolResultBudget: number;
  readonly perToolResultMin: number;
  readonly perToolUseMax: number;
  readonly totalToolUseBudget: number;
  readonly perToolUseMin: number;
}

export function resolveContentBlockBudget(opts: {
  readonly replay: boolean;
  readonly compact?: boolean;
  readonly maxToolOutputChars: number;
  readonly maxReplayChars: number;
  readonly liveTotalBudgetChars?: number;
}): ContentReplayBudget {
  if (opts.replay) {
    const totalToolBudget = opts.compact
      ? COMPACT_REPLAY_TOOL_MESSAGE_BUDGET_CHARS
      : REPLAY_TOOL_MESSAGE_BUDGET_CHARS;
    const perToolMax = opts.compact ? Math.min(opts.maxReplayChars, 1_200) : opts.maxReplayChars;
    return {
      perToolResultMax: perToolMax,
      totalToolResultBudget: totalToolBudget,
      perToolResultMin: REPLAY_TOOL_BLOCK_MIN_CHARS,
      perToolUseMax: opts.maxReplayChars,
      totalToolUseBudget: REPLAY_TOOL_USE_MESSAGE_BUDGET_CHARS,
      perToolUseMin: REPLAY_TOOL_USE_BLOCK_MIN_CHARS,
    };
  }
  const liveTotal = Math.max(
    LIVE_TOOL_BLOCK_MIN_CHARS,
    opts.liveTotalBudgetChars ?? opts.maxToolOutputChars,
  );
  return {
    perToolResultMax: opts.maxToolOutputChars,
    totalToolResultBudget: liveTotal,
    perToolResultMin: LIVE_TOOL_BLOCK_MIN_CHARS,
    perToolUseMax: opts.maxReplayChars,
    totalToolUseBudget: Math.max(REPLAY_TOOL_USE_MESSAGE_BUDGET_CHARS, opts.maxReplayChars * 4),
    perToolUseMin: REPLAY_TOOL_USE_BLOCK_MIN_CHARS,
  };
}

const AUTO_COMPACT_PROMPT_RE =
  /\b(?:summarize\s+(?:the|this)\s+conversation|detailed\s+summary|conversation\s+summary|structured\s+summary|earlier\s+portion\s+of\s+the\s+conversation|primary\s+request\s+and\s+intent|your\s+task\s+is\s+to\s+create\s+a\s+detailed\s+summary)\b/i;

export function isAutoCompactSummarizationTurn(opts: {
  readonly hasTools: boolean;
  readonly historyCount: number;
  readonly live: string;
}): boolean {
  return !opts.hasTools && opts.historyCount >= 4 && AUTO_COMPACT_PROMPT_RE.test(opts.live);
}

function isSubstantiveUserHistoryEntry(
  entry: string,
  isWrapperUserMessage: (body: string) => boolean,
): boolean {
  if (!entry.startsWith("### USER MESSAGE\n") && !entry.startsWith("<user_message>\n")) {
    return false;
  }
  const body = entry.replace(/^### USER MESSAGE\n|^<user_message>\n|<\/user_message>$/g, "").trim();
  return body.length > 0 && !isWrapperUserMessage(body);
}

export interface FitPromptOptions {
  readonly md: boolean;
  readonly maxChars: number;
  readonly protocol: string;
  readonly system: string;
  readonly toolCatalog: string;
  readonly history: ReadonlyArray<string>;
  readonly live: string;
  readonly transparentLabels?: boolean;
  readonly trimToolCatalog: (toolsSection: string, cap: number) => string;
  readonly isWrapperUserMessage: (body: string) => boolean;
}

/**
 * Fits a full prompt into `maxChars` without starving conversation history: caps tool schemas and
 * system instructions, truncates oversized entries, pins the primary goal and latest substantive
 * follow-up, and grants maximum history budget to tool-less auto-compact summaries.
 */
export function fitPromptBalanced(opts: FitPromptOptions): string {
  const wrap = (title: string, tag: string, body: string) =>
    opts.md ? `### ${title}\n${body}` : `<${tag}>\n${body}\n</${tag}>`;
  const toolsHeading = opts.transparentLabels ? "AVAILABLE ACTIONS" : "AVAILABLE TOOLS";
  const systemHeading = opts.transparentLabels ? "WORKFLOW GUIDELINES" : "SYSTEM INSTRUCTIONS";
  const historyHeading = opts.transparentLabels ? "PRIOR WORKFLOW LOG" : "EARLIER CONVERSATION";

  const hasHistory = opts.history.length > 0;
  const isCompactTurn = isAutoCompactSummarizationTurn({
    hasTools: Boolean(opts.toolCatalog.trim()),
    historyCount: opts.history.length,
    live: opts.live,
  });

  let tools = opts.toolCatalog ? wrap(toolsHeading, "available_tools", opts.toolCatalog) : "";
  const toolShare = hasHistory ? 0.3 : 0.5;
  const toolCap = Math.max(4_000, Math.floor(opts.maxChars * toolShare) - opts.protocol.length);
  if (tools.length > toolCap) {
    tools = opts.trimToolCatalog(tools, toolCap);
  }

  const afterTools = Math.max(4_000, opts.maxChars - opts.protocol.length - tools.length - 400);
  const liveShare = isCompactTurn ? 0.22 : hasHistory ? 0.36 : 0.6;
  const live = truncateMiddleWithNotice(
    opts.live,
    Math.max(4_000, Math.floor(afterTools * liveShare)),
  );
  const remAfterLive = Math.max(0, afterTools - live.length);

  const systemBody = opts.system.trim();
  let systemCap: number;
  if (!hasHistory) {
    systemCap = Math.max(3_000, Math.floor(remAfterLive * 0.85));
  } else if (isCompactTurn) {
    systemCap = Math.min(6_000, Math.max(2_000, Math.floor(afterTools * 0.1)));
  } else {
    systemCap = Math.min(
      16_000,
      Math.max(3_000, Math.min(Math.floor(afterTools * 0.22), Math.floor(remAfterLive * 0.42))),
    );
  }
  const system = systemBody
    ? wrap(systemHeading, "system_instructions", truncateMiddleWithNotice(systemBody, systemCap))
    : "";

  const historyBudget = Math.max(0, afterTools - live.length - system.length);

  const liveHasUserMsg = live.includes("### USER MESSAGE") || live.includes("<user_message>");
  let primaryGoalIdx = -1;
  let latestUserIdx = -1;
  for (let i = 0; i < opts.history.length; i += 1) {
    if (isSubstantiveUserHistoryEntry(opts.history[i]!, opts.isWrapperUserMessage)) {
      primaryGoalIdx = i;
      break;
    }
  }
  if (!liveHasUserMsg) {
    for (let i = opts.history.length - 1; i >= 0; i -= 1) {
      if (isSubstantiveUserHistoryEntry(opts.history[i]!, opts.isWrapperUserMessage)) {
        latestUserIdx = i;
        break;
      }
    }
  }
  if (latestUserIdx === primaryGoalIdx) {
    latestUserIdx = -1;
  }

  // Age-tiered per-entry caps: the last 4 entries stay rich (working memory), while older turns
  // condense to compact digests so 15-25+ turns fit instead of 2-3 turns wiping older progress.
  const recentEntryCap = isCompactTurn
    ? Math.min(3_200, Math.max(1_000, Math.floor(historyBudget * 0.09)))
    : Math.min(3_600, Math.max(1_200, Math.floor(historyBudget * 0.16)));
  const olderEntryCap = isCompactTurn
    ? Math.min(1_600, Math.max(600, Math.floor(historyBudget * 0.04)))
    : Math.min(1_100, Math.max(500, Math.floor(historyBudget * 0.05)));
  const primaryGoalCap = Math.min(10_000, Math.max(2_500, Math.floor(historyBudget * 0.3)));
  const latestUserCap = Math.min(2_500, Math.max(800, Math.floor(historyBudget * 0.1)));

  const keptItems: Array<{ readonly idx: number; readonly text: string }> = [];
  let used = 0;
  for (let i = opts.history.length - 1; i >= 0; i -= 1) {
    const raw = opts.history[i]!;
    const ageFromEnd = opts.history.length - 1 - i;
    const cap =
      i === primaryGoalIdx ? primaryGoalCap : ageFromEnd < 4 ? recentEntryCap : olderEntryCap;
    const candidate = raw.length > cap ? truncateMiddleWithNotice(raw, cap) : raw;
    if (used + candidate.length + 2 <= historyBudget) {
      keptItems.unshift({ idx: i, text: candidate });
      used += candidate.length + 2;
      continue;
    }
    if (keptItems.length === 0 && historyBudget >= 600) {
      const fitted = truncateMiddleWithNotice(candidate, historyBudget - 2);
      keptItems.unshift({ idx: i, text: fitted });
      used += fitted.length + 2;
    }
    break;
  }

  const keptIdxSet = new Set(keptItems.map((item) => item.idx));
  const toPin: Array<{ readonly idx: number; readonly text: string }> = [];
  if (primaryGoalIdx >= 0 && !keptIdxSet.has(primaryGoalIdx) && historyBudget >= 800) {
    const text = truncateMiddleWithNotice(opts.history[primaryGoalIdx]!, primaryGoalCap);
    toPin.push({ idx: primaryGoalIdx, text });
  }
  if (latestUserIdx >= 0 && !keptIdxSet.has(latestUserIdx) && historyBudget >= 800) {
    const text = truncateMiddleWithNotice(opts.history[latestUserIdx]!, latestUserCap);
    toPin.push({ idx: latestUserIdx, text });
  }

  if (toPin.length > 0) {
    const pinCost = toPin.reduce((sum, item) => sum + item.text.length + 2, 0);
    while (keptItems.length > 0 && used + pinCost > historyBudget) {
      const dropped = keptItems.shift()!;
      used -= dropped.text.length + 2;
    }
    if (used + pinCost <= historyBudget) {
      keptItems.unshift(...toPin);
      used += pinCost;
    } else if (toPin[0] && toPin[0].text.length + 2 <= historyBudget) {
      while (keptItems.length > 0 && used + toPin[0].text.length + 2 > historyBudget) {
        const dropped = keptItems.shift()!;
        used -= dropped.text.length + 2;
      }
      if (used + toPin[0].text.length + 2 <= historyBudget) {
        keptItems.unshift(toPin[0]);
        used += toPin[0].text.length + 2;
      }
    }
  }

  // Keep entries strictly in chronological order (e.g. primaryGoalIdx < latestUserIdx < recent).
  keptItems.sort((a, b) => a.idx - b.idx);

  const omitted = Math.max(0, opts.history.length - keptItems.length);
  const history =
    opts.history.length > 0
      ? wrap(
          historyHeading,
          "earlier_conversation",
          [
            omitted > 0 ? `[${omitted} older item(s) left out to fit the prompt]` : "",
            ...keptItems.map((item) => item.text),
          ]
            .filter(Boolean)
            .join("\n\n"),
        )
      : "";
  const text = [opts.protocol, system, tools, history, live].filter(Boolean).join("\n\n");
  return text.length <= opts.maxChars ? text : truncateMiddleWithNotice(text, opts.maxChars);
}

export interface BackendLaneSnapshot {
  readonly maxLanes: number;
  readonly busyCount: number;
  readonly ownedByKey: boolean;
  readonly hasFreeUnownedLane: boolean;
}

/**
 * Decides whether a heavy PowerPoint Opus (`max`/`xhigh`) request may fast-route to Word without
 * evicting active Word sessions or overloading Word's single shared AugLoop WebSocket.
 */
export function canFastRouteToWordSafely(
  snapshot: BackendLaneSnapshot,
  isStickyWord: boolean,
): boolean {
  if (snapshot.ownedByKey) return true;
  if (!snapshot.hasFreeUnownedLane) return false;
  // Cap concurrent fast-routed pressure on Word's shared WS (4+ heavy parallel turns triggered code=1006).
  const maxBusyForFastRoute = isStickyWord
    ? Math.max(3, Math.floor(snapshot.maxLanes * 0.75))
    : Math.min(3, Math.max(2, Math.floor(snapshot.maxLanes * 0.5)));
  return snapshot.busyCount < maxBusyForFastRoute;
}
