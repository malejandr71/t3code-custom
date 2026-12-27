/// <reference lib="dom" />
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- Playwright + SignalR ChatHub session driver for Microsoft 365 Copilot Chat (copilot.cloud.microsoft/chat).
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { BrowserContext, Page, WebSocket as PwWebSocket } from "playwright-core";

import {
  CopilotAuthRequiredError,
  CopilotModelUnavailableError,
  CopilotRefusedError,
  CopilotTransientError,
  CopilotTurnCancelledError,
  sanitizeUpstreamErrorCode,
  type CopilotOfficeMutationInfo,
  type CopilotSendTurnOptions,
  type CopilotSendTurnResult,
  type CopilotTurnImage,
} from "./browserEngine.ts";
import {
  detectM365SandboxTextArtifact,
  inspectM365MessageForOfficeMutation,
  isDisallowedM365Mutation,
} from "./directM365ChatEngine.ts";
import type { CopilotWebModelSpec } from "./modelCatalog.ts";

export const M365_COPILOT_CHAT_URL = "https://copilot.cloud.microsoft/chat";

const M365_COMPOSER_SELECTOR =
  '#m365-chat-editor-target-element, [role="textbox"][aria-label*="Copilot" i], [contenteditable="true"][role="textbox"]';
const M365_MODEL_TRIGGER_SELECTOR = 'button[aria-label*="Model Selector" i]';
const M365_TEMP_CHAT_SELECTOR = 'button[aria-label="Temporary chat" i]';
const M365_NEW_CHAT_SELECTOR =
  'button:has-text("New chat"), a:has-text("New chat"), button[aria-label="New chat" i]';
const M365_STOP_BUTTON_SELECTOR = 'button[aria-label*="Stop" i], button[title*="Stop" i]';
const M365_SEND_BUTTON_SELECTOR =
  'button[aria-label="Send" i], button[aria-label*="Submit" i], button[data-testid*="send" i]';
/** Any open modal surface that would intercept pointer events on the composer. */
const M365_MODAL_DIALOG_SELECTOR =
  'dialog[open], [role="alertdialog"], [role="dialog"][aria-modal="true"]';
/** "Leave temporary chat?" confirmation shown when starting a new chat from a temporary chat. */
const M365_LEAVE_TEMP_DIALOG_AUTOMATION_ID = "leaveTemporaryChatDialog";
/** One-time "Before we get started…" image consent (accepted on the user's instruction). */
const M365_IMAGE_CONSENT_TEXT =
  /permission of any people in the images|help you analyze and edit your images/i;
const M365_ADD_BUTTON_SELECTOR = 'button[aria-label="Add" i]';
const M365_FILE_INPUT_SELECTOR = 'input[type="file"]';
const M365_ATTACHMENT_CHIP_SELECTOR = '[aria-label^="Remove attachment" i]';
const M365_IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
};

const IGNORED_MESSAGE_TYPES = new Set([
  "NetworkInfo",
  "Progress",
  "ReferencesListComplete",
  "HintInvocation",
  "InternalSearchQuery",
  "InternalSearchResult",
  "RenderCardRequest",
  "ActionRequest",
  "Disengaged",
  "Loader",
]);

interface ActiveM365Turn {
  accumulated: string;
  thoughts: string;
  mutationTools: Set<string>;
  blockMutation?: boolean;
  allowM365Sandbox?: boolean;
  allowLoopPageMutation?: boolean;
  allowPowerPointMutation?: boolean;
  allowWordMutation?: boolean;
  blockedMutationDetected?: boolean;
  stopTriggered?: boolean;
  onBlockedMutation?: () => void;
  done: boolean;
  finalText?: string;
  error?: string;
  refused?: boolean;
  onDelta?: ((delta: string) => void) | undefined;
  onThought?: ((thought: string) => void) | undefined;
  resolveWait?: () => void;
  /** Last time Copilot streamed anything for this turn (progress, reasoning, text, result). */
  lastActivityAt: number;
}

/** Copilot keeps working while it streams; give up only after this long with no frame at all. */
const M365_TURN_IDLE_TIMEOUT_MS = 240_000;
/** Hard cap for one turn, however long it keeps streaming. */
const M365_TURN_MAX_MS = 20 * 60_000;
/** How long Send may be ignored (uploads still processing) before the turn fails fast. */
const M365_SEND_CONFIRM_TIMEOUT_MS = 90_000;
/** Per-attachment upload spinners. Send clicks are silently ignored while any is showing. */
const M365_BUSY_SELECTOR = '[aria-busy="true"], [role="progressbar"]';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isMicrosoftAuthHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host.includes("login.microsoftonline.com") ||
      host.includes("login.live.com") ||
      host.includes("account.live.com") ||
      host.includes("login.microsoft.com")
    );
  } catch {
    return false;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new CopilotTurnCancelledError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CopilotTurnCancelledError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Temporary chats are opt-in (`M365_COPILOT_TEMP_CHAT=1`): Copilot hides the upload button in
 * them, so an agent there cannot look at screenshots or video frames.
 */
function shouldUseTemporaryChat(): boolean {
  return ["1", "true"].includes((process.env.M365_COPILOT_TEMP_CHAT ?? "").toLowerCase());
}

interface M365DialogClickPlan {
  readonly found: boolean;
  readonly automationId: string;
  readonly buttonIndex: number;
  readonly buttonLabel: string;
  readonly text: string;
}

/**
 * Inspects the top-most visible modal dialog and picks the button to press.
 * `confirm` picks the affirmative action (Leave / Continue / OK…); otherwise the
 * dismissive one (Cancel / Stay / Close…). Runs in the page.
 */
function planDialogClick(args: {
  readonly selector: string;
  readonly confirm: boolean;
  readonly onlyAutomationId?: string;
}): M365DialogClickPlan {
  const none = { found: false, automationId: "", buttonIndex: -1, buttonLabel: "", text: "" };
  const dialogs = [...document.querySelectorAll<HTMLElement>(args.selector)].filter((el) => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== "hidden";
  });
  const dialog = dialogs.at(-1);
  if (!dialog) return none;
  const automationId = dialog.getAttribute("data-automation-id") ?? "";
  const text = (dialog.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
  if (args.onlyAutomationId && automationId !== args.onlyAutomationId) {
    return { ...none, found: true, automationId, text };
  }
  const buttons = [...dialog.querySelectorAll<HTMLButtonElement>("button")].filter((b) => {
    const rect = b.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && !b.disabled;
  });
  const label = (b: HTMLButtonElement) =>
    `${b.textContent ?? ""} ${b.getAttribute("aria-label") ?? ""}`.trim().replace(/\s+/g, " ");
  const negative = /\b(cancel|stay|keep|close|dismiss|back|no|not now)\b/i;
  const positive =
    /\b(leave|continue|new chat|start|yes|ok|okay|confirm|discard|end|exit|got it|accept)\b/i;
  let index = -1;
  if (args.confirm) {
    index = buttons.findIndex((b) => positive.test(label(b)) && !negative.test(label(b)));
    if (index < 0) {
      const nonNegative = buttons
        .map((b, i) => ({ b, i }))
        .filter(({ b }) => !negative.test(label(b)));
      index = nonNegative.at(-1)?.i ?? -1;
    }
  } else {
    index = buttons.findIndex((b) => negative.test(label(b)));
  }
  return {
    found: true,
    automationId,
    buttonIndex: index,
    buttonLabel: index >= 0 ? label(buttons[index]!) : "",
    text,
  };
}

function isPlaywrightUiError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "TimeoutError" ||
    /locator\.|page\.|Timeout \d+ms exceeded|intercepts pointer events|Target (page|closed)|Execution context was destroyed/i.test(
      err.message,
    )
  );
}

function modelLabelMatchesAria(ariaLabel: string, uiLabel: string): boolean {
  const pattern = new RegExp(`^${escapeRegExp(uiLabel)}(?:,|\\s*$)`, "i");
  return pattern.test(ariaLabel.trim());
}

interface SignalRMessageItem {
  author?: string;
  messageType?: string | null;
  contentType?: string | null;
  responseIdentifier?: string | null;
  addToChainOfThought?: boolean;
  text?: string | null;
  adaptiveCards?: ReadonlyArray<unknown>;
}

interface SignalRFrame {
  type?: number;
  target?: string;
  error?: string;
  arguments?: Array<{
    cursor?: unknown;
    messages?: SignalRMessageItem[];
  }>;
  item?: {
    messages?: SignalRMessageItem[];
    result?: {
      value?: string;
      message?: string;
    };
  };
}

export class M365CopilotChatSession {
  private readonly getContext: (signal?: AbortSignal) => Promise<BrowserContext>;
  private readonly log: (line: string) => void;
  private page: Page | undefined;
  private wsAttachedPages = new WeakSet<Page>();
  private activeChatHubSockets = new Set<PwWebSocket>();
  private activeTurn: ActiveM365Turn | undefined;
  private activeModelLabel: string | undefined;
  private hasSentTurn = false;
  /** Bumped by resetState(); a turn that sees it change was cut off by a browser reset. */
  private resetGeneration = 0;

  constructor(options: {
    readonly getContext: (signal?: AbortSignal) => Promise<BrowserContext>;
    readonly log: (line: string) => void;
  }) {
    this.getContext = options.getContext;
    this.log = options.log;
  }

  /** Changes whenever the M365 chat page (and so its conversation) is dropped. */
  get generation(): number {
    return this.resetGeneration;
  }

  resetState(): void {
    this.resetGeneration += 1;
    this.page = undefined;
    this.activeChatHubSockets.clear();
    this.activeTurn = undefined;
    this.activeModelLabel = undefined;
    this.hasSentTurn = false;
  }

  /** Closes only the M365 chat page (the shared browser and the PowerPoint page stay open). */
  async closePage(): Promise<void> {
    const page = this.page;
    this.resetState();
    if (page && !page.isClosed()) await page.close().catch(() => {});
  }

  async recoverPage(): Promise<void> {
    this.activeModelLabel = undefined;
    const page = this.page;
    if (page && !page.isClosed()) {
      // Prefer a non-destructive recovery: close overlays and stop a stuck generation, but keep
      // the current conversation so a retried incremental (delta) prompt still has its context.
      const cleared = await this.dismissBlockingDialogs(page, {
        confirmLeaveTemporaryChat: false,
      }).catch(() => false);
      const stopBtn = page.locator(M365_STOP_BUTTON_SELECTOR).first();
      if (await stopBtn.isVisible().catch(() => false)) {
        await stopBtn.click({ timeout: 2_000 }).catch(() => {});
        await sleep(800).catch(() => {});
      }
      const composerUsable =
        cleared &&
        isMicrosoftAuthHost(page.url()) === false &&
        /copilot\.cloud\.microsoft\/chat/i.test(page.url()) &&
        (await page
          .locator(M365_COMPOSER_SELECTOR)
          .first()
          .isEditable({ timeout: 2_000 })
          .catch(() => false));
      if (composerUsable && this.hasSentTurn) {
        this.log("[m365-copilot] Recovered page in place (conversation kept)");
        return;
      }
    }
    this.hasSentTurn = false;
    this.activeChatHubSockets.clear();
    if (this.page && !this.page.isClosed()) {
      await this.page
        .goto(M365_COPILOT_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 })
        .catch(() => {});
    }
  }

  /**
   * Closes any modal dialog covering the chat UI. The "Leave temporary chat?" dialog is
   * confirmed when `confirmLeaveTemporaryChat` is set (we asked for a new chat), otherwise
   * cancelled. Unknown dialogs are cancelled / escaped. Returns true when no dialog remains.
   */
  private async dismissBlockingDialogs(
    page: Page,
    options: { readonly confirmLeaveTemporaryChat: boolean },
    signal?: AbortSignal,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (signal?.aborted) throw new CopilotTurnCancelledError();
      const probe = await page
        .evaluate(planDialogClick, { selector: M365_MODAL_DIALOG_SELECTOR, confirm: false })
        .catch(() => undefined);
      if (!probe?.found) return true;

      const isLeaveTemp = probe.automationId === M365_LEAVE_TEMP_DIALOG_AUTOMATION_ID;
      const isImageConsent = M365_IMAGE_CONSENT_TEXT.test(probe.text);
      const confirm = (isLeaveTemp && options.confirmLeaveTemporaryChat) || isImageConsent;
      const plan = confirm
        ? await page
            .evaluate(planDialogClick, { selector: M365_MODAL_DIALOG_SELECTOR, confirm: true })
            .catch(() => probe)
        : probe;

      let clicked = false;
      if (plan.buttonIndex >= 0) {
        const button = page
          .locator(M365_MODAL_DIALOG_SELECTOR)
          .last()
          .locator("button:visible")
          .nth(plan.buttonIndex);
        clicked = await button
          .click({ timeout: 3_000 })
          .then(() => true)
          .catch(() =>
            button
              .click({ timeout: 2_000, force: true })
              .then(() => true)
              .catch(() => false),
          );
      }
      if (!clicked) {
        await page.keyboard.press("Escape").catch(() => {});
      }
      this.log(
        `[m365-copilot] ${confirm ? "Confirmed" : "Dismissed"} dialog ${probe.automationId || (isImageConsent ? "imageConsent" : "(unnamed)")}${
          clicked ? ` via "${plan.buttonLabel}"` : " via Escape"
        }`,
      );
      if (isLeaveTemp && confirm) this.activeModelLabel = undefined;
      await sleep(700, signal);
    }
    const stillOpen = await page
      .locator(M365_MODAL_DIALOG_SELECTOR)
      .first()
      .isVisible()
      .catch(() => false);
    return !stillOpen;
  }

  /** Focuses the composer even if an overlay briefly intercepts pointer events. */
  private async focusComposer(page: Page, signal?: AbortSignal): Promise<void> {
    const composer = page.locator(M365_COMPOSER_SELECTOR).first();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await this.dismissBlockingDialogs(page, { confirmLeaveTemporaryChat: false }, signal);
      const ok = await composer
        .click({ timeout: 4_000 })
        .then(() => true)
        .catch(() => false);
      if (ok) return;
      if (signal?.aborted) throw new CopilotTurnCancelledError();
    }
    // Last resort: focus programmatically (the paste path below also focuses via DOM).
    const focused = await page
      .evaluate((sel) => {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (!el) return false;
        el.focus();
        return document.activeElement === el || el.contains(document.activeElement);
      }, M365_COMPOSER_SELECTOR)
      .catch(() => false);
    if (!focused) {
      throw new CopilotTransientError(
        "M365 Copilot Chat composer is blocked and cannot be focused.",
      );
    }
  }

  private attachChatHubTap(page: Page): void {
    if (this.wsAttachedPages.has(page)) return;
    this.wsAttachedPages.add(page);

    page.on("websocket", (ws: PwWebSocket) => {
      if (!/chathub/i.test(ws.url())) return;
      this.activeChatHubSockets.add(ws);
      ws.on("close", () => {
        this.activeChatHubSockets.delete(ws);
      });

      ws.on("framereceived", (ev) => {
        if (typeof ev.payload !== "string") return;
        const turn = this.activeTurn;
        if (!turn || turn.done) return;

        const frames: SignalRFrame[] = [];
        for (const rawPart of ev.payload.split("\u001e").filter(Boolean)) {
          try {
            frames.push(JSON.parse(rawPart) as SignalRFrame);
          } catch {
            continue;
          }
        }
        if (frames.length === 0) return;

        const latchBlocked = () => {
          if (
            isDisallowedM365Mutation(turn.mutationTools, {
              blockMutation: Boolean(turn.blockMutation),
              ...(turn.allowM365Sandbox ? { allowM365Sandbox: true } : {}),
              ...(turn.allowLoopPageMutation ? { allowLoopPageMutation: true } : {}),
              ...(turn.allowPowerPointMutation ? { allowPowerPointMutation: true } : {}),
              ...(turn.allowWordMutation ? { allowWordMutation: true } : {}),
            })
          ) {
            turn.blockedMutationDetected = true;
            if (!turn.stopTriggered) {
              turn.onBlockedMutation?.();
            }
          }
        };

        // Pass 0: scan all frames in the SignalR batch for close/error/disengaged BEFORE emitting
        // deltas or resolving a type-2 completion in the same payload.
        for (const frame of frames) {
          if (frame.type === 7) {
            if (turn.blockedMutationDetected) {
              turn.finalText = "";
              turn.done = true;
              turn.resolveWait?.();
              return;
            }
            const safeErr = sanitizeUpstreamErrorCode(frame.error);
            turn.error = `M365 Copilot Chat closed by server${safeErr ? `: ${safeErr}` : "."}`;
            turn.done = true;
            turn.resolveWait?.();
            return;
          }
          if (frame.type === 1 && frame.target === "update") {
            for (const arg of frame.arguments ?? []) {
              for (const msg of arg?.messages ?? []) {
                inspectM365MessageForOfficeMutation(msg, turn.mutationTools);
                latchBlocked();
                const mt = (msg.messageType ?? "").trim().toLowerCase();
                if (mt === "disengaged") {
                  if (turn.blockedMutationDetected) {
                    turn.finalText = "";
                    turn.done = true;
                    turn.resolveWait?.();
                    return;
                  }
                  turn.error = "M365 Copilot Chat disengaged.";
                  turn.refused = true;
                  turn.done = true;
                  turn.resolveWait?.();
                  return;
                }
                if (mt === "autherror") {
                  if (turn.blockedMutationDetected) {
                    turn.finalText = "";
                    turn.done = true;
                    turn.resolveWait?.();
                    return;
                  }
                  turn.error = "M365 Copilot Chat auth error.";
                  turn.done = true;
                  turn.resolveWait?.();
                  return;
                }
              }
            }
          }
          if (frame.type === 2) {
            const messages = Array.isArray(frame.item?.messages) ? frame.item!.messages : [];
            for (const m of messages) {
              inspectM365MessageForOfficeMutation(m, turn.mutationTools);
              if (
                m.author === "bot" &&
                typeof m.text === "string" &&
                detectM365SandboxTextArtifact(
                  m.text,
                  turn.mutationTools.has("m365_cloud_code_sandbox"),
                )
              ) {
                turn.mutationTools.add("m365_sandbox_mnt_data");
              }
              latchBlocked();
              const mt = (m.messageType ?? "").trim().toLowerCase();
              if (mt === "disengaged") {
                if (turn.blockedMutationDetected) {
                  turn.finalText = "";
                  turn.done = true;
                  turn.resolveWait?.();
                  return;
                }
                turn.error = "M365 Copilot Chat disengaged.";
                turn.refused = true;
                turn.done = true;
                turn.resolveWait?.();
                return;
              }
              if (mt === "autherror") {
                if (turn.blockedMutationDetected) {
                  turn.finalText = "";
                  turn.done = true;
                  turn.resolveWait?.();
                  return;
                }
                turn.error = "M365 Copilot Chat auth error.";
                turn.done = true;
                turn.resolveWait?.();
                return;
              }
            }
            const resultVal = frame.item?.result?.value ?? "";
            const resultValLower = resultVal.trim().toLowerCase();
            const resultMsg = frame.item?.result?.message ?? "";
            const safeVal = sanitizeUpstreamErrorCode(resultVal) ?? "error";
            const safeMsg = sanitizeUpstreamErrorCode(resultMsg);
            if (resultValLower && resultValLower !== "success") {
              if (turn.blockedMutationDetected) {
                turn.finalText = "";
                turn.done = true;
                turn.resolveWait?.();
                return;
              }
              turn.error = `M365 Copilot Chat returned ${safeVal}${safeMsg ? `: ${safeMsg}` : ""}.`;
              if (/unauthorized|authentication/i.test(resultVal)) {
                turn.refused = false;
              } else if (
                /throttled|ratelimit|quota|contentfiltered|disengaged|offense/i.test(resultVal)
              ) {
                turn.refused = true;
              }
              turn.done = true;
              turn.resolveWait?.();
              return;
            }
          }
          if (frame.type === 3 && frame.error) {
            if (turn.blockedMutationDetected) {
              turn.finalText = "";
              turn.done = true;
              turn.resolveWait?.();
              return;
            }
            const safeErr = sanitizeUpstreamErrorCode(frame.error);
            turn.error = `M365 Copilot Chat stream error${safeErr ? `: ${safeErr}` : "."}`;
            turn.done = true;
            turn.resolveWait?.();
            return;
          }
        }

        for (const frame of frames) {
          // Pings (type 6) arrive while idle too; only real turn traffic counts as activity.
          if (frame.type === 1 || frame.type === 2 || frame.type === 3) {
            turn.lastActivityAt = Date.now();
          }

          if (frame.type === 1 && frame.target === "update") {
            if (turn.blockedMutationDetected) continue;
            for (const arg of frame.arguments ?? []) {
              if (!Array.isArray(arg?.messages)) continue;
              for (const msg of arg.messages) {
                if (msg.author !== "bot" || typeof msg.text !== "string") continue;
                const msgType = msg.messageType ?? "";
                if (
                  msgType === "Reasoning" ||
                  msgType === "InternalThinking" ||
                  msg.contentType === "ChainOfThought" ||
                  msg.addToChainOfThought === true
                ) {
                  const cleaned = msg.text.trim();
                  if (cleaned && cleaned !== turn.thoughts) {
                    turn.thoughts = cleaned;
                    turn.onThought?.(cleaned);
                  }
                  continue;
                }
                if (msgType && IGNORED_MESSAGE_TYPES.has(msgType)) continue;
                if (msg.contentType === "EarlyProgress") continue;
                if (msgType && msgType !== "Chat") continue;

                if (arg.cursor) {
                  turn.accumulated += msg.text;
                  turn.onDelta?.(msg.text);
                } else if (
                  msg.text.startsWith(turn.accumulated) &&
                  msg.text.length > turn.accumulated.length
                ) {
                  const delta = msg.text.slice(turn.accumulated.length);
                  turn.accumulated = msg.text;
                  turn.onDelta?.(delta);
                } else if (msg.text.length > turn.accumulated.length) {
                  turn.accumulated = msg.text;
                }
              }
            }
            continue;
          }

          if (frame.type === 2) {
            if (turn.blockedMutationDetected) {
              turn.finalText = "";
              turn.done = true;
              turn.resolveWait?.();
              return;
            }
            const messages = Array.isArray(frame.item?.messages) ? frame.item!.messages : [];
            const botMsgs = messages.filter(
              (m) =>
                m.author === "bot" &&
                (!m.messageType || m.messageType === "Chat") &&
                m.contentType !== "EarlyProgress" &&
                typeof m.text === "string" &&
                m.text.trim().length > 0,
            );
            const resultVal = frame.item?.result?.value ?? "";
            const resultValLower = resultVal.trim().toLowerCase();
            const resultMsg = frame.item?.result?.message ?? "";

            const finalCandidate =
              botMsgs.at(-1)?.text ?? (resultValLower === "success" ? resultMsg : "");

            if (finalCandidate) {
              if (
                finalCandidate.startsWith(turn.accumulated) &&
                finalCandidate.length > turn.accumulated.length
              ) {
                const tail = finalCandidate.slice(turn.accumulated.length);
                turn.accumulated = finalCandidate;
                turn.onDelta?.(tail);
              }
              turn.finalText = finalCandidate;
            } else if (turn.accumulated.trim()) {
              turn.finalText = turn.accumulated;
            } else {
              turn.error = `M365 Copilot Chat returned ${sanitizeUpstreamErrorCode(resultVal) ?? "empty"}.`;
            }

            turn.done = true;
            turn.resolveWait?.();
            return;
          }

          if (frame.type === 3) {
            if (!turn.done && turn.blockedMutationDetected) {
              turn.finalText = "";
              turn.done = true;
              turn.resolveWait?.();
            } else if (!turn.done && turn.accumulated.trim()) {
              turn.finalText = turn.accumulated;
              turn.done = true;
              turn.resolveWait?.();
            }
            return;
          }
        }
      });
    });
  }

  private async ensurePage(signal?: AbortSignal): Promise<Page> {
    if (signal?.aborted) throw new CopilotTurnCancelledError();
    const context = await this.getContext(signal);

    // Work on a local reference: resetState() can clear this.page while we await below.
    let page = this.page;
    if (!page || page.isClosed()) {
      const existing = context
        .pages()
        .find((p) => !p.isClosed() && /copilot\.cloud\.microsoft\/chat/i.test(p.url()));
      page = existing ?? (await context.newPage());
      this.page = page;
    }

    this.attachChatHubTap(page);

    if (!/copilot\.cloud\.microsoft\/chat/i.test(page.url())) {
      await page.goto(M365_COPILOT_CHAT_URL, {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      });
    }

    if (isMicrosoftAuthHost(page.url())) {
      throw new CopilotAuthRequiredError(
        "Microsoft M365 Copilot session expired. Run `codex-m365-copilot --signin`.",
      );
    }

    // Wait for composer + model selector to mount.
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new CopilotTurnCancelledError();
      if (page.isClosed() || this.page !== page) {
        throw new CopilotTransientError("M365 Copilot Chat page was closed while loading.");
      }
      if (isMicrosoftAuthHost(page.url())) {
        throw new CopilotAuthRequiredError(
          "Microsoft M365 Copilot session expired. Run `codex-m365-copilot --signin`.",
        );
      }
      const ready = await page
        .evaluate(
          ({ composerSel, modelSel }) => {
            const c = document.querySelector(composerSel);
            const m = document.querySelector(modelSel);
            const hasSignInOnly =
              !c &&
              [...document.querySelectorAll("button, a")].some(
                (el) => (el.textContent ?? "").trim().toLowerCase() === "sign in",
              );
            return {
              hasComposer: Boolean(c && c.getBoundingClientRect().width > 80),
              hasModel: Boolean(m && !m.hasAttribute("disabled")),
              hasSignInOnly,
            };
          },
          { composerSel: M365_COMPOSER_SELECTOR, modelSel: M365_MODEL_TRIGGER_SELECTOR },
        )
        .catch(() => ({ hasComposer: false, hasModel: false, hasSignInOnly: false }));

      if (ready.hasSignInOnly) {
        throw new CopilotAuthRequiredError(
          "Microsoft M365 Copilot is signed out. Run `codex-m365-copilot --signin`.",
        );
      }
      if (ready.hasComposer && ready.hasModel) {
        return page;
      }
      await sleep(750, signal);
    }

    throw new CopilotTransientError("M365 Copilot Chat did not finish loading.");
  }

  private async startFreshChatIfNeeded(
    page: Page,
    newConversation: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const wantTemp = shouldUseTemporaryChat();

    // Clear anything left over from a previous turn before touching the UI.
    await this.dismissBlockingDialogs(page, { confirmLeaveTemporaryChat: newConversation }, signal);

    if (newConversation && this.hasSentTurn) {
      const newChatBtn = page.locator(M365_NEW_CHAT_SELECTOR).first();
      let reset = false;
      if (await newChatBtn.isVisible().catch(() => false)) {
        await newChatBtn.click({ timeout: 5_000 }).catch(() => {});
        // In a temporary chat, Copilot asks "Leave temporary chat?" — confirm it.
        const dialogDeadline = Date.now() + 3_000;
        while (Date.now() < dialogDeadline) {
          const leaveDialogVisible = await page
            .locator(`[data-automation-id="${M365_LEAVE_TEMP_DIALOG_AUTOMATION_ID}"]`)
            .first()
            .isVisible()
            .catch(() => false);
          if (leaveDialogVisible) break;
          await sleep(250, signal);
        }
        reset = await this.dismissBlockingDialogs(
          page,
          { confirmLeaveTemporaryChat: true },
          signal,
        );
        await sleep(1_200, signal);
      }
      if (!reset) {
        // Fallback: a fresh navigation always yields a new chat.
        await page.goto(M365_COPILOT_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
        await this.ensurePage(signal);
        await this.dismissBlockingDialogs(page, { confirmLeaveTemporaryChat: true }, signal);
      }
      this.activeModelLabel = undefined;
      this.hasSentTurn = false;
    }

    if (!wantTemp && !this.hasSentTurn) {
      // A page left in a temporary chat (older bridge default) has no upload button: start a
      // regular chat instead. Nothing was sent in this conversation yet, so nothing is lost.
      const composer = page.locator(M365_COMPOSER_SELECTOR).first();
      const aria = (await composer.getAttribute("aria-label").catch(() => "")) ?? "";
      if (/temporarily/i.test(aria)) {
        const tempBtn = page.locator(M365_TEMP_CHAT_SELECTOR).first();
        if (await tempBtn.isVisible().catch(() => false)) {
          await tempBtn.click({ timeout: 4_000 }).catch(() => {});
          await sleep(1_200, signal);
          await this.dismissBlockingDialogs(page, { confirmLeaveTemporaryChat: true }, signal);
        }
        const stillTemp = /temporarily/i.test(
          (await composer.getAttribute("aria-label").catch(() => "")) ?? "",
        );
        if (stillTemp) {
          await page.goto(M365_COPILOT_CHAT_URL, {
            waitUntil: "domcontentloaded",
            timeout: 60_000,
          });
          await this.ensurePage(signal);
        }
        this.activeModelLabel = undefined;
      }
    }

    if (wantTemp && !this.hasSentTurn) {
      const composer = page.locator(M365_COMPOSER_SELECTOR).first();
      const aria = (await composer.getAttribute("aria-label").catch(() => "")) ?? "";
      if (!/temporarily/i.test(aria)) {
        const tempBtn = page.locator(M365_TEMP_CHAT_SELECTOR).first();
        if (await tempBtn.isVisible().catch(() => false)) {
          await tempBtn.click({ timeout: 4_000 }).catch(() => {});
          await sleep(1_200, signal);
          this.activeModelLabel = undefined;
        }
      }
    }
  }

  private async ensureModelSelected(
    page: Page,
    target: CopilotWebModelSpec,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.dismissBlockingDialogs(page, { confirmLeaveTemporaryChat: false }, signal);
    const trigger = page.locator(M365_MODEL_TRIGGER_SELECTOR).first();
    if (!(await trigger.isVisible().catch(() => false))) {
      throw new CopilotTransientError("M365 Copilot model selector button is not visible.");
    }

    const currentAria = (await trigger.getAttribute("aria-label").catch(() => "")) ?? "";
    if (modelLabelMatchesAria(currentAria, target.uiLabel)) {
      this.activeModelLabel = target.uiLabel;
      return;
    }

    // Open menu (retry until Fluent UI popover renders menu items after hydration).
    let menuReady = false;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      if (signal?.aborted) throw new CopilotTurnCancelledError();
      await trigger.click({ timeout: 5_000 }).catch(() => {});
      await sleep(900, signal);
      const hasMenuItems = await page
        .locator('[role="menu"] [role="menuitemradio"]:has-text("Auto")')
        .first()
        .isVisible()
        .catch(() => false);
      if (hasMenuItems) {
        menuReady = true;
        break;
      }
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(1_500, signal);
    }

    if (!menuReady) {
      throw new CopilotTransientError("M365 Copilot model menu did not populate.");
    }

    // Expand GPT submenu via hover (and ArrowRight fallback).
    const exactOption = page
      .locator('[role="menu"] [role="menuitemradio"]')
      .filter({ hasText: new RegExp(`^${escapeRegExp(target.uiLabel)}$`) })
      .first();

    if (!(await exactOption.isVisible().catch(() => false))) {
      const gptRow = page
        .locator('[role="menu"] [role="menuitem"][aria-haspopup="menu"]')
        .filter({ hasText: /GPT|OpenAI/i })
        .first();
      if (await gptRow.isVisible().catch(() => false)) {
        await gptRow.hover({ timeout: 4_000 }).catch(() => {});
        await sleep(800, signal);
        if (!(await exactOption.isVisible().catch(() => false))) {
          await gptRow.focus().catch(() => {});
          await page.keyboard.press("ArrowRight").catch(() => {});
          await sleep(700, signal);
        }
      }
    }

    if (!(await exactOption.isVisible().catch(() => false))) {
      await page.keyboard.press("Escape").catch(() => {});
      this.activeModelLabel = undefined;
      throw new CopilotModelUnavailableError(target.uiLabel, currentAria);
    }

    await exactOption.click({ timeout: 4_000 });
    await sleep(600, signal);

    const updatedAria = (await trigger.getAttribute("aria-label").catch(() => "")) ?? "";
    if (!modelLabelMatchesAria(updatedAria, target.uiLabel)) {
      this.activeModelLabel = undefined;
      throw new CopilotModelUnavailableError(target.uiLabel, updatedAria);
    }

    this.activeModelLabel = target.uiLabel;
    this.log(`[m365-copilot] Selected model: ${target.uiLabel} (${updatedAria})`);
  }

  /**
   * Uploads the turn's images through the composer's Add menu (its hidden file input), accepts
   * the one-time image consent, and waits until every attachment chip is ready to send.
   */
  private async attachImages(
    page: Page,
    images: ReadonlyArray<CopilotTurnImage>,
    signal?: AbortSignal,
  ): Promise<void> {
    const usable = images.filter((img) => M365_IMAGE_EXTENSIONS[img.mimeType] !== undefined);
    if (usable.length === 0) return;
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "m365-upload-"));
    try {
      const files = usable.map((img, index) => {
        const file = NodePath.join(
          dir,
          `image-${index + 1}.${M365_IMAGE_EXTENSIONS[img.mimeType]}`,
        );
        NodeFS.writeFileSync(file, img.data);
        return file;
      });
      const chipsBefore = await page
        .locator(M365_ATTACHMENT_CHIP_SELECTOR)
        .count()
        .catch(() => 0);

      const input = page.locator(M365_FILE_INPUT_SELECTOR).first();
      if ((await input.count().catch(() => 0)) === 0) {
        await this.dismissBlockingDialogs(page, { confirmLeaveTemporaryChat: false }, signal);
        const add = page.locator(M365_ADD_BUTTON_SELECTOR).first();
        if (!(await add.isVisible().catch(() => false))) {
          throw new CopilotTransientError(
            "M365 Copilot Chat shows no upload button here (temporary chats cannot take images).",
          );
        }
        await add.click({ timeout: 5_000 });
        const inputDeadline = Date.now() + 6_000;
        while ((await input.count().catch(() => 0)) === 0 && Date.now() < inputDeadline) {
          await sleep(200, signal);
        }
        await page.keyboard.press("Escape").catch(() => {});
      }
      if ((await input.count().catch(() => 0)) === 0) {
        throw new CopilotTransientError("M365 Copilot Chat did not open its file upload input.");
      }
      const busyBefore = await page
        .locator(M365_BUSY_SELECTOR)
        .count()
        .catch(() => 0);
      const startedAt = Date.now();
      await input.setInputFiles(files);

      // The chips appear at once, but each keeps a spinner until the file reaches Microsoft's
      // servers (about 20 s for six frames). Send looks enabled meanwhile, yet a click is
      // silently dropped, which left turns waiting for a reply to a message never sent.
      const sendBtn = page.locator(M365_SEND_BUTTON_SELECTOR).first();
      const deadline = Date.now() + 180_000;
      for (;;) {
        await this.dismissBlockingDialogs(page, { confirmLeaveTemporaryChat: false }, signal);
        const chips = await page
          .locator(M365_ATTACHMENT_CHIP_SELECTOR)
          .count()
          .catch(() => 0);
        const busy = await page
          .locator(M365_BUSY_SELECTOR)
          .count()
          .catch(() => 0);
        const sendReady = await sendBtn.isEnabled().catch(() => false);
        if (chips >= chipsBefore + files.length && busy <= busyBefore && sendReady) break;
        if (Date.now() > deadline) {
          throw new CopilotTransientError(
            `M365 Copilot Chat did not finish uploading ${files.length} image(s) (${chips - chipsBefore} attached, ${Math.max(0, busy - busyBefore)} still uploading).`,
          );
        }
        await sleep(500, signal);
      }
      this.log(
        `[m365-copilot] Attached ${files.length} image(s) in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
      );
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }

  private async fillAndSubmitPrompt(
    page: Page,
    prompt: string,
    signal?: AbortSignal,
    images: ReadonlyArray<CopilotTurnImage> = [],
  ): Promise<void> {
    const composer = page.locator(M365_COMPOSER_SELECTOR).first();
    // A message that never left (dropped Send) keeps its attachments; clear them so a retry
    // doesn't stack its images on top of the old ones.
    const leftoverChips = page.locator(M365_ATTACHMENT_CHIP_SELECTOR);
    for (let i = 0; i < 20 && (await leftoverChips.count().catch(() => 0)) > 0; i += 1) {
      await leftoverChips
        .first()
        .click({ timeout: 2_000 })
        .catch(() => {});
      await sleep(150, signal);
    }
    await this.focusComposer(page, signal);
    await page.keyboard.press("Control+A").catch(() => {});
    await page.keyboard.press("Backspace").catch(() => {});

    // Instant ClipboardEvent paste handles large Codex prompts (25KB+) cleanly in Lexical.
    const pastedLen = await page
      .evaluate(
        ({ sel, text }) => {
          const el = document.querySelector(sel) as HTMLElement | null;
          if (!el) return 0;
          el.focus();
          const dt = new DataTransfer();
          dt.setData("text/plain", text);
          el.dispatchEvent(
            new ClipboardEvent("paste", {
              clipboardData: dt,
              bubbles: true,
              cancelable: true,
            }),
          );
          return (el.innerText ?? el.textContent ?? "").trim().length;
        },
        { sel: M365_COMPOSER_SELECTOR, text: prompt },
      )
      .catch(() => 0);

    await sleep(250, signal);
    const verifiedLen = await composer
      .evaluate((el) => ((el as HTMLElement).innerText ?? el.textContent ?? "").trim().length)
      .catch(() => pastedLen);

    if (verifiedLen < Math.min(20, prompt.trim().length)) {
      await this.focusComposer(page, signal);
      await page.keyboard.insertText(prompt);
      await sleep(300, signal);
    }

    await this.attachImages(page, images, signal);
    await this.submitAndConfirm(page, signal);
  }

  /**
   * Presses Send until Copilot actually takes the message: the composer empties (text and
   * attachment chips) or the turn starts streaming. A dropped click is retried; if Copilot
   * still refuses, the turn fails within seconds with what the page shows instead of waiting
   * minutes for a reply to a message that never left.
   */
  private async submitAndConfirm(page: Page, signal?: AbortSignal): Promise<void> {
    const composer = page.locator(M365_COMPOSER_SELECTOR).first();
    const sendBtn = page.locator(M365_SEND_BUTTON_SELECTOR).first();
    const turn = this.activeTurn;
    const startedAt = Date.now();
    const sent = async (): Promise<boolean> => {
      if (turn && (turn.done || turn.lastActivityAt > startedAt)) return true;
      const textLen = await composer
        .evaluate((el) => ((el as HTMLElement).innerText ?? el.textContent ?? "").trim().length)
        .catch(() => -1);
      const chips = await page
        .locator(M365_ATTACHMENT_CHIP_SELECTOR)
        .count()
        .catch(() => 0);
      return textLen === 0 && chips === 0;
    };

    let attempts = 0;
    while (Date.now() - startedAt < M365_SEND_CONFIRM_TIMEOUT_MS) {
      if (signal?.aborted) throw new CopilotTurnCancelledError();
      attempts += 1;
      await this.dismissBlockingDialogs(page, { confirmLeaveTemporaryChat: false }, signal);
      const canClickSend =
        (await sendBtn.isVisible().catch(() => false)) &&
        (await sendBtn.isEnabled().catch(() => false));
      if (canClickSend) {
        await sendBtn.click({ timeout: 4_000 }).catch(async () => {
          await page.keyboard.press("Enter").catch(() => {});
        });
      } else {
        await this.focusComposer(page, signal).catch(() => {});
        await page.keyboard.press("Enter").catch(() => {});
      }
      for (let poll = 0; poll < 8; poll += 1) {
        await sleep(400, signal);
        if (await sent()) {
          if (attempts > 1) {
            this.log(
              `[m365-copilot] Message sent after ${attempts} Send presses (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`,
            );
          }
          return;
        }
      }
    }

    const notice = await page
      .evaluate(() =>
        [...document.querySelectorAll('[role="alert"], [role="status"]')]
          .map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim())
          .filter(Boolean)
          .slice(0, 3)
          .join(" | "),
      )
      .catch(() => "");
    throw new CopilotTransientError(
      `M365 Copilot Chat did not send the message after ${attempts} Send presses${notice ? ` (page shows: ${notice.slice(0, 200)})` : ""}.`,
    );
  }

  async sendTurn(turn: CopilotSendTurnOptions): Promise<CopilotSendTurnResult> {
    const generation = this.resetGeneration;
    try {
      return await this.runTurn(turn);
    } catch (err) {
      if (this.resetGeneration !== generation && !(err instanceof CopilotTurnCancelledError)) {
        // The shared browser was closed/relaunched mid-turn; whatever we threw is a side effect.
        throw new CopilotTransientError(
          `M365 Copilot Chat browser was reset during the turn: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`,
        );
      }
      if (
        err instanceof CopilotTurnCancelledError ||
        err instanceof CopilotAuthRequiredError ||
        err instanceof CopilotModelUnavailableError ||
        err instanceof CopilotRefusedError ||
        err instanceof CopilotTransientError
      ) {
        throw err;
      }
      if (turn.signal?.aborted) throw new CopilotTurnCancelledError();
      if (isPlaywrightUiError(err)) {
        // UI hiccup (overlay, re-render, navigation): force a fresh page state next time
        // and let the bridge's transient-retry path recover instead of failing the turn.
        this.activeModelLabel = undefined;
        const message = err instanceof Error ? err.message.split("\n")[0] : String(err);
        throw new CopilotTransientError(`M365 Copilot Chat UI was blocked: ${message}`);
      }
      throw err;
    }
  }

  private async runTurn(turn: CopilotSendTurnOptions): Promise<CopilotSendTurnResult> {
    if (turn.signal?.aborted) throw new CopilotTurnCancelledError();
    const page = await this.ensurePage(turn.signal);

    await this.startFreshChatIfNeeded(page, Boolean(turn.newConversation), turn.signal);
    await this.ensureModelSelected(page, turn.model, turn.signal);

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const blockMutation = Boolean(
      turn.blockOfficeMutation || turn.readOnlyOfficeDocument || turn.allowEditing === false,
    );
    const wsTurn: ActiveM365Turn = {
      accumulated: "",
      thoughts: "",
      mutationTools: new Set<string>(),
      blockMutation,
      allowM365Sandbox: Boolean(turn.allowM365Sandbox && turn.allowEditing !== false),
      allowLoopPageMutation: Boolean(turn.allowLoopPageMutation && turn.allowEditing !== false),
      allowPowerPointMutation: Boolean(turn.allowPowerPointMutation && turn.allowEditing !== false),
      allowWordMutation: Boolean(turn.allowWordMutation && turn.allowEditing !== false),
      blockedMutationDetected: false,
      stopTriggered: false,
      onBlockedMutation: () => {
        if (wsTurn.stopTriggered) return;
        wsTurn.stopTriggered = true;
        if (typeof page.locator !== "function") return;
        const stopBtn = page.locator(M365_STOP_BUTTON_SELECTOR).first();
        void stopBtn
          .isVisible()
          .then((visible) => (visible ? stopBtn.click({ timeout: 2_000 }) : undefined))
          .catch(() => {});
      },
      done: false,
      onDelta: turn.onDelta,
      onThought: turn.onThought,
      resolveWait: resolveDone,
      lastActivityAt: 0,
    };
    this.activeTurn = wsTurn;

    try {
      await this.fillAndSubmitPrompt(page, turn.prompt, turn.signal, turn.images ?? []);
      this.hasSentTurn = true;

      // Wait while Copilot keeps streaming (progress, reasoning, text); give up only after a
      // long silence or the hard cap. A fixed 4-minute limit cut off slow image turns.
      const sentAt = Date.now();
      wsTurn.lastActivityAt = Math.max(wsTurn.lastActivityAt, sentAt);
      while (
        !wsTurn.done &&
        Date.now() - wsTurn.lastActivityAt < M365_TURN_IDLE_TIMEOUT_MS &&
        Date.now() - sentAt < M365_TURN_MAX_MS
      ) {
        if (turn.signal?.aborted) {
          const stopBtn = page.locator(M365_STOP_BUTTON_SELECTOR).first();
          if (await stopBtn.isVisible().catch(() => false)) {
            await stopBtn.click({ timeout: 2_000 }).catch(() => {});
          }
          throw new CopilotTurnCancelledError();
        }
        await Promise.race([donePromise, sleep(750, turn.signal)]);
      }

      if (wsTurn.error) {
        if (wsTurn.refused) throw new CopilotRefusedError(wsTurn.error);
        throw new CopilotTransientError(wsTurn.error);
      }

      // Never return an incomplete partial stream after timeout without a terminal SignalR frame.
      if (!wsTurn.done) {
        throw new CopilotTransientError(
          `M365 Copilot Chat timed out before receiving a terminal completion frame (last activity ${Math.round((Date.now() - wsTurn.lastActivityAt) / 1000)}s ago).`,
        );
      }

      const finalText = (wsTurn.finalText ?? wsTurn.accumulated).trim();
      if (!finalText) {
        if (wsTurn.blockedMutationDetected && wsTurn.mutationTools.size > 0) {
          const officeMutation: CopilotOfficeMutationInfo = {
            detected: true,
            tools: [...wsTurn.mutationTools],
            reason: `m365:${[...wsTurn.mutationTools].join(",")}`,
          };
          return {
            text: "",
            deckUrl: page.url(),
            modelUsed: turn.model.id,
            officeMutation,
          };
        }
        throw new CopilotTransientError(
          wsTurn.done
            ? "M365 Copilot Chat finished the turn without any text."
            : `M365 Copilot Chat went silent for ${Math.round(M365_TURN_IDLE_TIMEOUT_MS / 1000)}s after the message was sent.`,
        );
      }

      if (
        detectM365SandboxTextArtifact(
          finalText,
          wsTurn.mutationTools.has("m365_cloud_code_sandbox"),
        )
      ) {
        wsTurn.mutationTools.add("m365_sandbox_mnt_data");
      }
      const officeMutation: CopilotOfficeMutationInfo | undefined =
        wsTurn.mutationTools.size > 0
          ? {
              detected: true,
              tools: [...wsTurn.mutationTools],
              reason: `m365:${[...wsTurn.mutationTools].join(",")}`,
            }
          : undefined;

      this.log(
        `[m365-copilot] Turn complete: model=${turn.model.id} (${turn.model.uiLabel}) chars=${finalText.length}${officeMutation ? ` officeMutation=${officeMutation.reason}` : ""}`,
      );
      return {
        text: finalText,
        ...(wsTurn.thoughts ? { thought: wsTurn.thoughts } : {}),
        deckUrl: page.url(),
        modelUsed: turn.model.id,
        ...(officeMutation ? { officeMutation } : {}),
      };
    } finally {
      if (this.activeTurn === wsTurn) {
        this.activeTurn = undefined;
      }
    }
  }
}
