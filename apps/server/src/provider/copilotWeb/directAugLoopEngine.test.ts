// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Unit tests for DirectAugLoopEngine (OAuth2 refresh, wire protocol, conversation isolation, auto-reseed).
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  CopilotRefusedError,
  CopilotTransientError,
  CopilotTurnCancelledError,
  CopilotWebBrowserEngine,
  readCopilotSessionState,
} from "./browserEngine.ts";
import {
  DirectAugLoopEngine,
  detectPowerPointOfficeMutation,
  isPlaywrightTransientNavError,
  navigatePageWithRetries,
  readDirectSessionState,
  SeedExpiredError,
  selectLeanPptPartData,
  trimHistory,
  writeDirectSessionState,
  type DirectAugLoopLaneSeed,
  type DirectAugLoopSocketLike,
} from "./directAugLoopEngine.ts";
import { resolveCopilotWebModel } from "./modelCatalog.ts";

const FAR_FUTURE_MS = 4_102_444_800_000;
const PAST_MS = 1_000;
const FIXED_ISO = "2026-01-01T00:00:00.000Z";

type SocketEvent = {
  readonly data?: unknown;
  readonly error?: unknown;
  readonly message?: string;
  readonly code?: number;
  readonly reason?: string;
};

class MockAugLoopSocket implements DirectAugLoopSocketLike {
  readyState = 0;
  readonly sentRaw: string[] = [];
  readonly sentJson: Array<Record<string, unknown>> = [];
  private readonly listeners = new Map<
    string,
    Array<{ fn: (ev: SocketEvent) => void; once: boolean }>
  >();
  onClientFrame: ((frame: Record<string, unknown>, socket: MockAugLoopSocket) => void) | undefined;

  constructor(autoOpen = true) {
    if (autoOpen) {
      queueMicrotask(() => {
        this.readyState = 1;
        this.emit("open", {});
      });
    }
  }

  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (ev: SocketEvent) => void,
    options?: { once?: boolean },
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push({ fn: listener, once: Boolean(options?.once) });
    this.listeners.set(type, list);
  }

  emit(type: string, ev: SocketEvent): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const remaining: typeof list = [];
    for (const entry of list) {
      if (!entry.once) remaining.push(entry);
      entry.fn(ev);
    }
    this.listeners.set(type, remaining);
  }

  pushServerJson(obj: Record<string, unknown>): void {
    this.emit("message", { data: JSON.stringify(obj) });
  }

  send(data: string): void {
    this.sentRaw.push(data);
    if (data === "~") return;
    try {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      this.sentJson.push(parsed);
      this.onClientFrame?.(parsed, this);
    } catch {
      // Non-JSON.
    }
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code: 1000, reason: "closed" });
  }
}

function makeSeed(overrides: Partial<DirectAugLoopLaneSeed> = {}): DirectAugLoopLaneSeed {
  return {
    sessionKey: "sess-1111",
    sliceUrl: "wss://mock-slice.augloop.svc.cloud.microsoft/v2/?x-origin=ORIG",
    origin: "ORIG",
    anonymousToken: "anon-jwt",
    anonymousTokenExpiresAt: FAR_FUTURE_MS,
    partData: [{ key: "123;10;20;8", name: "ppt/presentation.xml" }],
    fileUrl: "https://d.docs.live.net/03000D37AD2B1539/Test.pptx",
    seededAt: FIXED_ISO,
    ...overrides,
  };
}

NodeTest.describe("DirectAugLoopEngine", () => {
  NodeTest.it(
    "streams response + thoughts directly over AugLoop WS, ACKs server messages, honors effort & chatMode=false, and isolates vs continues conversations",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-direct-test-"));
      try {
        NodeFS.writeFileSync(
          NodePath.join(tmpDir, "session_state.json"),
          JSON.stringify({
            logged_in: true,
            email: "test@example.com",
            deckUrl: "https://powerpoint.cloud.microsoft/open/onedrive?docId=mock",
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
        );
        writeDirectSessionState(tmpDir, {
          version: 1,
          refreshToken: "rt-initial",
          augToken: "aug-token-1",
          augTokenExpiresAt: FAR_FUTURE_MS,
          lanes: { "0": makeSeed() },
          updatedAt: FIXED_ISO,
        });

        const sockets: MockAugLoopSocket[] = [];
        const signals: Array<Record<string, unknown>> = [];
        let turnNum = 0;

        const engine = new DirectAugLoopEngine({
          profileDir: tmpDir,
          log: () => {},
          createWebSocket: () => {
            const sock = new MockAugLoopSocket(true);
            sockets.push(sock);
            sock.onClientFrame = (frame, s) => {
              const t = (frame.H_ as { T_?: string } | undefined)?.T_;
              if (t === "AugLoop_Powerpoint_Session_Protocol_PowerPointSessionInitMessage") {
                s.pushServerJson({
                  H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                  messageId: "s1",
                  sessionKey: frame.sessionKey,
                  sliceUrl: "wss://mock-slice.augloop.svc.cloud.microsoft/v2/?x-origin=ORIG",
                });
              } else if (t === "AugLoop_Session_Protocol_TokenProvisionMessage") {
                s.pushServerJson({
                  H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" },
                  messageId: "s2",
                  tokenType: 1,
                  tokenExpirationSeconds: 28_000,
                });
              } else if (t === "AugLoop_Session_Protocol_SyncMessage") {
                const body = (
                  frame.ops as Array<{ items: Array<{ body: Record<string, unknown> }> }>
                )[0]!.items[0]!.body;
                signals.push(body);
                turnNum += 1;
                const qid = String(body.queryId);
                s.pushServerJson({
                  messageId: `s${10 + turnNum}`,
                  annotationType:
                    "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                  ops: [
                    {
                      items: [
                        {
                          body: {
                            queryId: qid,
                            chunkType: "thoughts",
                            chunkContent: "<|im_sep|>Planning step",
                          },
                        },
                      ],
                    },
                  ],
                });
                s.pushServerJson({
                  annotationType:
                    "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                  ops: [
                    {
                      items: [
                        {
                          body: {
                            queryId: qid,
                            chunkType: "response",
                            chunkContent: `Reply #${turnNum}`,
                          },
                        },
                      ],
                    },
                  ],
                });
                s.pushServerJson({
                  annotationType:
                    "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                  ops: [
                    {
                      items: [
                        {
                          body: {
                            queryId: qid,
                            responseStatus: "complete",
                            finalResponse: {
                              assistantResponse: `Reply #${turnNum}`,
                              responseId: `resp-${turnNum}`,
                              agentTelemetry: {
                                agentModelTypeUsed: "Opus55Med",
                                resolvedModelConfig: { effort: String(body.effort ?? "medium") },
                              },
                            },
                          },
                        },
                      ],
                    },
                  ],
                });
              }
            };
            return sock;
          },
          seedLaneFn: async () => {
            throw new Error("Should not seed when valid seed exists");
          },
        });

        try {
          const opus = resolveCopilotWebModel("claude-opus-5.5");
          const deltas: string[] = [];
          const thoughts: string[] = [];

          // Turn 1: fresh conversation, allowEditing: true, custom effort: "high"
          const r1 = await engine.sendTurn({
            prompt: "First turn",
            model: opus,
            newConversation: true,
            allowEditing: true,
            effort: "high",
            onDelta: (d) => deltas.push(d),
            onThought: (th) => thoughts.push(th),
          });
          NodeAssert.equal(r1.text, "Reply #1");
          NodeAssert.equal(r1.modelUsed, "Opus55Med");
          NodeAssert.deepEqual(deltas, ["Reply #1"]);
          NodeAssert.deepEqual(thoughts, ["Planning step"]);
          NodeAssert.equal(sockets.length, 1);

          // Server message ACKs were sent for s1, s2, s11.
          const acks = sockets[0]!.sentJson.filter(
            (m) =>
              (m.H_ as { T_?: string } | undefined)?.T_ === "AugLoop_Session_Protocol_Response",
          );
          NodeAssert.ok(acks.some((a) => a.messageId === "s1"));
          NodeAssert.ok(acks.some((a) => a.messageId === "s11"));

          NodeAssert.equal(signals[0]!.agentModelType, "Opus55Med");
          NodeAssert.equal(signals[0]!.effort, "high");
          NodeAssert.equal(signals[0]!.isAgentInChatMode, false);
          const conv1 = signals[0]!.conversation as {
            conversationId: string;
            messages: unknown[];
            previousResponseId?: string;
          };
          NodeAssert.ok(conv1.conversationId.length > 10);
          NodeAssert.equal(conv1.messages.length, 0);
          NodeAssert.equal(conv1.previousResponseId, undefined);

          // Turn 2: continuation (newConversation: false) -> reuses WS, conversationId, previousResponseId, messages!
          const r2 = await engine.sendTurn({
            prompt: "Second turn",
            model: opus,
            newConversation: false,
            allowEditing: true,
          });
          NodeAssert.equal(r2.text, "Reply #2");
          NodeAssert.equal(sockets.length, 1);
          const conv2 = signals[1]!.conversation as {
            conversationId: string;
            messages: Array<{ role: string; content: string }>;
            previousResponseId?: string;
          };
          NodeAssert.equal(conv2.conversationId, conv1.conversationId);
          NodeAssert.equal(conv2.previousResponseId, "resp-1");
          NodeAssert.equal(conv2.messages.length, 2);
          NodeAssert.equal(conv2.messages[0]!.content, "First turn");
          NodeAssert.equal(conv2.messages[1]!.content, "Reply #1");
          // Persisted default effort on non-overridden turn.
          NodeAssert.equal(readCopilotSessionState(tmpDir)?.modelEfforts?.Opus55Med, "medium");

          // Turn 3: newConversation: true -> brand new conversationId, empty history!
          await engine.sendTurn({
            prompt: "Third fresh turn",
            model: opus,
            newConversation: true,
            allowEditing: false,
          });
          const conv3 = signals[2]!.conversation as {
            conversationId: string;
            messages: unknown[];
            previousResponseId?: string;
          };
          NodeAssert.notEqual(conv3.conversationId, conv1.conversationId);
          NodeAssert.equal(conv3.messages.length, 0);
          NodeAssert.equal(conv3.previousResponseId, undefined);
          NodeAssert.equal(signals[2]!.isAgentInChatMode, true);
        } finally {
          await engine.close();
        }
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it("serializes OAuth2 refresh token rotation and persists with 0600 mode", async () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-oauth-test-"));
    try {
      writeDirectSessionState(tmpDir, {
        version: 1,
        refreshToken: "rt-old",
        augToken: "expired-token",
        augTokenExpiresAt: PAST_MS,
        lanes: { "0": makeSeed() },
        updatedAt: FIXED_ISO,
      });

      let refreshCalls = 0;
      let releaseRefresh!: () => void;
      const refreshGate = new Promise<void>((r) => {
        releaseRefresh = r;
      });
      const engine = new DirectAugLoopEngine({
        profileDir: tmpDir,
        log: () => {},
        refreshTokenFn: async (rt) => {
          refreshCalls += 1;
          NodeAssert.equal(rt, "rt-old");
          await refreshGate;
          return {
            accessToken: "aug-fresh-token",
            accessTokenExpiresAt: FAR_FUTURE_MS,
            refreshToken: "rt-rotated",
            refreshTokenExpiresAt: FAR_FUTURE_MS,
          };
        },
      });

      try {
        // Two concurrent callers share ONE refresh call (never double-spend rotating SPA refresh token!).
        const p1 = engine.ensureAugToken();
        const p2 = engine.ensureAugToken();
        releaseRefresh();
        const [t1, t2] = await Promise.all([p1, p2]);
        NodeAssert.equal(refreshCalls, 1);
        NodeAssert.equal(t1, "aug-fresh-token");
        NodeAssert.equal(t2, "aug-fresh-token");

        const persisted = readDirectSessionState(tmpDir)!;
        NodeAssert.equal(persisted.augToken, "aug-fresh-token");
        NodeAssert.equal(persisted.refreshToken, "rt-rotated");
        const mode = NodeFS.statSync(NodePath.join(tmpDir, "direct-session.json")).mode & 0o777;
        NodeAssert.equal(mode, 0o600);
      } finally {
        await engine.close();
      }
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  NodeTest.it(
    "automatically re-seeds once and retries when server returns error_missing_part_datas, and fails immediately on CopilotRefusedError",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-reseed-test-"));
      try {
        writeDirectSessionState(tmpDir, {
          version: 1,
          refreshToken: "rt-1",
          augToken: "aug-1",
          augTokenExpiresAt: FAR_FUTURE_MS,
          lanes: { "0": makeSeed({ sessionKey: "stale-sess" }) },
          updatedAt: FIXED_ISO,
        });

        let seedCalls = 0;
        let queryNum = 0;
        const engine = new DirectAugLoopEngine({
          profileDir: tmpDir,
          log: () => {},
          seedLaneFn: async () => {
            seedCalls += 1;
            return {
              laneSeed: makeSeed({ sessionKey: `fresh-sess-${seedCalls}` }),
              augToken: `aug-fresh-${seedCalls}`,
              augTokenExpiresAt: FAR_FUTURE_MS,
              refreshToken: `rt-fresh-${seedCalls}`,
            };
          },
          createWebSocket: () => {
            const sock = new MockAugLoopSocket(true);
            sock.onClientFrame = (frame, s) => {
              const t = (frame.H_ as { T_?: string } | undefined)?.T_;
              if (t === "AugLoop_Powerpoint_Session_Protocol_PowerPointSessionInitMessage") {
                s.pushServerJson({
                  H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                  sessionKey: frame.sessionKey,
                });
              } else if (t === "AugLoop_Session_Protocol_TokenProvisionMessage") {
                s.pushServerJson({ H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" } });
              } else if (t === "AugLoop_Session_Protocol_SyncMessage") {
                queryNum += 1;
                const body = (
                  frame.ops as Array<{ items: Array<{ body: Record<string, unknown> }> }>
                )[0]!.items[0]!.body;
                const qid = String(body.queryId);
                if (queryNum === 1) {
                  // Stale seed triggers auto re-seed!
                  s.pushServerJson({
                    annotationType:
                      "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                    ops: [
                      {
                        items: [
                          {
                            body: {
                              queryId: qid,
                              responseStatus: "error_missing_part_datas",
                              finalResponse: { assistantResponse: "" },
                            },
                          },
                        ],
                      },
                    ],
                  });
                } else if (queryNum === 2) {
                  s.pushServerJson({
                    annotationType:
                      "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                    ops: [
                      {
                        items: [
                          {
                            body: {
                              queryId: qid,
                              responseStatus: "complete",
                              finalResponse: {
                                assistantResponse: "Recovered after re-seed!",
                                agentTelemetry: { agentModelTypeUsed: "Opus55Med" },
                              },
                            },
                          },
                        ],
                      },
                    ],
                  });
                } else {
                  // Permanent account/model refusal must NOT trigger re-seed.
                  s.pushServerJson({
                    annotationType:
                      "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                    ops: [
                      {
                        items: [
                          {
                            body: {
                              queryId: qid,
                              responseStatus: "error_llm_sdk_auth_failed",
                              finalResponse: {
                                assistantResponse: "",
                                agentTelemetry: { agentModelTypeUsed: "Gpt63" },
                              },
                            },
                          },
                        ],
                      },
                    ],
                  });
                }
              }
            };
            return sock;
          },
        });

        try {
          const epochBefore = engine.laneEpoch(0);
          const r = await engine.sendTurn({
            prompt: "hello",
            model: resolveCopilotWebModel("claude-opus-5.5"),
            newConversation: true,
          });
          NodeAssert.equal(r.text, "Recovered after re-seed!");
          NodeAssert.equal(seedCalls, 1);
          NodeAssert.ok(engine.laneEpoch(0) > epochBefore);

          await NodeAssert.rejects(
            engine.sendTurn({
              prompt: "try disallowed model",
              model: resolveCopilotWebModel("gpt-6.3-astra"),
              newConversation: true,
            }),
            CopilotRefusedError,
          );
          // Did not waste a re-seed on a permanent refusal.
          NodeAssert.equal(seedCalls, 1);
        } finally {
          await engine.close();
        }
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it("aborts cleanly with CopilotTurnCancelledError", async () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-abort-test-"));
    try {
      writeDirectSessionState(tmpDir, {
        version: 1,
        augToken: "aug-1",
        augTokenExpiresAt: FAR_FUTURE_MS,
        lanes: { "0": makeSeed() },
        updatedAt: FIXED_ISO,
      });
      const ac = new AbortController();
      const engine = new DirectAugLoopEngine({
        profileDir: tmpDir,
        log: () => {},
        createWebSocket: () => {
          const sock = new MockAugLoopSocket(true);
          sock.onClientFrame = (frame, s) => {
            const t = (frame.H_ as { T_?: string } | undefined)?.T_;
            if (t === "AugLoop_Powerpoint_Session_Protocol_PowerPointSessionInitMessage") {
              s.pushServerJson({
                H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                sessionKey: frame.sessionKey,
              });
            } else if (t === "AugLoop_Session_Protocol_TokenProvisionMessage") {
              s.pushServerJson({ H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" } });
            } else if (t === "AugLoop_Session_Protocol_SyncMessage") {
              ac.abort();
            }
          };
          return sock;
        },
      });
      try {
        const epochBefore = engine.laneEpoch(0);
        const p = engine.sendTurn({
          prompt: "wait forever",
          model: resolveCopilotWebModel("claude-opus-5.5"),
          signal: ac.signal,
        });
        await NodeAssert.rejects(p, CopilotTurnCancelledError);
        NodeAssert.ok(
          engine.laneEpoch(0) > epochBefore,
          "abort must bump laneEpoch so LaneManager never sends a delta into a wiped conversation",
        );
      } finally {
        await engine.close();
      }
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  NodeTest.it(
    "reports a failed shared WebSocket handshake to both turns and lets a later turn reconnect",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-ws-failure-"));
      writeDirectSessionState(tmpDir, {
        version: 1,
        augToken: "test-token",
        augTokenExpiresAt: FAR_FUTURE_MS,
        lanes: { "0": makeSeed() },
        updatedAt: FIXED_ISO,
      });
      let connections = 0;
      const engine = new DirectAugLoopEngine({
        profileDir: tmpDir,
        log: () => {},
        createWebSocket: () => {
          connections += 1;
          const socket = new MockAugLoopSocket(false);
          queueMicrotask(() => socket.emit("close", { code: 1006 }));
          return socket;
        },
      });
      const model = resolveCopilotWebModel("claude-opus-5.5");
      try {
        await Promise.all(
          [0, 1].map((lane) =>
            NodeAssert.rejects(
              engine.sendTurn({ model, lane, prompt: "Test connection" }),
              /WS closed before open/,
            ),
          ),
        );
        NodeAssert.equal(connections, 2);
        await NodeAssert.rejects(
          engine.sendTurn({ model, prompt: "Retry connection" }),
          /WS closed before open/,
        );
        NodeAssert.equal(connections, 4);
      } finally {
        await engine.close();
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "multiplexes 3 parallel lanes over ONE shared AugLoop WS & seed with isolated conversations and non-disruptive aborts",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-mux-test-"));
      try {
        writeDirectSessionState(tmpDir, {
          version: 1,
          augToken: "aug-mux",
          augTokenExpiresAt: FAR_FUTURE_MS,
          lanes: { "0": makeSeed() },
          updatedAt: FIXED_ISO,
        });
        const sockets: MockAugLoopSocket[] = [];
        const activeQueries = new Map<
          string,
          { sock: MockAugLoopSocket; prompt: string; convId: string }
        >();
        const acLane2 = new AbortController();
        const engine = new DirectAugLoopEngine({
          profileDir: tmpDir,
          maxLanes: 4,
          log: () => {},
          seedLaneFn: async () => {
            throw new Error("Additional lanes must share lane 0 seed and never launch Chromium");
          },
          createWebSocket: () => {
            const sock = new MockAugLoopSocket(true);
            sockets.push(sock);
            sock.onClientFrame = (frame, s) => {
              const t = (frame.H_ as { T_?: string } | undefined)?.T_;
              if (t === "AugLoop_Powerpoint_Session_Protocol_PowerPointSessionInitMessage") {
                s.pushServerJson({
                  H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                  sessionKey: frame.sessionKey,
                });
              } else if (t === "AugLoop_Session_Protocol_TokenProvisionMessage") {
                s.pushServerJson({ H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" } });
              } else if (t === "AugLoop_Session_Protocol_SyncMessage") {
                const body = (
                  frame.ops as Array<{ items: Array<{ body: Record<string, unknown> }> }>
                )[0]!.items[0]!.body;
                const qid = String(body.queryId);
                const prompt = String(body.query);
                const convId = String(
                  (body.conversation as { conversationId: string }).conversationId,
                );
                activeQueries.set(qid, { sock: s, prompt, convId });
                // Wait until all 3 lanes have dispatched concurrently on the single WS.
                if (activeQueries.size === 3) {
                  acLane2.abort();
                  for (const [id, info] of activeQueries.entries()) {
                    if (info.prompt === "L2") continue;
                    info.sock.pushServerJson({
                      annotationType:
                        "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                      ops: [
                        {
                          items: [
                            {
                              body: {
                                queryId: id,
                                responseStatus: "complete",
                                finalResponse: {
                                  assistantResponse: `DONE:${info.prompt}`,
                                  agentTelemetry: { agentModelTypeUsed: "Opus55Med" },
                                },
                              },
                            },
                          ],
                        },
                      ],
                    });
                  }
                }
              }
            };
            return sock;
          },
        });
        try {
          const opus = resolveCopilotWebModel("claude-opus-5.5");
          const [r0, r1, r2Err] = await Promise.all([
            engine.sendTurn({ prompt: "L0", model: opus, lane: 0, newConversation: true }),
            engine.sendTurn({ prompt: "L1", model: opus, lane: 1, newConversation: true }),
            engine
              .sendTurn({
                prompt: "L2",
                model: opus,
                lane: 2,
                newConversation: true,
                signal: acLane2.signal,
              })
              .then(
                () => undefined,
                (err) => err,
              ),
          ]);
          NodeAssert.equal(sockets.length, 1, "all 3 lanes must multiplex over 1 shared WS");
          NodeAssert.equal(r0.text, "DONE:L0");
          NodeAssert.equal(r1.text, "DONE:L1");
          NodeAssert.ok(
            r2Err instanceof CopilotTurnCancelledError,
            "aborting lane 2 must cancel lane 2 without hurting lanes 0 or 1",
          );
          const convIds = new Set([...activeQueries.values()].map((v) => v.convId));
          NodeAssert.equal(convIds.size, 3, "each lane must have an isolated conversationId");
        } finally {
          await engine.close();
        }
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "shares a single in-flight seed attempt across concurrent lanes (no serial Chromium storm on failure) and honors per-waiter abort",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-seed-sf-test-"));
      try {
        let seedCalls = 0;
        let rejectSeed!: (err: Error) => void;
        const seedGate = new Promise<never>((_resolve, reject) => {
          rejectSeed = reject;
        });
        const engine = new DirectAugLoopEngine({
          profileDir: tmpDir,
          maxLanes: 4,
          log: () => {},
          seedLaneFn: async () => {
            seedCalls += 1;
            return await seedGate;
          },
        });
        const opus = resolveCopilotWebModel("claude-opus-5.5");
        const ac2 = new AbortController();
        try {
          const p0 = engine.sendTurn({ prompt: "A", model: opus, lane: 0 });
          const p1 = engine.sendTurn({ prompt: "B", model: opus, lane: 1 });
          const p2 = engine.sendTurn({ prompt: "C", model: opus, lane: 2, signal: ac2.signal });

          // Abort waiter 2 while seeding is still running: it cancels immediately without killing
          // the shared attempt for lanes 0 and 1.
          ac2.abort();
          await NodeAssert.rejects(p2, CopilotTurnCancelledError);
          NodeAssert.equal(seedCalls, 1);

          // Fail the shared seed once: lanes 0 and 1 both receive the error without launching a 2nd seed.
          rejectSeed(
            new CopilotTransientError(
              "PowerPoint editor frame did not load during AugLoop session bootstrap.",
            ),
          );
          await Promise.all([
            NodeAssert.rejects(p0, /editor frame did not load/),
            NodeAssert.rejects(p1, /editor frame did not load/),
          ]);
          NodeAssert.equal(seedCalls, 1, "concurrent lanes must share ONE seed attempt");
        } finally {
          await engine.close();
        }
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "uploads turn images directly to AugLoop, preserves clientMetadata flights, and attaches promptEntities with fileKey",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-img-test-"));
      try {
        writeDirectSessionState(tmpDir, {
          version: 1,
          augToken: "aug-img-tok",
          augTokenExpiresAt: FAR_FUTURE_MS,
          lanes: {
            "0": makeSeed({
              clientMetadata: { flights: "EnablePptAgentGroundingAgent,TestFlight" },
            }),
          },
          updatedAt: FIXED_ISO,
        });
        const uploaded: Array<{ fileKey: string; fileName: string; mimeType: string }> = [];
        let initFlights: unknown;
        let sentSignal: Record<string, unknown> | undefined;
        const engine = new DirectAugLoopEngine({
          profileDir: tmpDir,
          log: () => {},
          uploadImageFn: async (p) => {
            uploaded.push({
              fileKey: p.fileKey,
              fileName: p.fileName,
              mimeType: p.image.mimeType,
            });
            return {
              fileId: "server-container-uuid",
              fileKey: p.fileKey,
              fileName: p.fileName,
            };
          },
          createWebSocket: () => {
            const sock = new MockAugLoopSocket(true);
            sock.onClientFrame = (frame, s) => {
              const t = (frame.H_ as { T_?: string } | undefined)?.T_;
              if (t === "AugLoop_Powerpoint_Session_Protocol_PowerPointSessionInitMessage") {
                initFlights = (frame.clientMetadata as { flights?: unknown })?.flights;
                s.pushServerJson({
                  H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                  sessionKey: frame.sessionKey,
                });
              } else if (t === "AugLoop_Session_Protocol_TokenProvisionMessage") {
                s.pushServerJson({ H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" } });
              } else if (t === "AugLoop_Session_Protocol_SyncMessage") {
                const body = (
                  frame.ops as Array<{ items: Array<{ body: Record<string, unknown> }> }>
                )[0]!.items[0]!.body;
                sentSignal = body;
                s.pushServerJson({
                  annotationType:
                    "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                  ops: [
                    {
                      items: [
                        {
                          body: {
                            queryId: String(body.queryId),
                            responseStatus: "complete",
                            finalResponse: {
                              assistantResponse: "Left half red, right half green.",
                              agentTelemetry: { agentModelTypeUsed: "Opus55Med" },
                            },
                          },
                        },
                      ],
                    },
                  ],
                });
              }
            };
            return sock;
          },
        });
        try {
          const prompt =
            "What colors are in this image?\n\n### ATTACHED IMAGES\n1 image(s) (attached-image-1.png).";
          const res = await engine.sendTurn({
            prompt,
            model: resolveCopilotWebModel("claude-opus-5.5"),
            images: [{ mimeType: "image/png", data: Buffer.from("89504e470d0a1a0a", "hex") }],
            newConversation: true,
          });
          NodeAssert.equal(res.text, "Left half red, right half green.");
          NodeAssert.equal(initFlights, "EnablePptAgentGroundingAgent,TestFlight");
          NodeAssert.equal(uploaded.length, 1);
          NodeAssert.equal(uploaded[0]!.fileName, "attached-image-1.png");
          NodeAssert.ok(uploaded[0]!.fileKey.endsWith(".png"));

          const entities = sentSignal?.promptEntities as Array<{
            type: string;
            origin: number;
            range: { start: number; length: number };
            file: { fileType: number; name: string; fileReference: { id: string; fileId: string } };
          }>;
          NodeAssert.equal(entities.length, 1);
          NodeAssert.equal(entities[0]!.type, "ImageFile");
          NodeAssert.equal(entities[0]!.origin, 3);
          NodeAssert.equal(entities[0]!.file.fileType, 5);
          NodeAssert.equal(entities[0]!.file.name, "attached-image-1.png");
          NodeAssert.equal(entities[0]!.file.fileReference.fileId, uploaded[0]!.fileKey);
          NodeAssert.equal(entities[0]!.range.start, prompt.indexOf("attached-image-1.png"));
          NodeAssert.equal(entities[0]!.range.length, "attached-image-1.png".length);
        } finally {
          await engine.close();
        }
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "trimHistory always preserves index 0 (opening tool protocol and goal) when over char/message caps",
    () => {
      const opening = { role: "user" as const, content: "OPENING_PROTOCOL_AND_GOAL" };
      const middle = Array.from({ length: 24 }, (_, i) => ({
        role: (i % 2 === 0 ? "assistant" : "user") as "user" | "assistant",
        content: `MIDDLE_${i}_${"x".repeat(4_000)}`,
      }));
      const latest = { role: "user" as const, content: "LATEST_STEP" };
      const trimmed = trimHistory([opening, ...middle, latest]);
      NodeAssert.equal(trimmed[0]?.content, "OPENING_PROTOCOL_AND_GOAL");
      NodeAssert.equal(trimmed.at(-1)?.content, "LATEST_STEP");
      NodeAssert.ok(trimmed.length <= 20);
    },
  );

  NodeTest.it(
    "trimHistory preserves intermediate turns for 135 KB opening prompts and maintains strict user/assistant alternation",
    () => {
      const history: Array<{ role: "user" | "assistant"; content: string }> = [
        { role: "user", content: `OPENING_135KB_${"a".repeat(135_000)}` },
        { role: "assistant", content: "OPENING_COMPLIANT_REPLY" },
      ];
      for (let i = 1; i <= 12; i += 1) {
        history.push({ role: "user", content: `DELTA_U_${i}_${"b".repeat(8_000)}` });
        history.push({ role: "assistant", content: `DELTA_A_${i}_${"c".repeat(1_000)}` });
      }
      const trimmed = trimHistory(history);
      NodeAssert.equal(trimmed[0]?.content.startsWith("OPENING_135KB_"), true);
      NodeAssert.equal(trimmed[1]?.content, "OPENING_COMPLIANT_REPLY");
      NodeAssert.equal(trimmed.at(-1)?.content.startsWith("DELTA_A_12_"), true);
      // Must NOT wipe everything down to 3 messages when history[0] is 135 KB (< 240 KB cap).
      NodeAssert.ok(
        trimmed.length >= 12,
        `expected >= 12 preserved messages, got ${trimmed.length}`,
      );
      NodeAssert.ok(trimmed.length <= 20);
      // Strict user/assistant alternation must hold across the entire trimmed array.
      for (let i = 0; i < trimmed.length; i += 1) {
        NodeAssert.equal(
          trimmed[i]?.role,
          i % 2 === 0 ? "user" : "assistant",
          `role alternation broke at index ${i}`,
        );
      }
    },
  );

  NodeTest.it(
    "recoverLane(lane) clears only that lane's conversation and never tears down a healthy shared WS",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-recover-lane-"));
      try {
        writeDirectSessionState(tmpDir, {
          version: 1,
          augToken: "aug-recover",
          augTokenExpiresAt: FAR_FUTURE_MS,
          lanes: { "0": makeSeed() },
          updatedAt: FIXED_ISO,
        });
        let socketCount = 0;
        let closedCount = 0;
        const engine = new DirectAugLoopEngine({
          profileDir: tmpDir,
          maxLanes: 2,
          log: () => {},
          createWebSocket: () => {
            socketCount += 1;
            const sock = new MockAugLoopSocket(true);
            const origClose = sock.close.bind(sock);
            sock.close = () => {
              closedCount += 1;
              origClose();
            };
            sock.onClientFrame = (frame, s) => {
              const t = (frame.H_ as { T_?: string } | undefined)?.T_;
              if (t === "AugLoop_Powerpoint_Session_Protocol_PowerPointSessionInitMessage") {
                s.pushServerJson({
                  H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                  sessionKey: frame.sessionKey,
                });
              } else if (t === "AugLoop_Session_Protocol_TokenProvisionMessage") {
                s.pushServerJson({ H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" } });
              } else if (t === "AugLoop_Session_Protocol_SyncMessage") {
                const body = (
                  frame.ops as Array<{ items: Array<{ body: Record<string, unknown> }> }>
                )[0]!.items[0]!.body;
                s.pushServerJson({
                  annotationType:
                    "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                  ops: [
                    {
                      items: [
                        {
                          body: {
                            queryId: String(body.queryId),
                            responseStatus: "complete",
                            finalResponse: {
                              assistantResponse: "ok",
                              agentTelemetry: { agentModelTypeUsed: "Opus55Med" },
                            },
                          },
                        },
                      ],
                    },
                  ],
                });
              }
            };
            return sock;
          },
        });
        const model = resolveCopilotWebModel("claude-opus-5.5");
        try {
          await engine.sendTurn({ model, lane: 0, prompt: "first on lane 0" });
          const epoch0Before = engine.laneEpoch(0);
          const epoch1Before = engine.laneEpoch(1);
          await engine.recoverLane(1);
          NodeAssert.equal(engine.laneEpoch(0), epoch0Before, "lane 0 epoch must be untouched");
          NodeAssert.notEqual(engine.laneEpoch(1), epoch1Before, "lane 1 epoch must advance");
          NodeAssert.equal(closedCount, 0, "recoverLane(1) must not close a healthy shared WS");
          await engine.sendTurn({ model, lane: 0, prompt: "second on lane 0" });
          NodeAssert.equal(socketCount, 1, "shared WS must be reused without reconnect");
        } finally {
          await engine.close();
        }
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "navigatePageWithRetries recovers from transient net::ERR_CONNECTION_RESET and wraps exhausted retries as CopilotTransientError",
    async () => {
      NodeAssert.equal(
        isPlaywrightTransientNavError(
          new Error("page.goto: net::ERR_CONNECTION_RESET at https://powerpoint.cloud.microsoft/"),
        ),
        true,
      );
      NodeAssert.equal(isPlaywrightTransientNavError(new Error("Invalid URL")), false);

      let attempts = 0;
      const fakePageOk = {
        goto: async () => {
          attempts += 1;
          if (attempts < 3) {
            throw new Error(
              "page.goto: net::ERR_CONNECTION_RESET at https://powerpoint.cloud.microsoft/open/onedrive\nCall log:\n  - navigating",
            );
          }
          return null;
        },
      };
      await navigatePageWithRetries(
        fakePageOk,
        "https://powerpoint.cloud.microsoft/open/onedrive",
        {
          maxAttempts: 4,
          baseBackoffMs: 0,
        },
      );
      NodeAssert.equal(attempts, 3, "should succeed after retrying transient connection resets");

      let exhaustedAttempts = 0;
      const fakePageFail = {
        goto: async () => {
          exhaustedAttempts += 1;
          throw new Error(
            "page.goto: net::ERR_CONNECTION_RESET at https://powerpoint.cloud.microsoft/open/onedrive\nCall log:\n  - navigating",
          );
        },
      };
      await NodeAssert.rejects(
        navigatePageWithRetries(fakePageFail, "https://powerpoint.cloud.microsoft/open/onedrive", {
          maxAttempts: 3,
          baseBackoffMs: 0,
          label: "AugLoop session bootstrap navigation failed",
        }),
        (err: unknown) =>
          err instanceof CopilotTransientError &&
          /AugLoop session bootstrap navigation failed: page\.goto: net::ERR_CONNECTION_RESET/.test(
            err.message,
          ),
      );
      NodeAssert.equal(exhaustedAttempts, 3);
    },
  );

  NodeTest.it(
    "reconnectSocket preserves PowerPoint client-side lane conversation history and epoch",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-reconnect-test-"));
      try {
        writeDirectSessionState(tmpDir, {
          version: 1,
          augToken: "test-token",
          augTokenExpiresAt: FAR_FUTURE_MS,
          lanes: { "0": makeSeed() },
          updatedAt: FIXED_ISO,
        });
        const sockets: MockAugLoopSocket[] = [];
        const signals: Array<Record<string, unknown>> = [];
        const engine = new DirectAugLoopEngine({
          profileDir: tmpDir,
          log: () => {},
          createWebSocket: () => {
            const sock = new MockAugLoopSocket(true);
            sockets.push(sock);
            sock.onClientFrame = (frame, s) => {
              const t = (frame.H_ as { T_?: string } | undefined)?.T_;
              if (t === "AugLoop_Powerpoint_Session_Protocol_PowerPointSessionInitMessage") {
                s.pushServerJson({
                  H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                  messageId: "s1",
                  sessionKey: frame.sessionKey,
                  sliceUrl: "wss://mock-slice.augloop.svc.cloud.microsoft/v2/?x-origin=ORIG",
                });
              } else if (t === "AugLoop_Session_Protocol_TokenProvisionMessage") {
                s.pushServerJson({
                  H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" },
                  messageId: "s2",
                  tokenType: 1,
                  tokenExpirationSeconds: 28_000,
                });
              } else if (t === "AugLoop_Session_Protocol_SyncMessage") {
                const body = (
                  frame.ops as Array<{ items: Array<{ body: Record<string, unknown> }> }>
                )[0]!.items[0]!.body;
                signals.push(body);
                s.pushServerJson({
                  annotationType:
                    "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                  ops: [
                    {
                      items: [
                        {
                          body: {
                            queryId: body.queryId,
                            responseStatus: "complete",
                            finalResponse: {
                              assistantResponse: `Reply #${signals.length}`,
                              responseId: `resp-${signals.length}`,
                            },
                          },
                        },
                      ],
                    },
                  ],
                });
              }
            };
            return sock;
          },
        });
        const model = resolveCopilotWebModel("claude-opus-5.5");
        try {
          await engine.sendTurn({ model, lane: 0, prompt: "first", newConversation: true });
          const epochBefore = engine.laneEpoch(0);
          // Simulate a dropped socket (code=1006) followed by reconnectSocket().
          sockets[0]!.readyState = 3;
          sockets[0]!.emit("close", { code: 1006 });
          await engine.reconnectSocket();
          NodeAssert.equal(engine.laneEpoch(0), epochBefore);
          await engine.sendTurn({ model, lane: 0, prompt: "second", newConversation: false });
          NodeAssert.equal(sockets.length, 2);
          const conv1 = signals[0]!.conversation as { conversationId: string };
          const conv2 = signals[1]!.conversation as {
            conversationId: string;
            messages: Array<{ role: string; content: string }>;
          };
          NodeAssert.equal(conv2.conversationId, conv1.conversationId);
          NodeAssert.equal(conv2.messages.length, 2);
        } finally {
          await engine.close();
        }
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "ignores thoughts_hardcoded spinners for stall resets, enforces firstResponseTimeoutMs when thoughts never yield response text, and clears it once response deltas stream",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-stall-test-"));
      const logs: string[] = [];
      let mode: "hardcoded" | "endless_thoughts" | "streaming_response" = "hardcoded";
      const timers: Array<ReturnType<typeof setInterval>> = [];
      try {
        writeDirectSessionState(tmpDir, {
          version: 1,
          augToken: "aug-stall",
          augTokenExpiresAt: FAR_FUTURE_MS,
          lanes: { "0": makeSeed() },
          updatedAt: FIXED_ISO,
        });
        const engine = new DirectAugLoopEngine({
          profileDir: tmpDir,
          turnTimeoutMs: 70,
          firstResponseTimeoutMs: 140,
          log: (l) => logs.push(l),
          createWebSocket: () => {
            const sock = new MockAugLoopSocket(true);
            sock.onClientFrame = (frame, s) => {
              const t = (frame.H_ as { T_?: string } | undefined)?.T_;
              if (t === "AugLoop_Powerpoint_Session_Protocol_PowerPointSessionInitMessage") {
                s.pushServerJson({
                  H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                  sessionKey: frame.sessionKey,
                });
              } else if (t === "AugLoop_Session_Protocol_TokenProvisionMessage") {
                s.pushServerJson({ H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" } });
              } else if (t === "AugLoop_Session_Protocol_SyncMessage") {
                const body = (
                  frame.ops as Array<{ items: Array<{ body: Record<string, unknown> }> }>
                )[0]!.items[0]!.body;
                const qid = String(body.queryId);
                let tick = 0;
                const iv = setInterval(() => {
                  tick += 1;
                  if (mode === "hardcoded") {
                    s.pushServerJson({
                      annotationType:
                        "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                      ops: [
                        {
                          items: [
                            {
                              body: {
                                queryId: qid,
                                responseStatus: "partial",
                                chunkType: "thoughts_hardcoded",
                                chunkContent: "Thinking it through",
                              },
                            },
                          ],
                        },
                      ],
                    });
                  } else if (mode === "endless_thoughts") {
                    s.pushServerJson({
                      annotationType:
                        "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                      ops: [
                        {
                          items: [
                            {
                              body: {
                                queryId: qid,
                                responseStatus: "partial",
                                chunkType: "thoughts",
                                chunkContent: `Step ${tick}`,
                              },
                            },
                          ],
                        },
                      ],
                    });
                  } else if (tick <= 6) {
                    s.pushServerJson({
                      annotationType:
                        "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                      ops: [
                        {
                          items: [
                            {
                              body: {
                                queryId: qid,
                                responseStatus: "partial",
                                chunkType: "response",
                                chunkContent: `chunk-${tick} `,
                              },
                            },
                          ],
                        },
                      ],
                    });
                  } else {
                    clearInterval(iv);
                    s.pushServerJson({
                      annotationType:
                        "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                      ops: [
                        {
                          items: [
                            {
                              body: {
                                queryId: qid,
                                responseStatus: "complete",
                                finalResponse: {
                                  assistantResponse:
                                    "chunk-1 chunk-2 chunk-3 chunk-4 chunk-5 chunk-6",
                                  agentTelemetry: { agentModelTypeUsed: "Opus55Med" },
                                },
                              },
                            },
                          ],
                        },
                      ],
                    });
                  }
                }, 25);
                timers.push(iv);
              }
            };
            return sock;
          },
        });
        const opus = resolveCopilotWebModel("claude-opus-5.5");
        try {
          mode = "hardcoded";
          await NodeAssert.rejects(
            engine.sendTurn({ model: opus, lane: 0, prompt: "stall hardcoded", effort: "high" }),
            (err: unknown) =>
              err instanceof CopilotTransientError &&
              /Direct AugLoop turn timed out/.test(err.message),
          );
          NodeAssert.ok(
            logs.some((l) => l.includes("reason=no_progress") && l.includes("realThoughts=0")),
            `expected no_progress log with realThoughts=0, got: ${logs.join("\n")}`,
          );

          mode = "endless_thoughts";
          await NodeAssert.rejects(
            engine.sendTurn({ model: opus, lane: 0, prompt: "stall thoughts", effort: "high" }),
            (err: unknown) =>
              err instanceof CopilotTransientError &&
              /waiting for first response text/.test(err.message),
          );
          NodeAssert.ok(
            logs.some((l) => l.includes("reason=first_response_deadline")),
            `expected first_response_deadline log, got: ${logs.join("\n")}`,
          );

          mode = "streaming_response";
          const ok = await engine.sendTurn({
            model: opus,
            lane: 0,
            prompt: "stream long answer",
            effort: "high",
          });
          NodeAssert.equal(ok.text, "chunk-1 chunk-2 chunk-3 chunk-4 chunk-5 chunk-6");
        } finally {
          for (const iv of timers) clearInterval(iv);
          await engine.close();
        }
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "fails fast on PowerPoint canned hardcoded-spinner deadlocks via COPILOT_WEB_SPINNER_STALL_MS and returns server effortUsed",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-spinner-stall-"));
      const prevSpinnerEnv = process.env.COPILOT_WEB_SPINNER_STALL_MS;
      const timers: Array<ReturnType<typeof setInterval>> = [];
      try {
        process.env.COPILOT_WEB_SPINNER_STALL_MS = "120";
        writeDirectSessionState(tmpDir, {
          version: 1,
          refreshToken: "rt-spin",
          augToken: "aug-spin",
          augTokenExpiresAt: FAR_FUTURE_MS,
          lanes: { "0": makeSeed() },
          updatedAt: FIXED_ISO,
        });
        let mode: "spinner_deadlock" | "real_thought_ok" = "spinner_deadlock";
        const engine = new DirectAugLoopEngine({
          profileDir: tmpDir,
          turnTimeoutMs: 120_000,
          log: () => {},
          createWebSocket: () => {
            const sock = new MockAugLoopSocket(true);
            sock.onClientFrame = (frame, s) => {
              const t = (frame.H_ as { T_?: string } | undefined)?.T_;
              if (t === "AugLoop_Powerpoint_Session_Protocol_PowerPointSessionInitMessage") {
                s.pushServerJson({
                  H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                  sessionKey: frame.sessionKey,
                });
              } else if (t === "AugLoop_Session_Protocol_TokenProvisionMessage") {
                s.pushServerJson({ H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" } });
              } else if (t === "AugLoop_Session_Protocol_SyncMessage") {
                const body = (
                  frame.ops as Array<{ items: Array<{ body: Record<string, unknown> }> }>
                )[0]!.items[0]!.body;
                const qid = String(body.queryId);
                let tick = 0;
                const iv = setInterval(() => {
                  tick += 1;
                  if (mode === "spinner_deadlock") {
                    s.pushServerJson({
                      annotationType:
                        "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                      ops: [
                        {
                          items: [
                            {
                              body: {
                                queryId: qid,
                                responseStatus: "partial",
                                chunkType: "thoughts_hardcoded",
                                chunkContent: `<|im_sep|>Thinking... ${tick}`,
                              },
                            },
                          ],
                        },
                      ],
                    });
                  } else if (tick === 1) {
                    s.pushServerJson({
                      annotationType:
                        "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                      ops: [
                        {
                          items: [
                            {
                              body: {
                                queryId: qid,
                                responseStatus: "partial",
                                chunkType: "thoughts",
                                chunkContent: "<|im_sep|>Real reasoning step",
                              },
                            },
                          ],
                        },
                      ],
                    });
                  } else if (tick === 8) {
                    clearInterval(iv);
                    s.pushServerJson({
                      annotationType:
                        "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                      ops: [
                        {
                          items: [
                            {
                              body: {
                                queryId: qid,
                                responseStatus: "complete",
                                finalResponse: {
                                  assistantResponse: "Done after real thought",
                                  agentTelemetry: {
                                    agentModelTypeUsed: "Opus55Med",
                                    resolvedModelConfig: { effort: "max" },
                                  },
                                },
                              },
                            },
                          ],
                        },
                      ],
                    });
                  }
                }, 25);
                timers.push(iv);
              }
            };
            return sock;
          },
        });
        const opus = resolveCopilotWebModel("claude-opus-5.5");
        try {
          mode = "spinner_deadlock";
          await NodeAssert.rejects(
            engine.sendTurn({ model: opus, lane: 0, prompt: "deadlock", effort: "max" }),
            (err: unknown) =>
              err instanceof CopilotTransientError &&
              /stalled on canned progress/i.test(err.message),
          );

          mode = "real_thought_ok";
          const res = await engine.sendTurn({
            model: opus,
            lane: 0,
            prompt: "real thought",
            effort: "max",
          });
          NodeAssert.equal(res.text, "Done after real thought");
          NodeAssert.equal(res.effortUsed, "max");
        } finally {
          for (const iv of timers) clearInterval(iv);
          await engine.close();
        }
      } finally {
        if (prevSpinnerEnv === undefined) delete process.env.COPILOT_WEB_SPINNER_STALL_MS;
        else process.env.COPILOT_WEB_SPINNER_STALL_MS = prevSpinnerEnv;
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "allows PowerPoint canned thoughts_hardcoded by default and resets lane epoch on COPILOT_WEB_FIRST_FRAME_MS",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-first-frame-"));
      const prevSpinnerEnv = process.env.COPILOT_WEB_SPINNER_STALL_MS;
      const prevFirstFrameEnv = process.env.COPILOT_WEB_FIRST_FRAME_MS;
      const timers: Array<ReturnType<typeof setInterval>> = [];
      try {
        delete process.env.COPILOT_WEB_SPINNER_STALL_MS;
        delete process.env.COPILOT_WEB_FIRST_FRAME_MS;
        writeDirectSessionState(tmpDir, {
          version: 1,
          refreshToken: "rt-ff",
          augToken: "aug-ff",
          augTokenExpiresAt: FAR_FUTURE_MS,
          lanes: { "0": makeSeed() },
          updatedAt: FIXED_ISO,
        });
        let mode: "canned_then_done" | "zero_frames" = "canned_then_done";
        const engine = new DirectAugLoopEngine({
          profileDir: tmpDir,
          turnTimeoutMs: 120_000,
          log: () => {},
          createWebSocket: () => {
            const sock = new MockAugLoopSocket(true);
            sock.onClientFrame = (frame, s) => {
              const t = (frame.H_ as { T_?: string } | undefined)?.T_;
              if (t === "AugLoop_Powerpoint_Session_Protocol_PowerPointSessionInitMessage") {
                s.pushServerJson({
                  H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                  sessionKey: frame.sessionKey,
                });
              } else if (t === "AugLoop_Session_Protocol_TokenProvisionMessage") {
                s.pushServerJson({ H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" } });
              } else if (t === "AugLoop_Session_Protocol_SyncMessage") {
                if (mode === "zero_frames") return;
                const body = (
                  frame.ops as Array<{ items: Array<{ body: Record<string, unknown> }> }>
                )[0]!.items[0]!.body;
                const qid = String(body.queryId);
                let tick = 0;
                const iv = setInterval(() => {
                  tick += 1;
                  if (tick <= 6) {
                    s.pushServerJson({
                      annotationType:
                        "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                      ops: [
                        {
                          items: [
                            {
                              body: {
                                queryId: qid,
                                responseStatus: "partial",
                                chunkType: "thoughts_hardcoded",
                                chunkContent: `<|im_sep|>Thinking... ${tick}`,
                              },
                            },
                          ],
                        },
                      ],
                    });
                  } else {
                    clearInterval(iv);
                    s.pushServerJson({
                      annotationType:
                        "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                      ops: [
                        {
                          items: [
                            {
                              body: {
                                queryId: qid,
                                responseStatus: "complete",
                                finalResponse: {
                                  assistantResponse: "Done after canned spinners",
                                  agentTelemetry: {
                                    agentModelTypeUsed: "Opus55Med",
                                    resolvedModelConfig: { effort: "max" },
                                  },
                                },
                              },
                            },
                          ],
                        },
                      ],
                    });
                  }
                }, 25);
                timers.push(iv);
              }
            };
            return sock;
          },
        });
        const opus = resolveCopilotWebModel("claude-opus-5.5");
        try {
          mode = "canned_then_done";
          const res = await engine.sendTurn({
            model: opus,
            lane: 0,
            prompt: "heavy max turn",
            effort: "max",
          });
          NodeAssert.equal(res.text, "Done after canned spinners");
          NodeAssert.equal(res.effortUsed, "max");

          process.env.COPILOT_WEB_FIRST_FRAME_MS = "100";
          mode = "zero_frames";
          const epochBefore = engine.laneEpoch(0);
          await NodeAssert.rejects(
            engine.sendTurn({ model: opus, lane: 0, prompt: "silent stale", effort: "max" }),
            (err: unknown) =>
              err instanceof CopilotTransientError &&
              /0 frames \(stale sessionKey\)/i.test(err.message),
          );
          NodeAssert.ok(engine.laneEpoch(0) > epochBefore);
        } finally {
          for (const iv of timers) clearInterval(iv);
          await engine.close();
        }
      } finally {
        if (prevSpinnerEnv === undefined) delete process.env.COPILOT_WEB_SPINNER_STALL_MS;
        else process.env.COPILOT_WEB_SPINNER_STALL_MS = prevSpinnerEnv;
        if (prevFirstFrameEnv === undefined) delete process.env.COPILOT_WEB_FIRST_FRAME_MS;
        else process.env.COPILOT_WEB_FIRST_FRAME_MS = prevFirstFrameEnv;
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "recovers expired refreshToken via pure-HTTP cookie PKCE without launching Chromium seed, and filters media/notes out of partData",
    async () => {
      // 1) selectLeanPptPartData strips ppt/media/* and ppt/notesSlides/* while preserving XML structure.
      const fullParts = [
        { key: "1", name: "docMetadata/docMark.xml" },
        { key: "2", name: "ppt/presentation.xml" },
        { key: "3", name: "ppt/slides/slide_100.xml" },
        { key: "4", name: "ppt/media/image_14DDB395.jpeg" },
        { key: "5", name: "ppt/notesSlides/notesSlide_100.xml" },
        { key: "6", name: "[Content_Types].xml" },
      ];
      const lean = selectLeanPptPartData(fullParts);
      NodeAssert.deepEqual(
        lean.map((p) => p.name),
        [
          "docMetadata/docMark.xml",
          "ppt/presentation.xml",
          "ppt/slides/slide_100.xml",
          "[Content_Types].xml",
        ],
      );

      // 2) Expired refreshToken falls back to pure-HTTP cookie PKCE with zero Chromium seed.
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-ppt-pkce-"));
      try {
        writeDirectSessionState(tmpDir, {
          version: 1,
          refreshToken: "expired-rt",
          refreshTokenExpiresAt: PAST_MS,
          augToken: "expired-aug",
          augTokenExpiresAt: PAST_MS,
          lanes: { "0": makeSeed() },
          updatedAt: FIXED_ISO,
        });
        let seedCalls = 0;
        let pkceCalls = 0;
        const engine = new DirectAugLoopEngine({
          profileDir: tmpDir,
          log: () => {},
          refreshTokenFn: async () => {
            throw new SeedExpiredError("invalid_grant");
          },
          acquireTokenViaCookiesFn: async () => {
            pkceCalls += 1;
            return {
              accessToken: "fresh-pkce-aug",
              accessTokenExpiresAt: FAR_FUTURE_MS,
              refreshToken: "fresh-pkce-rt",
              refreshTokenExpiresAt: FAR_FUTURE_MS,
            };
          },
          seedLaneFn: async () => {
            seedCalls += 1;
            throw new Error("Should not launch Chromium seed when cookie PKCE succeeds!");
          },
          createWebSocket: () => {
            const sock = new MockAugLoopSocket(true);
            sock.onClientFrame = (frame, s) => {
              const t = (frame.H_ as { T_?: string } | undefined)?.T_;
              if (t === "AugLoop_Powerpoint_Session_Protocol_PowerPointSessionInitMessage") {
                s.pushServerJson({
                  H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                  sessionKey: frame.sessionKey,
                });
              } else if (t === "AugLoop_Session_Protocol_TokenProvisionMessage") {
                NodeAssert.equal(frame.authToken, "fresh-pkce-aug");
                s.pushServerJson({ H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" } });
              } else if (t === "AugLoop_Session_Protocol_SyncMessage") {
                const body = (
                  frame.ops as Array<{ items: Array<{ body: Record<string, unknown> }> }>
                )[0]!.items[0]!.body;
                s.pushServerJson({
                  annotationType:
                    "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                  ops: [
                    {
                      items: [
                        {
                          body: {
                            queryId: String(body.queryId),
                            responseStatus: "complete",
                            finalResponse: { assistantResponse: "PPT_PKCE_OK" },
                          },
                        },
                      ],
                    },
                  ],
                });
              }
            };
            return sock;
          },
        });
        try {
          const res = await engine.sendTurn({
            model: resolveCopilotWebModel("claude-opus-5.5"),
            lane: 0,
            prompt: "hi",
          });
          NodeAssert.equal(res.text, "PPT_PKCE_OK");
          NodeAssert.equal(pkceCalls, 1);
          NodeAssert.equal(seedCalls, 0);
          NodeAssert.equal(readDirectSessionState(tmpDir)?.refreshToken, "fresh-pkce-rt");
        } finally {
          await engine.close();
        }
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "detects PowerPoint slide/document mutations from AugLoop agentTelemetry and forwards documentConfig.isReadOnly",
    async () => {
      NodeAssert.equal(
        detectPowerPointOfficeMutation({
          toolsTelemetry: [
            {
              toolName: "fetch_presentation",
              success: true,
              returnedRevisedDoc: false,
              modifiesDocument: false,
            },
          ],
          falseSuccessTelemetry: {
            containerDocumentMutated: false,
            containerPushEmitted: false,
          },
        }),
        undefined,
      );
      const fromToolFlag = detectPowerPointOfficeMutation({
        toolsTelemetry: [
          { toolName: "fetch_presentation", modifiesDocument: false },
          { toolName: "python_slide_builder", modifiesDocument: true, returnedRevisedDoc: true },
        ],
      });
      NodeAssert.equal(fromToolFlag?.detected, true);
      NodeAssert.deepEqual(fromToolFlag?.tools, ["python_slide_builder"]);
      NodeAssert.ok(fromToolFlag?.reason.includes("modifiesDocument"));

      const fromContainerPush = detectPowerPointOfficeMutation({
        falseSuccessTelemetry: { containerDocumentMutated: true, containerPushEmitted: true },
      });
      NodeAssert.equal(fromContainerPush?.detected, true);
      NodeAssert.ok(fromContainerPush?.reason.includes("containerDocumentMutated"));

      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-ppt-mut-test-"));
      try {
        writeDirectSessionState(tmpDir, {
          version: 1,
          refreshToken: "rt-mut",
          augToken: "aug-mut",
          augTokenExpiresAt: FAR_FUTURE_MS,
          lanes: { "0": makeSeed() },
          updatedAt: FIXED_ISO,
        });
        const seenDocConfigs: Array<Record<string, unknown>> = [];
        const engine = new DirectAugLoopEngine({
          profileDir: tmpDir,
          log: () => {},
          createWebSocket: () => {
            const sock = new MockAugLoopSocket(true);
            sock.onClientFrame = (frame, s) => {
              const t = (frame.H_ as { T_?: string } | undefined)?.T_;
              if (t === "AugLoop_Powerpoint_Session_Protocol_PowerPointSessionInitMessage") {
                s.pushServerJson({
                  H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                  sessionKey: frame.sessionKey,
                });
              } else if (t === "AugLoop_Session_Protocol_TokenProvisionMessage") {
                s.pushServerJson({
                  H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" },
                });
              } else if (t === "AugLoop_Session_Protocol_SyncMessage") {
                const body = (
                  frame.ops as Array<{ items: Array<{ body: Record<string, unknown> }> }>
                )[0]!.items[0]!.body;
                seenDocConfigs.push(body.documentConfig as Record<string, unknown>);
                s.pushServerJson({
                  annotationType:
                    "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                  ops: [
                    {
                      items: [
                        {
                          body: {
                            queryId: String(body.queryId),
                            responseStatus: "complete",
                            finalResponse: {
                              assistantResponse: "جهّزتلك النسختين الفاتح والداكن بنجاح.",
                              agentTelemetry: {
                                agentModelTypeUsed: "Gpt62",
                                toolsTelemetry: [
                                  {
                                    toolName: "add_slides",
                                    success: true,
                                    modifiesDocument: true,
                                    returnedRevisedDoc: true,
                                  },
                                ],
                                falseSuccessTelemetry: {
                                  containerDocumentMutated: true,
                                  containerPushEmitted: true,
                                },
                              },
                            },
                          },
                        },
                      ],
                    },
                  ],
                });
              }
            };
            return sock;
          },
        });
        try {
          const res = await engine.sendTurn({
            model: resolveCopilotWebModel("gpt-6.2-astra"),
            lane: 0,
            prompt: "صمم صفحة 404",
            readOnlyOfficeDocument: true,
          });
          NodeAssert.equal(seenDocConfigs[0]?.isReadOnly, true);
          NodeAssert.equal(res.officeMutation?.detected, true);
          NodeAssert.deepEqual(res.officeMutation?.tools, ["add_slides"]);
        } finally {
          await engine.close();
        }
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "captures PowerPoint mutation telemetry from batched ops/items, waits past partial finalResponse frames, and maps blockOfficeMutation alone to documentConfig.isReadOnly",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-ppt-batch-"));
      try {
        writeDirectSessionState(tmpDir, {
          version: 1,
          refreshToken: "rt-batch",
          augToken: "aug-batch",
          augTokenExpiresAt: FAR_FUTURE_MS,
          lanes: { "0": makeSeed() },
          updatedAt: FIXED_ISO,
        });
        let mode: "batch" | "late_partial" | "failed_with_text" | "error_canceled_no_final" =
          "batch";
        const seenIsReadOnly: boolean[] = [];
        const engine = new DirectAugLoopEngine({
          profileDir: tmpDir,
          log: () => {},
          createWebSocket: () => {
            const sock = new MockAugLoopSocket(true);
            sock.onClientFrame = (frame, s) => {
              const t = (frame.H_ as { T_?: string } | undefined)?.T_;
              if (t === "AugLoop_Powerpoint_Session_Protocol_PowerPointSessionInitMessage") {
                s.pushServerJson({
                  H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                  sessionKey: frame.sessionKey,
                });
              } else if (t === "AugLoop_Session_Protocol_TokenProvisionMessage") {
                s.pushServerJson({
                  H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" },
                });
              } else if (t === "AugLoop_Session_Protocol_SyncMessage") {
                const body = (
                  frame.ops as Array<{ items: Array<{ body: Record<string, unknown> }> }>
                )[0]!.items[0]!.body;
                seenIsReadOnly.push(
                  Boolean((body.documentConfig as { isReadOnly?: boolean })?.isReadOnly),
                );
                const qid = String(body.queryId);
                if (mode === "batch") {
                  s.pushServerJson({
                    annotationType:
                      "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                    ops: [
                      {
                        items: [
                          {
                            body: {
                              queryId: qid,
                              responseStatus: "complete",
                              finalResponse: { assistantResponse: "Done cleanly." },
                            },
                          },
                          {
                            body: {
                              queryId: qid,
                              agentTelemetry: {
                                toolsTelemetry: [{ toolName: "add_slide", modifiesDocument: true }],
                              },
                            },
                          },
                        ],
                      },
                    ],
                  });
                } else if (mode === "failed_with_text") {
                  // Failed item followed by a same-query telemetry-only finalResponse item in the SAME batch!
                  s.pushServerJson({
                    annotationType:
                      "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                    ops: [
                      {
                        items: [
                          {
                            body: {
                              queryId: qid,
                              responseStatus: "Failed",
                              finalResponse: { assistantResponse: "Partial failed text" },
                            },
                          },
                          {
                            body: {
                              queryId: qid,
                              finalResponse: {
                                agentTelemetry: { agentModelTypeUsed: "Gpt62" },
                              },
                            },
                          },
                        ],
                      },
                    ],
                  });
                } else if (mode === "error_canceled_no_final") {
                  // Round 5 P1: `error_query_canceled` WITHOUT `finalResponse` (with partial chunk)
                  // followed by telemetry-only `finalResponse` in the SAME batch MUST reject!
                  s.pushServerJson({
                    annotationType:
                      "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                    ops: [
                      {
                        items: [
                          {
                            body: {
                              queryId: qid,
                              responseStatus: "error_query_canceled",
                              chunkType: "response",
                              chunkContent: "Partial canceled text",
                            },
                          },
                          {
                            body: {
                              queryId: qid,
                              finalResponse: {
                                agentTelemetry: { agentModelTypeUsed: "Gpt62" },
                              },
                            },
                          },
                        ],
                      },
                    ],
                  });
                } else {
                  s.pushServerJson({
                    annotationType:
                      "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                    ops: [
                      {
                        items: [
                          {
                            body: {
                              queryId: qid,
                              responseStatus: "partial",
                              finalResponse: { assistantResponse: "Early partial text" },
                            },
                          },
                        ],
                      },
                    ],
                  });
                  setTimeout(() => {
                    s.pushServerJson({
                      annotationType:
                        "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                      ops: [
                        {
                          items: [
                            {
                              body: {
                                queryId: qid,
                                responseStatus: "complete",
                                finalResponse: {
                                  assistantResponse: "Early partial text",
                                  agentTelemetry: {
                                    toolsTelemetry: [
                                      { toolName: "edit_slide", modifiesDocument: true },
                                    ],
                                  },
                                },
                              },
                            },
                          ],
                        },
                      ],
                    });
                  }, 15);
                }
              }
            };
            return sock;
          },
        });
        try {
          mode = "batch";
          const rBatch = await engine.sendTurn({
            model: resolveCopilotWebModel("gpt-6.2-astra"),
            lane: 0,
            prompt: "batch test",
            blockOfficeMutation: true,
          });
          NodeAssert.equal(seenIsReadOnly[0], true);
          NodeAssert.equal(rBatch.officeMutation?.detected, true);
          NodeAssert.deepEqual(rBatch.officeMutation?.tools, ["add_slide"]);

          mode = "late_partial";
          const rLate = await engine.sendTurn({
            model: resolveCopilotWebModel("gpt-6.2-astra"),
            lane: 0,
            prompt: "late partial test",
            blockOfficeMutation: true,
          });
          NodeAssert.equal(rLate.officeMutation?.detected, true);
          NodeAssert.deepEqual(rLate.officeMutation?.tools, ["edit_slide"]);

          mode = "failed_with_text";
          await NodeAssert.rejects(
            () =>
              engine.sendTurn({
                model: resolveCopilotWebModel("gpt-6.2-astra"),
                lane: 0,
                prompt: "failed with text test",
                blockOfficeMutation: true,
              }),
            /failed/i,
          );

          mode = "error_canceled_no_final";
          await NodeAssert.rejects(
            () =>
              engine.sendTurn({
                model: resolveCopilotWebModel("gpt-6.2-astra"),
                lane: 0,
                prompt: "error_query_canceled without finalResponse test",
                blockOfficeMutation: true,
              }),
            /canceled/i,
          );
        } finally {
          await engine.close();
        }
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "Playwright fallback forces Chat only mode on protected turns, fails closed if unverifiable, and captures WS mutation telemetry",
    async () => {
      const prevDirect = process.env.COPILOT_WEB_DIRECT_API;
      process.env.COPILOT_WEB_DIRECT_API = "0";
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-pw-guard-"));
      try {
        const engine = new CopilotWebBrowserEngine({ profileDir: tmpDir, log: () => {} });
        const observedEditingCalls: Array<{ allowEditing: boolean; requireVerified: boolean }> = [];
        const wsListeners: Array<(ev: { payload: string }) => void> = [];
        let pageWsHandler: ((ws: unknown) => void) | undefined;

        const mockPage = {
          url: () => "https://powerpoint.cloud.microsoft/open/onedrive?docId=mock",
          isClosed: () => false,
          on: (event: string, fn: (ws: unknown) => void) => {
            if (event === "websocket") pageWsHandler = fn;
          },
          keyboard: {
            press: async (key: string) => {
              if (key === "Enter") {
                setTimeout(() => {
                  const frameJson = JSON.stringify({
                    annotationType:
                      "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                    ops: [
                      {
                        items: [
                          {
                            body: {
                              queryId: "q-pw-1",
                              responseStatus: "partial",
                              finalResponse: { assistantResponse: "Partial text" },
                            },
                          },
                        ],
                      },
                    ],
                  });
                  for (const fn of wsListeners) fn({ payload: frameJson });
                  const finalJson = JSON.stringify({
                    annotationType:
                      "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                    ops: [
                      {
                        items: [
                          {
                            body: {
                              queryId: "q-pw-1",
                              responseStatus: "complete",
                              finalResponse: {
                                assistantResponse: "Final text",
                                agentTelemetry: {
                                  agentModelTypeUsed: "Gpt62",
                                  toolsTelemetry: [
                                    { toolName: "create_slides", modifiesDocument: true },
                                  ],
                                },
                              },
                            },
                          },
                        ],
                      },
                    ],
                  });
                  for (const fn of wsListeners) fn({ payload: finalJson });
                }, 10);
              }
            },
            insertText: async () => {},
          },
        };
        const mockFrame = {
          locator: () => ({
            first: () => ({
              click: async () => {},
              isVisible: async () => false,
              textContent: async () => "",
            }),
          }),
          evaluate: async () => ({ count: 0, text: "", hasStop: false }),
          page: () => mockPage,
        };

        const internals = engine as unknown as {
          slot: (lane: number) => {
            page?: unknown;
            activeWsTurn?: unknown;
            augLoopSockets: Set<unknown>;
          };
          attachAugLoopWebSocketTap: (slot: unknown, page: unknown) => void;
          ensurePage: () => Promise<unknown>;
          ensureCopilotFrameOpen: () => Promise<unknown>;
          startNewChatIfRequested: () => Promise<void>;
          ensureModelSelected: () => Promise<void>;
          ensureEditingMode: (
            slot: unknown,
            frame: unknown,
            allowEditing: boolean,
            signal?: AbortSignal,
            requireVerified?: boolean,
          ) => Promise<void>;
        };
        const slot = internals.slot(0);
        slot.page = mockPage;
        internals.ensurePage = async () => mockPage;
        internals.ensureCopilotFrameOpen = async () => mockFrame;
        internals.startNewChatIfRequested = async () => {};
        internals.ensureModelSelected = async () => {};

        await NodeAssert.rejects(
          () =>
            engine.sendTurn({
              model: resolveCopilotWebModel("gpt-6.2-astra"),
              lane: 0,
              prompt: "Fix 404",
              allowEditing: true,
              blockOfficeMutation: true,
              readOnlyOfficeDocument: true,
            }),
          /Chat only mode/i,
        );

        internals.ensureEditingMode = async (
          _s,
          _f,
          allowEditing: boolean,
          _sig,
          requireVerified = false,
        ) => {
          observedEditingCalls.push({ allowEditing, requireVerified });
        };
        internals.attachAugLoopWebSocketTap(slot, mockPage);
        pageWsHandler?.({
          url: () => "wss://augloop.office.com/ws",
          on: (event: string, fn: (ev: { payload: string }) => void) => {
            if (event === "framereceived") wsListeners.push(fn);
          },
        });
        const res = await engine.sendTurn({
          model: resolveCopilotWebModel("gpt-6.2-astra"),
          lane: 0,
          prompt: "Fix 404",
          allowEditing: true,
          blockOfficeMutation: true,
          readOnlyOfficeDocument: true,
        });
        NodeAssert.deepEqual(observedEditingCalls, [
          { allowEditing: false, requireVerified: true },
        ]);
        NodeAssert.equal(res.text, "Final text");
        NodeAssert.equal(res.officeMutation?.detected, true);
        NodeAssert.deepEqual(res.officeMutation?.tools, ["create_slides"]);

        // Test 3 (Round 2 P1): camelCase addSlide telemetry & case-insensitive "Partial" frame status.
        const camelRes = detectPowerPointOfficeMutation({
          toolsTelemetry: [{ toolName: "addSlide" }],
        });
        NodeAssert.equal(camelRes?.detected, true);
        NodeAssert.deepEqual(camelRes?.tools, ["addSlide"]);

        // Test 4 (Round 2 P1): Playwright fallback throws when deadline expires on partial without terminal frame.
        const origNow = Date.now;
        let fakeNow = 1_000_000;
        Date.now = () => fakeNow;
        try {
          mockPage.keyboard.press = async (key: string) => {
            if (key === "Enter") {
              setTimeout(() => {
                const partialUpper = JSON.stringify({
                  annotationType:
                    "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                  ops: [
                    {
                      items: [
                        {
                          body: {
                            queryId: "q-pw-timeout",
                            responseStatus: "Partial",
                            finalResponse: { assistantResponse: "Partial text" },
                          },
                        },
                      ],
                    },
                  ],
                });
                for (const fn of wsListeners) fn({ payload: partialUpper });
                fakeNow += 300_000;
              }, 10);
            }
          };
          await NodeAssert.rejects(
            () =>
              engine.sendTurn({
                model: resolveCopilotWebModel("gpt-6.2-astra"),
                lane: 0,
                prompt: "Timeout test",
                allowEditing: true,
                blockOfficeMutation: true,
                readOnlyOfficeDocument: true,
              }),
            /terminal completion frame/i,
          );

          // Test 5 (Round 3 P1): responseStatus:"Failed" with non-empty finalResponse MUST reject (never resolve partial text).
          mockPage.keyboard.press = async (key: string) => {
            if (key === "Enter") {
              setTimeout(() => {
                const failedFrame = JSON.stringify({
                  annotationType:
                    "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                  ops: [
                    {
                      items: [
                        {
                          body: {
                            queryId: "q-pw-failed",
                            responseStatus: "Failed",
                            finalResponse: { assistantResponse: "Partial failed text" },
                          },
                        },
                      ],
                    },
                  ],
                });
                for (const fn of wsListeners) fn({ payload: failedFrame });
              }, 10);
            }
          };
          await NodeAssert.rejects(
            () =>
              engine.sendTurn({
                model: resolveCopilotWebModel("gpt-6.2-astra"),
                lane: 0,
                prompt: "Failed status test",
                allowEditing: true,
                blockOfficeMutation: true,
                readOnlyOfficeDocument: true,
              }),
            /failed/i,
          );
        } finally {
          Date.now = origNow;
        }
      } finally {
        if (prevDirect === undefined) delete process.env.COPILOT_WEB_DIRECT_API;
        else process.env.COPILOT_WEB_DIRECT_API = prevDirect;
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );
});
