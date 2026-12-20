// oxlint-disable effecttsgo/global-fetch, effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/extends-native-error -- Standalone ACP worker process outside the Effect runtime.

export class NvidiaAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NvidiaAuthError";
  }
}

export class NvidiaCancelledError extends Error {
  constructor(message = "Turn cancelled.") {
    super(message);
    this.name = "NvidiaCancelledError";
  }
}

export class NvidiaStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NvidiaStreamError";
  }
}

export class NvidiaToolsUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NvidiaToolsUnsupportedError";
  }
}

export type OpenAiContentPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image_url"; readonly image_url: { readonly url: string } };

export interface OpenAiToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

export type OpenAiChatMessage =
  | { readonly role: "system"; readonly content: string }
  | { readonly role: "user"; readonly content: string | ReadonlyArray<OpenAiContentPart> }
  | {
      readonly role: "assistant";
      readonly content: string | null;
      readonly reasoning_content?: string;
      readonly tool_calls?: ReadonlyArray<OpenAiToolCall>;
    }
  | {
      readonly role: "tool";
      readonly tool_call_id: string;
      readonly content: string;
    };

export interface OpenAiToolDefinition {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  };
}

export interface StreamChatCompletionInput {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly messages: ReadonlyArray<OpenAiChatMessage>;
  readonly tools?: ReadonlyArray<OpenAiToolDefinition>;
  readonly reasoningEffort?: "low" | "medium" | "high" | undefined;
  readonly maxTokens?: number;
  readonly retryBaseDelayMs?: number;
  readonly signal?: AbortSignal;
  readonly onDelta?: (textDelta: string) => void;
  readonly onThought?: (thoughtDelta: string) => void;
}

export interface StreamChatCompletionResult {
  readonly content: string;
  readonly reasoningContent: string;
  readonly toolCalls: ReadonlyArray<OpenAiToolCall>;
  readonly finishReason: string | null;
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.message.toLowerCase().includes("aborted"))
  );
}

function parseErrorMessage(bodyText: string, status: number): string {
  try {
    const parsed = JSON.parse(bodyText) as {
      readonly error?: { readonly message?: unknown } | string;
      readonly message?: unknown;
      readonly detail?: unknown;
    };
    if (
      typeof parsed.error === "object" &&
      parsed.error !== null &&
      typeof parsed.error.message === "string"
    ) {
      return parsed.error.message;
    }
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error;
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return parsed.message;
    }
    if (typeof parsed.detail === "string" && parsed.detail.trim()) {
      return parsed.detail;
    }
  } catch {
    // Non-JSON error body.
  }
  const trimmed = bodyText.trim();
  return trimmed ? `HTTP ${status}: ${trimmed.slice(0, 400)}` : `HTTP ${status}`;
}

const MAX_RETRY_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 1_200;
const REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TOKENS = 16_384;
const FALLBACK_MAX_TOKENS = 4_096;
const MAX_RETRY_AFTER_MS = 60_000;

function parseRetryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }
  const at = Date.parse(value);
  if (!Number.isNaN(at)) {
    return Math.min(Math.max(at - Date.now(), 0), MAX_RETRY_AFTER_MS);
  }
  return undefined;
}
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

function isRetryableNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = `${err.name} ${err.message}`.toLowerCase();
  if (
    msg.includes("fetch failed") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("econnrefused") ||
    msg.includes("socket hang up") ||
    msg.includes("networkerror") ||
    msg.includes("timeout")
  ) {
    return true;
  }
  const cause = (err as { readonly cause?: unknown }).cause;
  return cause instanceof Error && isRetryableNetworkError(cause);
}

function formatFetchErrorDetail(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { readonly cause?: unknown }).cause;
  if (cause instanceof Error && cause.message && cause.message !== error.message) {
    return `${error.message} (${cause.message})`;
  }
  return error.message;
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new NvidiaCancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new NvidiaCancelledError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function streamNvidiaChatCompletion(
  input: StreamChatCompletionInput,
): Promise<StreamChatCompletionResult> {
  const baseDelayMs = input.retryBaseDelayMs ?? RETRY_BASE_DELAY_MS;
  const attempt = async (
    includeReasoningEffort: boolean,
    retryIndex: number,
    maxTokens: number,
  ): Promise<StreamChatCompletionResult> => {
    if (input.signal?.aborted) {
      throw new NvidiaCancelledError();
    }

    const body: Record<string, unknown> = {
      model: input.model,
      messages: input.messages,
      stream: true,
      max_tokens: maxTokens,
      ...(input.tools && input.tools.length > 0 ? { tools: input.tools, tool_choice: "auto" } : {}),
      ...(includeReasoningEffort && input.reasoningEffort
        ? { reasoning_effort: input.reasoningEffort }
        : {}),
    };

    const timeoutController = new AbortController();
    const timeoutTimer = setTimeout(() => {
      timeoutController.abort(new Error(`Request timed out after ${REQUEST_TIMEOUT_MS / 1000}s.`));
    }, REQUEST_TIMEOUT_MS);
    const onOuterAbort = () => {
      timeoutController.abort(input.signal?.reason);
    };
    input.signal?.addEventListener("abort", onOuterAbort, { once: true });

    let response: Response;
    try {
      response = await fetch(`${input.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Authorization: `Bearer ${input.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: timeoutController.signal,
      });
    } catch (error) {
      if (input.signal?.aborted) {
        throw new NvidiaCancelledError();
      }
      if (
        retryIndex + 1 < MAX_RETRY_ATTEMPTS &&
        (timeoutController.signal.aborted || isRetryableNetworkError(error))
      ) {
        await sleepWithAbort(baseDelayMs * 2 ** retryIndex, input.signal);
        return attempt(includeReasoningEffort, retryIndex + 1, maxTokens);
      }
      if (isAbortError(error) && !timeoutController.signal.aborted) {
        throw new NvidiaCancelledError();
      }
      throw new Error(
        `Failed to reach Nvidia Build API (${input.baseUrl}): ${formatFetchErrorDetail(error)}`,
        { cause: error },
      );
    } finally {
      // The timeout covers connecting and the response headers. The caller's abort stays linked
      // so cancelling still stops the streamed body.
      clearTimeout(timeoutTimer);
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      const detail = parseErrorMessage(errorText, response.status);

      if (response.status === 401 || response.status === 403) {
        throw new NvidiaAuthError(
          `Nvidia Build authentication failed (${detail}). Check your NVIDIA_API_KEY in Provider Settings.`,
        );
      }

      if (RETRYABLE_HTTP_STATUSES.has(response.status) && retryIndex + 1 < MAX_RETRY_ATTEMPTS) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        await sleepWithAbort(retryAfterMs ?? baseDelayMs * 2 ** retryIndex, input.signal);
        return attempt(includeReasoningEffort, retryIndex + 1, maxTokens);
      }

      if (
        includeReasoningEffort &&
        input.reasoningEffort &&
        (response.status === 400 || response.status === 422) &&
        /reasoning_effort|extra_forbidden|unrecognized|unknown field|unsupported/i.test(detail)
      ) {
        return attempt(false, retryIndex, maxTokens);
      }

      if (
        (response.status === 400 || response.status === 422) &&
        maxTokens > FALLBACK_MAX_TOKENS &&
        /max_tokens|max_completion_tokens|context length|maximum context/i.test(detail)
      ) {
        return attempt(includeReasoningEffort, retryIndex, FALLBACK_MAX_TOKENS);
      }

      if (/\bDEGRADED\b/.test(detail)) {
        throw new Error(
          `Model '${input.model}' is currently degraded on NVIDIA servers and cannot be invoked right now. Pick another model or retry later. (${detail})`,
        );
      }

      if (response.status === 404 && /not found for account/i.test(detail)) {
        throw new Error(
          `Model '${input.model}' is not available for your account on Nvidia Build. Pick another model. (${detail})`,
        );
      }

      if (
        input.tools &&
        input.tools.length > 0 &&
        (response.status === 400 || response.status === 422) &&
        /tool|function|tool_choice/i.test(detail)
      ) {
        throw new NvidiaToolsUnsupportedError(detail);
      }

      throw new Error(`Nvidia Build API error (${response.status}): ${detail}`);
    }

    if (!response.body) {
      throw new Error("Nvidia Build API returned an empty response body.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = "";
    let fullContent = "";
    let fullReasoning = "";
    let finishReason: string | null = null;
    const toolCallAccum = new Map<number, { id: string; name: string; arguments: string }>();

    // Track inline <think>...</think> state when models emit thinking tags inside delta.content.
    let inThinkTag = false;
    let tagCarry = "";

    const emitVisibleAndInlineThink = (chunk: string): void => {
      let buf = `${tagCarry}${chunk}`;
      tagCarry = "";
      while (buf.length > 0) {
        if (!inThinkTag) {
          const openIdx = buf.indexOf("<think>");
          if (openIdx === -1) {
            // Hold back potential partial "<think>" suffix at chunk boundary.
            const partialStart = buf.lastIndexOf("<");
            if (partialStart !== -1 && "<think>".startsWith(buf.slice(partialStart))) {
              const safe = buf.slice(0, partialStart);
              tagCarry = buf.slice(partialStart);
              if (safe) {
                fullContent += safe;
                input.onDelta?.(safe);
              }
              return;
            }
            fullContent += buf;
            input.onDelta?.(buf);
            return;
          }
          const before = buf.slice(0, openIdx);
          if (before) {
            fullContent += before;
            input.onDelta?.(before);
          }
          inThinkTag = true;
          buf = buf.slice(openIdx + "<think>".length);
        } else {
          const closeIdx = buf.indexOf("</think>");
          if (closeIdx === -1) {
            const partialStart = buf.lastIndexOf("<");
            if (partialStart !== -1 && "</think>".startsWith(buf.slice(partialStart))) {
              const safe = buf.slice(0, partialStart);
              tagCarry = buf.slice(partialStart);
              if (safe) {
                fullReasoning += safe;
                input.onThought?.(safe);
              }
              return;
            }
            fullReasoning += buf;
            input.onThought?.(buf);
            return;
          }
          const thoughtPart = buf.slice(0, closeIdx);
          if (thoughtPart) {
            fullReasoning += thoughtPart;
            input.onThought?.(thoughtPart);
          }
          inThinkTag = false;
          buf = buf.slice(closeIdx + "</think>".length);
        }
      }
    };

    const processSseEvent = (rawEvent: string): boolean => {
      const dataLines = rawEvent
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart());
      if (dataLines.length === 0) return false;
      const payloadText = dataLines.join("\n").trim();
      if (!payloadText) return false;
      if (payloadText === "[DONE]") return true;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(payloadText) as Record<string, unknown>;
      } catch {
        return false;
      }

      if (parsed.error && typeof parsed.error === "object") {
        const msg =
          typeof (parsed.error as { message?: unknown }).message === "string"
            ? (parsed.error as { message: string }).message
            : JSON.stringify(parsed.error);
        throw new NvidiaStreamError(`Nvidia Build stream error: ${msg}`);
      }

      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const first = choices[0] as
        | {
            readonly delta?: Record<string, unknown>;
            readonly message?: Record<string, unknown>;
            readonly finish_reason?: unknown;
          }
        | undefined;
      if (!first) return false;

      if (typeof first.finish_reason === "string") {
        finishReason = first.finish_reason;
      }

      const delta = first.delta ?? first.message;
      if (!delta || typeof delta !== "object") return false;

      const reasoningDelta =
        typeof delta.reasoning_content === "string"
          ? delta.reasoning_content
          : typeof delta.reasoning === "string"
            ? delta.reasoning
            : "";
      if (reasoningDelta) {
        fullReasoning += reasoningDelta;
        input.onThought?.(reasoningDelta);
      }

      if (typeof delta.content === "string" && delta.content.length > 0) {
        emitVisibleAndInlineThink(delta.content);
      }

      if (Array.isArray(delta.tool_calls)) {
        for (let i = 0; i < delta.tool_calls.length; i += 1) {
          const rawTc = delta.tool_calls[i] as {
            readonly index?: unknown;
            readonly id?: unknown;
            readonly function?: { readonly name?: unknown; readonly arguments?: unknown };
          };
          const idx = typeof rawTc.index === "number" ? rawTc.index : i;
          const existing = toolCallAccum.get(idx) ?? {
            id: `call_${Date.now()}_${idx}`,
            name: "",
            arguments: "",
          };
          if (typeof rawTc.id === "string" && rawTc.id.trim()) {
            existing.id = rawTc.id.trim();
          }
          if (typeof rawTc.function?.name === "string") {
            existing.name += rawTc.function.name;
          }
          if (typeof rawTc.function?.arguments === "string") {
            existing.arguments += rawTc.function.arguments;
          }
          toolCallAccum.set(idx, existing);
        }
      }
      return false;
    };

    const isJsonResponse = (response.headers.get("content-type") ?? "")
      .toLowerCase()
      .includes("application/json");

    try {
      if (isJsonResponse) {
        let rawBody = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          rawBody += decoder.decode(value, { stream: true });
        }
        rawBody += decoder.decode();
        let compact: string;
        try {
          compact = JSON.stringify(JSON.parse(rawBody));
        } catch {
          throw new Error(`Nvidia Build API returned invalid JSON: ${rawBody.slice(0, 400)}`);
        }
        processSseEvent(`data: ${compact}`);
      }
      while (!isJsonResponse) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let boundaryIdx: number;
        while ((boundaryIdx = sseBuffer.indexOf("\n\n")) !== -1) {
          const eventBlock = sseBuffer.slice(0, boundaryIdx);
          sseBuffer = sseBuffer.slice(boundaryIdx + 2);
          if (processSseEvent(eventBlock)) {
            await reader.cancel().catch(() => {});
            sseBuffer = "";
            break;
          }
        }
      }
      const tail = decoder.decode();
      if (tail) sseBuffer += tail.replace(/\r\n/g, "\n");
      if (sseBuffer.trim()) {
        for (const block of sseBuffer.split("\n\n")) {
          if (block.trim()) processSseEvent(block);
        }
      }
    } catch (error) {
      if (input.signal?.aborted || isAbortError(error)) {
        throw new NvidiaCancelledError();
      }
      if (
        error instanceof NvidiaStreamError &&
        includeReasoningEffort &&
        input.reasoningEffort &&
        fullContent === "" &&
        fullReasoning === "" &&
        toolCallAccum.size === 0
      ) {
        return attempt(false, retryIndex, maxTokens);
      }
      throw error;
    }

    if (tagCarry) {
      if (inThinkTag) {
        fullReasoning += tagCarry;
        input.onThought?.(tagCarry);
      } else {
        fullContent += tagCarry;
        input.onDelta?.(tagCarry);
      }
    }

    const toolCalls: OpenAiToolCall[] = [...toolCallAccum.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, tc]) => tc.name.trim().length > 0)
      .map(([, tc]) => ({
        id: tc.id,
        type: "function",
        function: {
          name: tc.name.trim(),
          arguments: tc.arguments || "{}",
        },
      }));

    return {
      content: fullContent,
      reasoningContent: fullReasoning,
      toolCalls,
      finishReason,
    };
  };

  return attempt(true, 0, input.maxTokens ?? DEFAULT_MAX_TOKENS);
}
