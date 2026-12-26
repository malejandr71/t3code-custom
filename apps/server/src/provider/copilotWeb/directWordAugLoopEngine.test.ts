// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, t3code/no-wall-clock-in-tests -- Unit tests for directWordAugLoopEngine.ts using a mock WebSocket transport.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import type { DirectAugLoopSocketLike } from "./directAugLoopEngine.ts";
import {
  DirectWordAugLoopEngine,
  mapWordSelectedModel,
  pickPreservedWordFinalText,
} from "./directWordAugLoopEngine.ts";
import { WORD_COPILOT_MODELS, resolveWordCopilotModel } from "./wordModelCatalog.ts";

class MockWordSocket implements DirectAugLoopSocketLike {
  readyState = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  private readonly listeners = new Map<
    string,
    Array<(ev: { data?: unknown; code?: number }) => void>
  >();

  private readonly onFrame: (frame: Record<string, unknown>, socket: MockWordSocket) => void;

  constructor(onFrame: (frame: Record<string, unknown>, socket: MockWordSocket) => void) {
    this.onFrame = onFrame;
    setTimeout(() => {
      this.readyState = 1;
      this.emit("open", {});
    }, 5);
  }

  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (ev: { data?: unknown; error?: unknown; message?: string; code?: number }) => void,
    options?: { once?: boolean },
  ): void {
    const wrapped = (ev: { data?: unknown; code?: number }) => {
      if (options?.once) {
        const list = this.listeners.get(type);
        if (list)
          this.listeners.set(
            type,
            list.filter((fn) => fn !== wrapped),
          );
      }
      listener(ev);
    };
    const list = this.listeners.get(type) ?? [];
    list.push(wrapped);
    this.listeners.set(type, list);
  }

  send(data: string): void {
    if (data === "~") return;
    const parsed = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(parsed);
    this.onFrame(parsed, this);
  }

  serverSend(frame: Record<string, unknown>): void {
    this.emit("message", { data: JSON.stringify(frame) });
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code: 1000 });
  }

  private emit(type: string, ev: { data?: unknown; code?: number }): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(ev);
    }
  }
}

function makeTempProfile(refreshToken = "mock-rt"): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-word-direct-"));
  NodeFS.writeFileSync(
    NodePath.join(dir, "direct-session.json"),
    JSON.stringify({
      version: 1,
      refreshToken,
      lanes: {},
      updatedAt: new Date().toISOString(),
    }),
  );
  return dir;
}

function makeStandardMockSocket(
  onSignal: (
    body: {
      requestId: string;
      conversationId: string;
      clientConversationId: string;
      content: {
        query: string;
        messageAnnotations: Array<{
          messageAnnotationType: string;
          url?: string;
          messageAnnotationMetadata?: Record<string, unknown>;
        }>;
      };
    },
    socket: MockWordSocket,
  ) => void,
): { createWebSocket: () => MockWordSocket; sockets: MockWordSocket[] } {
  const sockets: MockWordSocket[] = [];
  return {
    sockets,
    createWebSocket: () => {
      const sock = new MockWordSocket((frame, s) => {
        const h = (frame.H_ as { T_?: string } | undefined)?.T_;
        if (h === "AugLoop_Session_Protocol_SessionInitMessage") {
          setTimeout(
            () =>
              s.serverSend({
                H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                sessionKey: "word-sess",
                sliceUrl: "wss://mock-word.augloop/v2/",
                origin: "mock-origin",
              }),
            2,
          );
          return;
        }
        if (h === "AugLoop_Session_Protocol_TokenProvisionMessage") {
          setTimeout(
            () => s.serverSend({ H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" } }),
            2,
          );
          return;
        }
        if (h === "AugLoop_Session_Protocol_SyncMessage") {
          const ops = frame.ops as Array<{ items?: Array<{ body?: Record<string, unknown> }> }>;
          const body = ops?.[0]?.items?.[0]?.body as Parameters<typeof onSignal>[0] | undefined;
          if (body?.requestId) onSignal(body, s);
        }
      });
      sockets.push(sock);
      return sock;
    },
  };
}

describe("wordModelCatalog", () => {
  it("maps all 5 Word models to verified AugLoop selectedModel IDs", () => {
    expect(WORD_COPILOT_MODELS.map((m) => [m.id, mapWordSelectedModel(m)])).toEqual([
      ["claude-opus-5.5", "Opus55"],
      ["claude-sonnet-5.5", "anthropic-claude-sonnet-5-5"],
      ["word-gpt-6.2-sol", "Gpt5Slot12"],
      ["word-gpt-6.1-sol", "GPT6-sol"],
      ["word-auto", "Auto"],
    ]);
    expect(resolveWordCopilotModel("sonnet").id).toBe("claude-sonnet-5.5");
    expect(resolveWordCopilotModel("gpt-6.1").id).toBe("word-gpt-6.1-sol");
    expect(resolveWordCopilotModel("word/auto").id).toBe("word-auto");
    expect(WORD_COPILOT_MODELS.every((m) => m.supportsVision)).toBe(true);
  });
});

describe("DirectWordAugLoopEngine", () => {
  it("streams deltas, preserves multi-turn conversationId, and auto-responds to host function calls", async () => {
    const profileDir = makeTempProfile();
    const seenSignals: Array<{
      conversationId: string;
      selectedModel: unknown;
      effort: unknown;
      interactionMode: unknown;
    }> = [];
    const mock = makeStandardMockSocket((body, s) => {
      const appCtx = body.content.messageAnnotations.find(
        (a) => a.messageAnnotationType === "AppContext",
      )?.messageAnnotationMetadata;
      seenSignals.push({
        conversationId: body.conversationId,
        selectedModel: appCtx?.selectedModel,
        effort: appCtx?.reasoningEffort,
        interactionMode: appCtx?.interactionMode,
      });

      // Simulate Word asking for active document HTML first.
      s.serverSend({
        annotationType: "AugLoop_OfficeAgent_OfficeAgentInvokeFunctionAnnotation",
        ops: [
          {
            items: [{ body: { workflowExecutionCorrelation: { id: "corr-1" } } }],
          },
        ],
      });

      const isSecond = body.conversationId === "srv-conv-1";
      setTimeout(() => {
        s.serverSend({
          annotationType: "AugLoop_OfficeAgent_OfficeAgentAnnotation",
          ops: [
            {
              items: [
                {
                  body: {
                    requestId: body.requestId,
                    conversationId: "srv-conv-1",
                    content: {
                      messageType: "Chat",
                      status: "working",
                      text: isSecond ? "Recall" : "Hel",
                    },
                  },
                },
              ],
            },
          ],
        });
        s.serverSend({
          annotationType: "AugLoop_OfficeAgent_OfficeAgentAnnotation",
          ops: [
            {
              items: [
                {
                  body: {
                    requestId: body.requestId,
                    conversationId: "srv-conv-1",
                    agentTelemetry: { agentModelTypeUsed: "Opus55" },
                    content: {
                      messageType: "Chat",
                      status: "completed",
                      text: isSecond ? "Recalled WORD-42" : "Hello World",
                    },
                  },
                },
              ],
            },
          ],
        });
      }, 5);
    });

    const engine = new DirectWordAugLoopEngine({
      profileDir,
      turnTimeoutMs: 5_000,
      createWebSocket: mock.createWebSocket,
      refreshTokenFn: async () => ({
        accessToken: "aug-tok",
        accessTokenExpiresAt: Date.now() + 3_600_000,
      }),
      log: () => {},
    });

    try {
      const deltas: string[] = [];
      const opus = resolveWordCopilotModel("claude-opus-5.5");
      const r1 = await engine.sendTurn({
        prompt: "Say hello",
        model: opus,
        effort: "xhigh",
        newConversation: true,
        onDelta: (d) => deltas.push(d),
      });
      expect(r1.text).toBe("Hello World");
      expect(r1.modelUsed).toBe("Opus55");
      expect(deltas.join("")).toBe("Hello World");

      const r2 = await engine.sendTurn({
        prompt: "What was the code?",
        model: opus,
        effort: "high",
        newConversation: false,
      });
      expect(r2.text).toBe("Recalled WORD-42");

      expect(seenSignals).toEqual([
        { conversationId: "", selectedModel: "Opus55", effort: "xhigh", interactionMode: "omni" },
        {
          conversationId: "srv-conv-1",
          selectedModel: "Opus55",
          effort: "high",
          interactionMode: "omni",
        },
      ]);

      // Confirm host invoke response was sent.
      const invokeReply = mock.sockets[0]!.sent.find(
        (m) =>
          (m.H_ as { T_?: string } | undefined)?.T_ ===
          "AugLoop_Session_Protocol_ExecutionCorrelatedClientResponse",
      );
      expect(invokeReply).toBeDefined();
    } finally {
      await engine.close();
      NodeFS.rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it("uploads images via AugLoop /files and attaches Image annotation with fileKey and empty url", async () => {
    const profileDir = makeTempProfile();
    let initBlobFlag: unknown;
    let uploadCall:
      | {
          sliceUrl: string;
          sessionKey: string;
          origin: string;
          augToken: string;
          fileKey: string;
          fileName: string;
          httpOrigin?: string;
        }
      | undefined;
    let attachedImage:
      | {
          id?: unknown;
          messageAnnotationType?: unknown;
          text?: unknown;
          messageAnnotationSource?: unknown;
          url?: unknown;
        }
      | undefined;
    let seenChatMode: unknown;

    const mock = makeStandardMockSocket((body, s) => {
      const appCtx = body.content.messageAnnotations.find(
        (a) => a.messageAnnotationType === "AppContext",
      )?.messageAnnotationMetadata;
      seenChatMode = appCtx?.isAgentInChatMode;
      attachedImage = body.content.messageAnnotations.find(
        (a) => a.messageAnnotationType === "Image",
      ) as typeof attachedImage;
      setTimeout(
        () =>
          s.serverSend({
            annotationType: "AugLoop_OfficeAgent_OfficeAgentAnnotation",
            ops: [
              {
                items: [
                  {
                    body: {
                      requestId: body.requestId,
                      conversationId: "vis-conv",
                      content: { messageType: "Chat", status: "completed", text: "Yellow/Purple" },
                    },
                  },
                ],
              },
            ],
          }),
        5,
      );
    });

    const engine = new DirectWordAugLoopEngine({
      profileDir,
      turnTimeoutMs: 5_000,
      createWebSocket: mock.createWebSocket,
      refreshTokenFn: async () => ({
        accessToken: "aug-tok",
        accessTokenExpiresAt: Date.now() + 3_600_000,
      }),
      uploadImageFn: async (params) => {
        uploadCall = {
          sliceUrl: params.sliceUrl,
          sessionKey: params.sessionKey,
          origin: params.origin,
          augToken: params.augToken,
          fileKey: params.fileKey,
          fileName: params.fileName,
          ...(params.httpOrigin ? { httpOrigin: params.httpOrigin } : {}),
        };
        return {
          fileId: "container-blob-id",
          fileKey: params.fileKey,
          fileName: params.fileName,
        };
      },
      log: () => {},
    });

    try {
      const r = await engine.sendTurn({
        prompt: "What colors?",
        model: resolveWordCopilotModel("claude-sonnet-5.5"),
        images: [{ mimeType: "image/png", data: Buffer.from([1, 2, 3]) }],
        allowEditing: false,
        newConversation: true,
      });
      const initMsg = mock.sockets[0]!.sent.find(
        (m) =>
          (m.H_ as { T_?: string } | undefined)?.T_ ===
          "AugLoop_Session_Protocol_SessionInitMessage",
      );
      initBlobFlag = initMsg?.createBlobStorageContainer;

      expect(r.text).toBe("Yellow/Purple");
      expect(initBlobFlag).toBe(true);
      expect(seenChatMode).toBe(true);
      expect(uploadCall?.sliceUrl).toBe("wss://mock-word.augloop/v2/");
      expect(uploadCall?.sessionKey).toBe("word-sess");
      expect(uploadCall?.origin).toBe("mock-origin");
      expect(uploadCall?.augToken).toBe("aug-tok");
      expect(uploadCall?.httpOrigin).toBe("https://word-edit.officeapps.live.com");
      expect(uploadCall?.fileName).toBe("attached-image-1.png");
      expect(attachedImage).toEqual({
        id: uploadCall?.fileKey,
        messageAnnotationType: "Image",
        text: "attached-image-1.png",
        messageAnnotationSource: "UserAnnotated",
        url: "",
      });
    } finally {
      await engine.close();
      NodeFS.rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it("does not silently replay a bare delta turn into an empty Word conversation after WS code=1006", async () => {
    const profileDir = makeTempProfile();
    let signalCount = 0;
    const mock = makeStandardMockSocket((body, s) => {
      signalCount += 1;
      if (signalCount === 2) {
        setTimeout(() => s.close(), 5);
        return;
      }
      setTimeout(
        () =>
          s.serverSend({
            annotationType: "AugLoop_OfficeAgent_OfficeAgentAnnotation",
            ops: [
              {
                items: [
                  {
                    body: {
                      requestId: body.requestId,
                      conversationId: "srv-conv-drop",
                      content: { messageType: "Chat", status: "completed", text: "ok" },
                    },
                  },
                ],
              },
            ],
          }),
        5,
      );
    });

    const engine = new DirectWordAugLoopEngine({
      profileDir,
      turnTimeoutMs: 5_000,
      createWebSocket: mock.createWebSocket,
      refreshTokenFn: async () => ({
        accessToken: "aug-tok",
        accessTokenExpiresAt: Date.now() + 3_600_000,
      }),
      log: () => {},
    });

    try {
      const opus = resolveWordCopilotModel("claude-opus-5.5");
      await engine.sendTurn({ prompt: "full protocol prompt", model: opus, newConversation: true });
      const epochBefore = engine.laneEpoch(0);
      await expect(
        engine.sendTurn({ prompt: "كمل", model: opus, newConversation: false }),
      ).rejects.toThrow(/Direct Word AugLoop WebSocket closed/);
      expect(signalCount).toBe(2);
      expect(engine.laneEpoch(0)).toBeGreaterThan(epochBefore);
    } finally {
      await engine.close();
      NodeFS.rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it("does not close the shared WebSocket or abort a healthy sibling lane when another lane times out", async () => {
    const profileDir = makeTempProfile();
    let resolveStallSent!: () => void;
    const stallSent = new Promise<void>((r) => {
      resolveStallSent = r;
    });
    let fastRequestId: string | undefined;
    let fastSocket: MockWordSocket | undefined;
    let stallAttempts = 0;

    const mock = makeStandardMockSocket((body, s) => {
      if (body.content.query === "STALL_LANE") {
        stallAttempts += 1;
        if (stallAttempts === 1) {
          resolveStallSent();
        } else if (fastRequestId && fastSocket) {
          // Once Lane 0 retries after its stall timeout, complete Lane 1 on the SAME open socket.
          fastSocket.serverSend({
            annotationType: "AugLoop_OfficeAgent_OfficeAgentAnnotation",
            ops: [
              {
                items: [
                  {
                    body: {
                      requestId: fastRequestId,
                      conversationId: "srv-conv-fast",
                      content: { messageType: "Chat", status: "completed", text: "FAST_OK" },
                    },
                  },
                ],
              },
            ],
          });
        }
        return;
      }
      if (body.content.query === "FAST_LANE") {
        fastRequestId = body.requestId;
        fastSocket = s;
        s.serverSend({
          annotationType: "AugLoop_OfficeAgent_OfficeAgentAnnotation",
          ops: [
            {
              items: [
                {
                  body: {
                    requestId: body.requestId,
                    conversationId: "srv-conv-fast",
                    content: { messageType: "Progress", text: "working..." },
                  },
                },
              ],
            },
          ],
        });
      }
    });

    const engine = new DirectWordAugLoopEngine({
      profileDir,
      maxLanes: 2,
      turnTimeoutMs: 80,
      createWebSocket: mock.createWebSocket,
      refreshTokenFn: async () => ({
        accessToken: "aug-tok",
        accessTokenExpiresAt: Date.now() + 3_600_000,
      }),
      log: () => {},
    });

    try {
      const opus = resolveWordCopilotModel("claude-opus-5.5");
      const pStall = engine
        .sendTurn({ lane: 0, prompt: "STALL_LANE", model: opus, newConversation: true })
        .catch((err: unknown) => err);
      await stallSent;
      const pFast = engine
        .sendTurn({ lane: 1, prompt: "FAST_LANE", model: opus, newConversation: true })
        .then((r) => r.text);
      const [stallResult, fastText] = await Promise.all([pStall, pFast]);
      expect(stallResult).toBeInstanceOf(Error);
      expect(fastText).toBe("FAST_OK");
      expect(mock.sockets.length).toBe(1);
    } finally {
      await engine.close();
      NodeFS.rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it("preserves byte-exact indentation and dotfile spacing from incremental working chunks over Word's post-processed completed frame", async () => {
    const exactCode =
      '```action\n{"name":"Edit","arguments":{"old_string":"    const x = 1;\\n    return x;","cmd":"for f in .mcp.json .vscode; do git log a..b; done"}}\n```';
    const corruptedCompleted =
      '```action\n{"name":"Edit","arguments":{"old_string":" const x = 1;\\n return x;","cmd":"for f in.mcp.json.vscode; do git log a..b; done"}}\n```\n\n';
    expect(pickPreservedWordFinalText(`${exactCode}\n\n`, corruptedCompleted)).toEqual({
      text: exactCode,
      tailDelta: "",
    });

    const profileDir = makeTempProfile();
    const mock = makeStandardMockSocket((body, s) => {
      setTimeout(() => {
        // Real Microsoft Word sends incremental raw chunks (`status: "working"`), then a
        // typography-mangled `status: "completed"` summary frame.
        s.serverSend({
          annotationType: "AugLoop_OfficeAgent_OfficeAgentAnnotation",
          ops: [
            {
              items: [
                {
                  body: {
                    requestId: body.requestId,
                    conversationId: "srv-conv-exact",
                    content: {
                      messageType: "Chat",
                      messageId: "final-1",
                      status: "working",
                      text: exactCode,
                    },
                  },
                },
              ],
            },
          ],
        });
        s.serverSend({
          annotationType: "AugLoop_OfficeAgent_OfficeAgentAnnotation",
          ops: [
            {
              items: [
                {
                  body: {
                    requestId: body.requestId,
                    conversationId: "srv-conv-exact",
                    content: {
                      messageType: "Chat",
                      messageId: "final-1",
                      status: "working",
                      text: "\n\n",
                    },
                  },
                },
              ],
            },
          ],
        });
        s.serverSend({
          annotationType: "AugLoop_OfficeAgent_OfficeAgentAnnotation",
          ops: [
            {
              items: [
                {
                  body: {
                    requestId: body.requestId,
                    conversationId: "srv-conv-exact",
                    agentTelemetry: { agentModelTypeUsed: "Opus55" },
                    content: {
                      messageType: "Chat",
                      messageId: "final-1",
                      status: "completed",
                      text: corruptedCompleted,
                    },
                  },
                },
              ],
            },
          ],
        });
      }, 5);
    });

    const engine = new DirectWordAugLoopEngine({
      profileDir,
      turnTimeoutMs: 5_000,
      createWebSocket: mock.createWebSocket,
      refreshTokenFn: async () => ({
        accessToken: "aug-tok",
        accessTokenExpiresAt: Date.now() + 3_600_000,
      }),
      log: () => {},
    });

    try {
      const deltas: string[] = [];
      const res = await engine.sendTurn({
        prompt: "Edit file",
        model: resolveWordCopilotModel("claude-opus-5.5"),
        newConversation: true,
        onDelta: (d) => deltas.push(d),
      });
      expect(res.text).toBe(exactCode);
      expect(deltas.join("").trim()).toBe(exactCode);
    } finally {
      await engine.close();
      NodeFS.rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it("ignores duplicate Progress heartbeats and enforces firstResponseTimeoutMs when Progress never yields Chat output", async () => {
    const profileDir = makeTempProfile();
    const logs: string[] = [];
    const timers: Array<ReturnType<typeof setInterval>> = [];
    let mode: "dup_progress" | "changing_progress" = "dup_progress";

    const mock = makeStandardMockSocket((body, s) => {
      let tick = 0;
      const iv = setInterval(() => {
        tick += 1;
        s.serverSend({
          annotationType: "AugLoop_OfficeAgent_OfficeAgentAnnotation",
          ops: [
            {
              items: [
                {
                  body: {
                    requestId: body.requestId,
                    conversationId: "srv-conv-progress",
                    content: {
                      messageType: "Progress",
                      text: mode === "dup_progress" ? "Working on it..." : `Step ${tick}...`,
                    },
                  },
                },
              ],
            },
          ],
        });
      }, 20);
      timers.push(iv);
    });

    const engine = new DirectWordAugLoopEngine({
      profileDir,
      turnTimeoutMs: 65,
      firstResponseTimeoutMs: 130,
      createWebSocket: mock.createWebSocket,
      refreshTokenFn: async () => ({
        accessToken: "aug-tok",
        accessTokenExpiresAt: Date.now() + 3_600_000,
      }),
      log: (l) => logs.push(l),
    });

    try {
      const opus = resolveWordCopilotModel("claude-opus-5.5");
      mode = "dup_progress";
      await expect(
        engine.sendTurn({ prompt: "dup progress", model: opus, newConversation: true }),
      ).rejects.toThrow(/Direct Word AugLoop turn timed out/);
      expect(logs.some((l) => l.includes("reason=no_progress"))).toBe(true);

      mode = "changing_progress";
      await expect(
        engine.sendTurn({ prompt: "changing progress", model: opus, newConversation: true }),
      ).rejects.toThrow(/waiting for first response text/);
      expect(logs.some((l) => l.includes("reason=first_response_deadline"))).toBe(true);
    } finally {
      for (const iv of timers) clearInterval(iv);
      await engine.close();
      NodeFS.rmSync(profileDir, { recursive: true, force: true });
    }
  });
});
