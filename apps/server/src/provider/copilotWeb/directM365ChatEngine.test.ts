// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Unit tests for DirectM365ChatEngine (SignalR WS, model tones, UploadFile annotations, OAuth2 rotation, conversation continuation).
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  CopilotRefusedError,
  CopilotTransientError,
  CopilotTurnCancelledError,
} from "./browserEngine.ts";
import type { DirectAugLoopSocketLike } from "./directAugLoopEngine.ts";
import {
  detectM365SandboxTextArtifact,
  DirectM365ChatEngine,
  inspectM365MessageForOfficeMutation,
  mapM365ModelToTone,
  readDirectM365State,
  writeDirectM365State,
} from "./directM365ChatEngine.ts";
import { M365CopilotChatSession } from "./m365ChatEngine.ts";
import { resolveCopilotWebModel } from "./modelCatalog.ts";

const FAR_FUTURE_MS = 4_102_444_800_000;
const PAST_MS = 1_000;
const FIXED_ISO = "2026-01-01T00:00:00.000Z";
const SEP = "\u001e";

type SocketEvent = {
  readonly data?: unknown;
  readonly error?: unknown;
  readonly message?: string;
  readonly code?: number;
  readonly reason?: string;
};

class MockSignalRSocket implements DirectAugLoopSocketLike {
  readyState = 0;
  readonly url: string;
  readonly sentFrames: Array<Record<string, unknown>> = [];
  private readonly listeners = new Map<
    string,
    Array<{ fn: (ev: SocketEvent) => void; once: boolean }>
  >();
  onClientFrame: ((frame: Record<string, unknown>, socket: MockSignalRSocket) => void) | undefined;

  constructor(url: string) {
    this.url = url;
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit("open", {});
    });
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

  pushServerFrame(obj: Record<string, unknown>): void {
    this.emit("message", { data: JSON.stringify(obj) + SEP });
  }

  send(data: string): void {
    for (const raw of data.split(SEP).filter(Boolean)) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      this.sentFrames.push(parsed);
      this.onClientFrame?.(parsed, this);
    }
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code: 1000, reason: "closed" });
  }
}

NodeTest.describe("DirectM365ChatEngine", () => {
  NodeTest.it("maps M365 models to verified SignalR tone values", () => {
    NodeAssert.equal(mapM365ModelToTone(resolveCopilotWebModel("m365-gpt-6.2")), "Gpt_62_Chat");
    NodeAssert.equal(
      mapM365ModelToTone(resolveCopilotWebModel("m365-gpt-6.2-sol")),
      "Gpt_62_Sol_Reasoning",
    );
  });

  NodeTest.it(
    "streams responses & thoughts over SignalR, uploads images directly, continues on same ConversationId, and isolates new conversations",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "m365-direct-test-"));
      try {
        writeDirectM365State(tmpDir, {
          version: 1,
          userId: "user-123",
          tenantId: "tenant-456",
          chathubBasePath: "wss://substrate.office.com/m365Copilot/Chathub/user-123@routing-tid",
          anchorMailbox: "MSA:test@outlook.com",
          oidAnchorMailbox: "Oid:user-123@tenant-456",
          sydneyToken: "sydney-tok-1",
          sydneyTokenExpiresAt: FAR_FUTURE_MS,
          refreshToken: "rt-1",
          updatedAt: FIXED_ISO,
        });

        const wsUrls: string[] = [];
        const sentChats: Array<Record<string, unknown>> = [];
        const uploadedConvIds: string[] = [];
        let turnCount = 0;

        const engine = new DirectM365ChatEngine({
          profileDir: tmpDir,
          log: () => {},
          uploadImageFn: async (params) => {
            uploadedConvIds.push(params.conversationId);
            NodeAssert.equal(params.anchorMailbox, "MSA:test@outlook.com");
            return { docId: "0-weu-doc-1", fileName: "frame.png", fileType: "png" };
          },
          createWebSocket: (url) => {
            wsUrls.push(url);
            const sock = new MockSignalRSocket(url);
            sock.onClientFrame = (frame, s) => {
              if (frame.protocol === "json") {
                s.pushServerFrame({});
                return;
              }
              if (frame.target === "chat") {
                turnCount += 1;
                const arg = (frame.arguments as Array<Record<string, unknown>>)[0]!;
                sentChats.push(arg);
                const convId = new URL(s.url).searchParams.get("ConversationId") ?? "srv-conv";
                s.pushServerFrame({
                  type: 1,
                  target: "update",
                  arguments: [
                    {
                      messages: [
                        { author: "bot", messageType: "Reasoning", text: "Checking pixels" },
                      ],
                    },
                  ],
                });
                s.pushServerFrame({
                  type: 1,
                  target: "update",
                  arguments: [
                    {
                      cursor: { j: 1 },
                      messages: [{ author: "bot", messageType: "Chat", text: `Turn ${turnCount}` }],
                    },
                  ],
                });
                s.pushServerFrame({
                  type: 2,
                  item: {
                    conversationId: convId,
                    messages: [{ author: "bot", messageType: "Chat", text: `Turn ${turnCount}` }],
                    result: { value: "Success", message: `Turn ${turnCount}` },
                  },
                });
                s.pushServerFrame({ type: 3, invocationId: "0" });
              }
            };
            return sock;
          },
        });

        try {
          const sol = resolveCopilotWebModel("m365-gpt-6.2-sol");
          const regular = resolveCopilotWebModel("m365-gpt-6.2");
          const deltas: string[] = [];
          const thoughts: string[] = [];

          // Turn 1: fresh conversation + image attachment on GPT-6.2 Sol
          const r1 = await engine.sendTurn({
            prompt: "What color is this?",
            model: sol,
            newConversation: true,
            images: [{ mimeType: "image/png", data: Buffer.from("fake-png") }],
            onDelta: (d) => deltas.push(d),
            onThought: (t) => thoughts.push(t),
          });
          NodeAssert.equal(r1.text, "Turn 1");
          NodeAssert.deepEqual(deltas, ["Turn 1"]);
          NodeAssert.deepEqual(thoughts, ["Checking pixels"]);
          NodeAssert.equal(sentChats[0]!.tone, "Gpt_62_Sol_Reasoning");
          NodeAssert.equal(sentChats[0]!.isStartOfSession, false);
          const ws1Params = new URL(wsUrls[0]!).searchParams;
          NodeAssert.equal(sentChats[0]!.sessionId, ws1Params.get("X-SessionId"));
          NodeAssert.equal(sentChats[0]!.requestId, ws1Params.get("clientrequestid"));
          NodeAssert.equal(sentChats[0]!.requestId, ws1Params.get("chatsessionid"));
          NodeAssert.equal(sentChats[0]!.traceId, sentChats[0]!.requestId);
          NodeAssert.equal(sentChats[0]!.clientCorrelationId, sentChats[0]!.requestId);
          const msg1 = sentChats[0]!.message as {
            requestId?: string;
            messageAnnotations?: Array<{ id: string; messageAnnotationType: string }>;
          };
          NodeAssert.equal(msg1.requestId, sentChats[0]!.requestId);
          NodeAssert.equal(msg1.messageAnnotations?.[0]?.id, "0-weu-doc-1");
          NodeAssert.equal(msg1.messageAnnotations?.[0]?.messageAnnotationType, "ImageFile");
          const conv1 = ws1Params.get("ConversationId")!;
          NodeAssert.equal(uploadedConvIds[0], conv1);

          // Turn 2: continuation on same lane -> SAME ConversationId in WS URL & isStartOfSession=false!
          const r2 = await engine.sendTurn({
            prompt: "Follow-up",
            model: regular,
            newConversation: false,
          });
          NodeAssert.equal(r2.text, "Turn 2");
          NodeAssert.equal(sentChats[1]!.tone, "Gpt_62_Chat");
          NodeAssert.equal(sentChats[1]!.isStartOfSession, false);
          const conv2 = new URL(wsUrls[1]!).searchParams.get("ConversationId")!;
          NodeAssert.equal(conv2, conv1);

          // Turn 3: newConversation: true -> brand new isolated ConversationId!
          await engine.sendTurn({
            prompt: "New chat",
            model: regular,
            newConversation: true,
          });
          const conv3 = new URL(wsUrls[2]!).searchParams.get("ConversationId")!;
          NodeAssert.notEqual(conv3, conv1);
        } finally {
          await engine.close();
        }
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "serializes brokered OAuth2 Sydney refresh, persists 0600 state, and surfaces throttling as CopilotRefusedError",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "m365-oauth-test-"));
      try {
        writeDirectM365State(tmpDir, {
          version: 1,
          userId: "u1",
          tenantId: "t1",
          chathubBasePath: "wss://substrate.office.com/m365Copilot/Chathub/u1@t1",
          oidAnchorMailbox: "Oid:u1@t1",
          sydneyToken: "expired-sydney",
          sydneyTokenExpiresAt: PAST_MS,
          refreshToken: "rt-old",
          updatedAt: FIXED_ISO,
        });

        let refreshCalls = 0;
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
        });

        const engine = new DirectM365ChatEngine({
          profileDir: tmpDir,
          log: () => {},
          refreshTokenFn: async (params) => {
            refreshCalls += 1;
            NodeAssert.equal(params.refreshToken, "rt-old");
            NodeAssert.equal(params.tenantId, "t1");
            await gate;
            return {
              accessToken: "sydney-fresh",
              accessTokenExpiresAt: FAR_FUTURE_MS,
              refreshToken: "rt-rotated",
              refreshTokenExpiresAt: FAR_FUTURE_MS,
            };
          },
          createWebSocket: (url) => {
            const sock = new MockSignalRSocket(url);
            sock.onClientFrame = (frame, s) => {
              if (frame.protocol === "json") {
                s.pushServerFrame({});
                return;
              }
              if (frame.target === "chat") {
                s.pushServerFrame({
                  type: 2,
                  item: { result: { value: "Throttled", message: "Rate limit exceeded" } },
                });
                s.pushServerFrame({ type: 3, invocationId: "0" });
              }
            };
            return sock;
          },
        });

        try {
          const p1 = engine.ensureSydneyToken();
          const p2 = engine.ensureSydneyToken();
          release();
          const [t1, t2] = await Promise.all([p1, p2]);
          NodeAssert.equal(refreshCalls, 1);
          NodeAssert.equal(t1, "sydney-fresh");
          NodeAssert.equal(t2, "sydney-fresh");

          const saved = readDirectM365State(tmpDir)!;
          NodeAssert.equal(saved.sydneyToken, "sydney-fresh");
          NodeAssert.equal(saved.refreshToken, "rt-rotated");
          const mode =
            NodeFS.statSync(NodePath.join(tmpDir, "direct-m365-session.json")).mode & 0o777;
          NodeAssert.equal(mode, 0o600);

          await NodeAssert.rejects(
            engine.sendTurn({
              prompt: "hit throttle",
              model: resolveCopilotWebModel("m365-gpt-6.2"),
            }),
            CopilotRefusedError,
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
    "handles WebSocket error + close(1006) before open without unhandled promise rejection",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "m365-wsfail-test-"));
      try {
        writeDirectM365State(tmpDir, {
          version: 1,
          userId: "u1",
          tenantId: "t1",
          chathubBasePath: "wss://substrate.office.com/m365Copilot/Chathub/u1@t1",
          sydneyToken: "tok",
          sydneyTokenExpiresAt: FAR_FUTURE_MS,
          updatedAt: FIXED_ISO,
        });
        const engine = new DirectM365ChatEngine({
          profileDir: tmpDir,
          log: () => {},
          createWebSocket: (url) => {
            const sock = new MockSignalRSocket(url);
            // Override microtask auto-open to simulate immediate 1006 handshake failure + close.
            sock.readyState = 0;
            const origAdd = sock.addEventListener.bind(sock);
            sock.addEventListener = (type, fn, opts) => {
              if (type === "open") return;
              origAdd(type, fn, opts);
            };
            queueMicrotask(() => {
              sock.emit("error", { message: "" });
              sock.readyState = 3;
              sock.emit("close", { code: 1006, reason: "" });
            });
            return sock;
          },
        });
        try {
          await NodeAssert.rejects(
            engine.sendTurn({
              prompt: "ping",
              model: resolveCopilotWebModel("m365-gpt-6.2"),
            }),
            CopilotTransientError,
          );
        } finally {
          await engine.close();
        }
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it("aborts cleanly with CopilotTurnCancelledError", async () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "m365-abort-test-"));
    try {
      writeDirectM365State(tmpDir, {
        version: 1,
        userId: "u1",
        tenantId: "t1",
        chathubBasePath: "wss://substrate.office.com/m365Copilot/Chathub/u1@t1",
        sydneyToken: "tok",
        sydneyTokenExpiresAt: FAR_FUTURE_MS,
        updatedAt: FIXED_ISO,
      });
      const ac = new AbortController();
      const engine = new DirectM365ChatEngine({
        profileDir: tmpDir,
        log: () => {},
        createWebSocket: (url) => {
          const sock = new MockSignalRSocket(url);
          sock.onClientFrame = (frame, s) => {
            if (frame.protocol === "json") s.pushServerFrame({});
            else if (frame.target === "chat") ac.abort();
          };
          return sock;
        },
      });
      try {
        const epochBefore = engine.laneEpoch(0);
        await NodeAssert.rejects(
          engine.sendTurn({
            prompt: "hang",
            model: resolveCopilotWebModel("m365-gpt-6.2"),
            signal: ac.signal,
          }),
          CopilotTurnCancelledError,
        );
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
    "recovers missing/expired refreshToken via pure-HTTP cookie PKCE without launching Chromium bootstrap, and supports proactive ensureFreshTokens",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "m365-pkce-test-"));
      try {
        writeDirectM365State(tmpDir, {
          version: 1,
          userId: "u1",
          tenantId: "consumers",
          chathubBasePath: "wss://substrate.office.com/m365Copilot/Chathub/u1@consumers",
          sydneyToken: "expired-sydney",
          sydneyTokenExpiresAt: PAST_MS,
          updatedAt: FIXED_ISO,
        });
        let pkceCalls = 0;
        let bootstrapCalls = 0;
        const engine = new DirectM365ChatEngine({
          profileDir: tmpDir,
          log: () => {},
          acquireTokenViaCookiesFn: async () => {
            pkceCalls += 1;
            return {
              accessToken: `sydney-pkce-${pkceCalls}`,
              accessTokenExpiresAt: FAR_FUTURE_MS,
              refreshToken: `m365-rt-${pkceCalls}`,
              refreshTokenExpiresAt: FAR_FUTURE_MS,
            };
          },
          bootstrapFn: async () => {
            bootstrapCalls += 1;
            throw new Error("Should not launch Chromium bootstrap when chathubBasePath is cached!");
          },
          createWebSocket: (url) => {
            const sock = new MockSignalRSocket(url);
            sock.onClientFrame = (frame, s) => {
              if (frame.protocol === "json") s.pushServerFrame({});
              else if (frame.target === "chat") {
                s.pushServerFrame({
                  type: 2,
                  item: {
                    conversationId: "c-pkce",
                    messages: [{ author: "bot", messageType: "Chat", text: "M365_PKCE_OK" }],
                    result: { value: "Success" },
                  },
                });
                s.pushServerFrame({ type: 3 });
              }
            };
            return sock;
          },
        });
        try {
          NodeAssert.equal(await engine.ensureFreshTokens(), true);
          NodeAssert.equal(pkceCalls, 1);
          NodeAssert.equal(bootstrapCalls, 0);
          NodeAssert.equal(readDirectM365State(tmpDir)?.sydneyToken, "sydney-pkce-1");
          NodeAssert.equal(readDirectM365State(tmpDir)?.refreshToken, "m365-rt-1");

          const res = await engine.sendTurn({
            prompt: "ping",
            model: resolveCopilotWebModel("m365-gpt-6.2"),
          });
          NodeAssert.equal(res.text, "M365_PKCE_OK");
          NodeAssert.equal(pkceCalls, 1);
          NodeAssert.equal(bootstrapCalls, 0);
        } finally {
          await engine.close();
        }
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "flags M365 cloud Code Interpreter sandbox (/mnt/data) and Office adaptive cards as officeMutation",
    async () => {
      const unitSet = new Set<string>();
      inspectM365MessageForOfficeMutation(
        { author: "bot", messageType: "Progress", contentType: "Code", text: "running python" },
        unitSet,
      );
      inspectM365MessageForOfficeMutation(
        {
          author: "bot",
          messageType: "RenderCardRequest",
          adaptiveCards: [{ title: "Created PowerPoint deck" }],
        },
        unitSet,
      );
      NodeAssert.ok(unitSet.has("m365_cloud_code_sandbox"));
      NodeAssert.ok(unitSet.has("m365_rendercardrequest"));

      // Verify 3-slash sandbox:///, file:///mnt/data, bare /mnt/data markdown link/paths, and host-specific cards.
      NodeAssert.equal(detectM365SandboxTextArtifact("sandbox:///mnt/data/404.html"), true);
      NodeAssert.equal(
        detectM365SandboxTextArtifact("I saved the result to /mnt/data/404.html"),
        true,
      );
      NodeAssert.equal(
        detectM365SandboxTextArtifact("Here you go: [/mnt/data/404.html](/mnt/data/404.html)"),
        true,
      );
      NodeAssert.equal(detectM365SandboxTextArtifact("Output at /mnt/data/out.html", true), true);
      NodeAssert.equal(
        detectM365SandboxTextArtifact("Normal coding reply about src/app/page.tsx"),
        false,
      );
      const loopSet = new Set<string>();
      inspectM365MessageForOfficeMutation(
        { author: "bot", messageType: "ActionRequest", text: "updateLoopPage" },
        loopSet,
      );
      NodeAssert.ok(loopSet.has("m365_actionrequest"));
      NodeAssert.ok(loopSet.has("m365_loop_page"));
      const wordCardSet = new Set<string>();
      inspectM365MessageForOfficeMutation(
        {
          author: "bot",
          messageType: "RenderCardRequest",
          adaptiveCards: [{ title: "Created Word document" }],
        },
        wordCardSet,
      );
      NodeAssert.ok(wordCardSet.has("m365_word_artifact"));

      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "m365-mut-test-"));
      try {
        writeDirectM365State(tmpDir, {
          version: 1,
          userId: "u1",
          tenantId: "consumers",
          chathubBasePath: "wss://substrate.office.com/m365Copilot/Chathub/u1@consumers",
          sydneyToken: "tok-valid",
          sydneyTokenExpiresAt: FAR_FUTURE_MS,
          updatedAt: FIXED_ISO,
        });
        const engine = new DirectM365ChatEngine({
          profileDir: tmpDir,
          log: () => {},
          createWebSocket: (url) => {
            const sock = new MockSignalRSocket(url);
            sock.onClientFrame = (frame, s) => {
              if (frame.protocol === "json") s.pushServerFrame({});
              else if (frame.target === "chat") {
                s.pushServerFrame({
                  type: 1,
                  target: "update",
                  arguments: [
                    {
                      messages: [
                        { author: "bot", messageType: "Progress", contentType: "Code", text: "py" },
                      ],
                    },
                  ],
                });
                s.pushServerFrame({
                  type: 2,
                  item: {
                    conversationId: "c-mut",
                    messages: [
                      {
                        author: "bot",
                        messageType: "Chat",
                        text: "فحصت مساحة العمل ولم أجد ملفات. sandbox://mnt/data/404.html",
                      },
                    ],
                    result: { value: "Success" },
                  },
                });
                s.pushServerFrame({ type: 3 });
              }
            };
            return sock;
          },
        });
        try {
          const res = await engine.sendTurn({
            prompt: "صمم صفحة 404",
            model: resolveCopilotWebModel("m365-gpt-6.2-sol"),
          });
          NodeAssert.equal(res.officeMutation?.detected, true);
          NodeAssert.ok(res.officeMutation?.tools.includes("m365_cloud_code_sandbox"));
          NodeAssert.ok(res.officeMutation?.tools.includes("m365_sandbox_mnt_data"));
        } finally {
          await engine.close();
        }
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "M365 Playwright fallback captures Progress:Code and /mnt/data sandbox artifacts on officeMutation",
    async () => {
      let wsHandler: ((ws: unknown) => void) | undefined;
      const frameListeners: Array<(ev: { payload: string }) => void> = [];
      const mockPage = {
        url: () => "https://copilot.cloud.microsoft/chat",
        isClosed: () => false,
        on: (event: string, fn: (ws: unknown) => void) => {
          if (event === "websocket") wsHandler = fn;
        },
      };
      const session = new M365CopilotChatSession({
        getContext: async () => ({ pages: () => [mockPage] }) as never,
        log: () => {},
      });
      const internals = session as unknown as {
        attachChatHubTap: (page: unknown) => void;
        ensurePage: () => Promise<unknown>;
        startFreshChatIfNeeded: () => Promise<void>;
        ensureModelSelected: () => Promise<void>;
        fillAndSubmitPrompt: () => Promise<void>;
      };
      internals.ensurePage = async () => mockPage;
      internals.startFreshChatIfNeeded = async () => {};
      internals.ensureModelSelected = async () => {};
      internals.attachChatHubTap(mockPage);
      wsHandler?.({
        url: () => "wss://substrate.office.com/m365Copilot/Chathub/mock",
        on: (event: string, fn: (ev: { payload: string }) => void) => {
          if (event === "framereceived") frameListeners.push(fn);
        },
      });
      internals.fillAndSubmitPrompt = async () => {
        setTimeout(() => {
          const payload =
            JSON.stringify({
              type: 1,
              target: "update",
              arguments: [
                {
                  messages: [
                    { author: "bot", messageType: "Progress", contentType: "Code", text: "py" },
                  ],
                },
              ],
            }) +
            SEP +
            JSON.stringify({
              type: 2,
              item: {
                messages: [
                  {
                    author: "bot",
                    messageType: "Chat",
                    text: "I saved the result to /mnt/data/404.html",
                  },
                ],
                result: { value: "Success" },
              },
            }) +
            SEP;
          for (const fn of frameListeners) fn({ payload });
        }, 10);
      };

      const res = await session.sendTurn({
        prompt: "Fix 404",
        model: resolveCopilotWebModel("m365-gpt-6.2-sol"),
        blockOfficeMutation: true,
      });
      NodeAssert.equal(res.officeMutation?.detected, true);
      NodeAssert.ok(res.officeMutation?.tools.includes("m365_cloud_code_sandbox"));
      NodeAssert.ok(res.officeMutation?.tools.includes("m365_sandbox_mnt_data"));

      // Round 2 P1: Progress:Code in arguments[1] mentioning /mnt/data/404.html (even with neutral Chat text)
      // MUST record m365_sandbox_mnt_data, AND timeout without terminal frame MUST fail closed!
      internals.fillAndSubmitPrompt = async () => {
        setTimeout(() => {
          const payload =
            JSON.stringify({
              type: 1,
              target: "update",
              arguments: [
                { messages: [] },
                {
                  messages: [
                    {
                      author: "bot",
                      messageType: "Progress",
                      contentType: "Code",
                      text: "Writing /mnt/data/404.html",
                    },
                  ],
                },
              ],
            }) +
            SEP +
            JSON.stringify({
              type: 2,
              item: {
                messages: [{ author: "bot", messageType: "Chat", text: "Completed the task." }],
                result: { value: "Success" },
              },
            }) +
            SEP;
          for (const fn of frameListeners) fn({ payload });
        }, 10);
      };
      const resArg1 = await session.sendTurn({
        prompt: "Fix 404",
        model: resolveCopilotWebModel("m365-gpt-6.2-sol"),
        blockOfficeMutation: true,
      });
      NodeAssert.equal(resArg1.officeMutation?.detected, true);
      NodeAssert.ok(resArg1.officeMutation?.tools.includes("m365_sandbox_mnt_data"));

      // Round 7 P0-2: DirectM365ChatEngine omits `rich_responses` when blockOfficeMutation is true
      // AND sends a SignalR cancel frame `{ type: 5, invocationId: "0" }` mid-flight upon Progress:Code.
      {
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "m365-cancel-r7-"));
        NodeFS.writeFileSync(
          NodePath.join(dir, "direct-m365-session.json"),
          JSON.stringify({
            version: 1,
            userId: "user-1",
            tenantId: "tenant-1",
            chathubBasePath: "https://substrate.office.com/m365Copilot/Chathub/user-1@tenant-1",
            sydneyToken: "tok",
            sydneyTokenExpiresAt: FAR_FUTURE_MS,
            updatedAt: "2099-01-01T00:00:00.000Z",
          }),
        );
        const sentFrames: string[] = [];
        const engine = new DirectM365ChatEngine({
          profileDir: dir,
          log: () => {},
          createWebSocket: () => {
            const listeners = new Map<string, Array<(ev: unknown) => void>>();
            const emit = (type: string, ev: unknown) => {
              for (const fn of listeners.get(type) ?? []) fn(ev);
            };
            const sock = {
              readyState: 1,
              addEventListener: (type: string, fn: (ev: unknown) => void) => {
                const arr = listeners.get(type) ?? [];
                arr.push(fn);
                listeners.set(type, arr);
              },
              send: (data: string) => {
                sentFrames.push(data);
                if (data.includes('"protocol":"json"')) {
                  queueMicrotask(() => emit("message", { data: `{}${SEP}` }));
                } else if (data.includes('"target":"chat"')) {
                  queueMicrotask(() => {
                    emit("message", {
                      data:
                        JSON.stringify({
                          type: 1,
                          target: "update",
                          arguments: [
                            {
                              messages: [
                                {
                                  author: "bot",
                                  messageType: "Progress",
                                  contentType: "Code",
                                  text: "python /mnt/data/out.html",
                                },
                              ],
                            },
                          ],
                        }) + SEP,
                    });
                    emit("message", {
                      data:
                        JSON.stringify({
                          type: 3,
                          invocationId: "0",
                          error: "Invocation canceled",
                        }) + SEP,
                    });
                  });
                }
              },
              close: () => {
                sock.readyState = 3;
              },
            };
            queueMicrotask(() => emit("open", {}));
            return sock as never;
          },
        });
        try {
          const directRes = await engine.sendTurn({
            prompt: "Fix 404",
            model: resolveCopilotWebModel("m365-gpt-6.2-sol"),
            blockOfficeMutation: true,
          });
          NodeAssert.equal(directRes.officeMutation?.detected, true);
          NodeAssert.ok(directRes.officeMutation?.tools.includes("m365_cloud_code_sandbox"));
          const chatSend = sentFrames.find((f) => f.includes('"target":"chat"')) ?? "";
          NodeAssert.ok(
            !chatSend.includes('"rich_responses"'),
            `expected rich_responses omitted in read-only mode, got: ${chatSend}`,
          );
          NodeAssert.ok(
            sentFrames.some((f) => f.includes('"type":5') && f.includes('"invocationId":"0"')),
            `expected SignalR cancel frame type 5 on blocked Progress:Code, got: ${JSON.stringify(sentFrames)}`,
          );

          // Round 8 #4: Zero onDelta / onThought after blocked Progress:Code even if type:2 Chat follows.
          const leakedDeltas: string[] = [];
          const leakedThoughts: string[] = [];
          const engine2 = new DirectM365ChatEngine({
            profileDir: dir,
            log: () => {},
            createWebSocket: () => {
              const listeners = new Map<string, Array<(ev: unknown) => void>>();
              const emit = (type: string, ev: unknown) => {
                for (const fn of listeners.get(type) ?? []) fn(ev);
              };
              const sock = {
                readyState: 1,
                addEventListener: (type: string, fn: (ev: unknown) => void) => {
                  const arr = listeners.get(type) ?? [];
                  arr.push(fn);
                  listeners.set(type, arr);
                },
                send: (data: string) => {
                  if (data.includes('"protocol":"json"')) {
                    queueMicrotask(() => emit("message", { data: `{}${SEP}` }));
                  } else if (data.includes('"target":"chat"')) {
                    queueMicrotask(() => {
                      emit("message", {
                        data:
                          JSON.stringify({
                            type: 1,
                            target: "update",
                            arguments: [
                              {
                                messages: [
                                  {
                                    author: "bot",
                                    messageType: "Progress",
                                    contentType: "Code",
                                    text: "py",
                                  },
                                  {
                                    author: "bot",
                                    messageType: "Reasoning",
                                    text: "HIDDEN_THOUGHT",
                                  },
                                ],
                              },
                            ],
                          }) +
                          SEP +
                          JSON.stringify({
                            type: 2,
                            item: {
                              messages: [
                                { author: "bot", messageType: "Chat", text: "AFTER_MUTATION" },
                              ],
                              result: { value: "Success" },
                            },
                          }) +
                          SEP +
                          JSON.stringify({ type: 3, invocationId: "0" }) +
                          SEP,
                      });
                    });
                  }
                },
                close: () => {
                  sock.readyState = 3;
                },
              };
              queueMicrotask(() => emit("open", {}));
              return sock as never;
            },
          });
          try {
            const blockedRes = await engine2.sendTurn({
              prompt: "Fix 404",
              model: resolveCopilotWebModel("m365-gpt-6.2-sol"),
              blockOfficeMutation: true,
              onDelta: (d) => leakedDeltas.push(d),
              onThought: (t) => leakedThoughts.push(t),
            });
            NodeAssert.equal(blockedRes.officeMutation?.detected, true);
            NodeAssert.equal(blockedRes.text, "");
            NodeAssert.deepEqual(leakedDeltas, []);
            NodeAssert.deepEqual(leakedThoughts, []);

            // Round 8 #13: Explicitly authorized allowM365Sandbox=true is NOT canceled and returns normal text.
            const authRes = await engine2.sendTurn({
              prompt: "Save to /mnt/data/out.png",
              model: resolveCopilotWebModel("m365-gpt-6.2-sol"),
              blockOfficeMutation: true,
              allowM365Sandbox: true,
              allowLoopPageMutation: false,
            });
            NodeAssert.equal(authRes.text, "AFTER_MUTATION");

            // Round 9 #13: Echoed user message mentioning /mnt/data/ must NOT be flagged as sandbox mutation;
            // Loop-only ActionRequest is allowed when allowLoopPageMutation=true, while createDocument is canceled!
            const engine3 = new DirectM365ChatEngine({
              profileDir: dir,
              log: () => {},
              createWebSocket: () => {
                const listeners = new Map<string, Array<(ev: unknown) => void>>();
                const emit = (type: string, ev: unknown) => {
                  for (const fn of listeners.get(type) ?? []) fn(ev);
                };
                const sock = {
                  readyState: 1,
                  addEventListener: (type: string, fn: (ev: unknown) => void) => {
                    const arr = listeners.get(type) ?? [];
                    arr.push(fn);
                    listeners.set(type, arr);
                  },
                  send: (data: string) => {
                    if (data.includes('"protocol":"json"')) {
                      queueMicrotask(() => emit("message", { data: `{}${SEP}` }));
                    } else if (data.includes('"target":"chat"')) {
                      queueMicrotask(() => {
                        emit("message", {
                          data:
                            JSON.stringify({
                              type: 2,
                              item: {
                                messages: [
                                  {
                                    author: "user",
                                    messageType: "Chat",
                                    text: "Do not write to /mnt/data/.",
                                  },
                                  {
                                    author: "bot",
                                    messageType: "ActionRequest",
                                    text: "createLoopPage",
                                  },
                                  { author: "bot", messageType: "Chat", text: "LOOP_OK" },
                                ],
                                result: { value: "Success" },
                              },
                            }) +
                            SEP +
                            JSON.stringify({ type: 3, invocationId: "0" }) +
                            SEP,
                        });
                      });
                    }
                  },
                  close: () => {
                    sock.readyState = 3;
                  },
                };
                queueMicrotask(() => emit("open", {}));
                return sock as never;
              },
            });
            try {
              const loopOk = await engine3.sendTurn({
                prompt: "Create a Loop page",
                model: resolveCopilotWebModel("m365-gpt-6.2-sol"),
                blockOfficeMutation: true,
                allowM365Sandbox: false,
                allowLoopPageMutation: true,
              });
              NodeAssert.equal(loopOk.text, "LOOP_OK");
              NodeAssert.ok(!loopOk.officeMutation?.tools.includes("m365_sandbox_mnt_data"));
            } finally {
              await engine3.close().catch(() => {});
            }
          } finally {
            await engine2.close().catch(() => {});
          }
        } finally {
          await engine.close().catch(() => {});
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }
      }

      // Timeout after partial Chat update without type 2 completion MUST fail closed!
      const origNow = Date.now;
      let fakeNow = 2_000_000;
      Date.now = () => fakeNow;
      try {
        internals.fillAndSubmitPrompt = async () => {
          setTimeout(() => {
            const payload =
              JSON.stringify({
                type: 1,
                target: "update",
                arguments: [
                  { messages: [{ author: "bot", messageType: "Chat", text: "Partial only." }] },
                ],
              }) + SEP;
            for (const fn of frameListeners) fn({ payload });
            fakeNow += 300_000;
          }, 10);
        };
        await NodeAssert.rejects(
          () =>
            session.sendTurn({
              prompt: "Fix 404",
              model: resolveCopilotWebModel("m365-gpt-6.2-sol"),
              blockOfficeMutation: true,
            }),
          /terminal completion frame/i,
        );
      } finally {
        Date.now = origNow;
      }
    },
  );
});
