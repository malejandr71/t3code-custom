// oxlint-disable effecttsgo/node-builtin-import -- Regression tests for AugLoop WacOAuth client ID (243c63a3), in-place /files 403 recovery, and shared-WS isolation.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { CopilotTransientError } from "./browserEngine.ts";
import {
  DirectAugLoopEngine,
  readDirectSessionState,
  SeedExpiredError,
  writeDirectSessionState,
  type DirectAugLoopLaneSeed,
  type DirectAugLoopSocketLike,
} from "./directAugLoopEngine.ts";
import { DirectWordAugLoopEngine } from "./directWordAugLoopEngine.ts";
import { resolveCopilotWebModel } from "./modelCatalog.ts";
import {
  AUGLOOP_WAC_CLIENT_ID,
  AUGLOOP_WAC_ORIGIN,
  AUGLOOP_WAC_REDIRECT_URI,
} from "./oauthCookieAuth.ts";
import { resolveWordCopilotModel } from "./wordModelCatalog.ts";

const FAR_FUTURE_MS = 4_102_444_800_000;
const FIXED_ISO = "2026-01-01T00:00:00.000Z";
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

type SocketEvent = {
  readonly data?: unknown;
  readonly error?: unknown;
  readonly message?: string;
  readonly code?: number;
  readonly reason?: string;
};

class MockSocket implements DirectAugLoopSocketLike {
  readyState = 0;
  closedCount = 0;
  readonly sentJson: Array<Record<string, unknown>> = [];
  private readonly listeners = new Map<
    string,
    Array<{ fn: (ev: SocketEvent) => void; once: boolean }>
  >();
  onClientFrame: ((frame: Record<string, unknown>, socket: MockSocket) => void) | undefined;

  constructor() {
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

  pushServerJson(obj: Record<string, unknown>): void {
    this.emit("message", { data: JSON.stringify(obj) });
  }

  send(data: string): void {
    if (data === "~") return;
    const parsed = JSON.parse(data) as Record<string, unknown>;
    this.sentJson.push(parsed);
    this.onClientFrame?.(parsed, this);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.closedCount += 1;
    this.readyState = 3;
    this.emit("close", { code: 1000, reason: "closed" });
  }
}

function writeFakeStorageCookies(dir: string, extraOrigins: unknown[] = []): void {
  NodeFS.writeFileSync(
    NodePath.join(dir, "storage-state.json"),
    JSON.stringify({
      cookies: [
        {
          name: "MSPAuth",
          value: "cookie-val",
          domain: ".login.live.com",
          path: "/",
          expires: Math.floor(FAR_FUTURE_MS / 1_000),
        },
      ],
      origins: extraOrigins,
    }),
  );
}

function makePptSeed(): DirectAugLoopLaneSeed {
  return {
    sessionKey: "ppt-sess-1",
    sliceUrl: "wss://mock-slice.augloop.svc.cloud.microsoft/v2/?x-origin=ORIG",
    origin: "ORIG",
    anonymousToken: "anon-jwt",
    anonymousTokenExpiresAt: FAR_FUTURE_MS,
    partData: [{ key: "123;10;20;8", name: "ppt/presentation.xml" }],
    fileUrl: "https://d.docs.live.net/03000D37AD2B1539/Test.pptx",
    seededAt: FIXED_ISO,
  };
}

NodeTest.describe("AugLoop WacOAuth image upload auth & shared-WS isolation", () => {
  NodeTest.it(
    "uses the Office Online WacOAuth client ID (243c63a3), not the shell SPA (2821b473)",
    () => {
      NodeAssert.equal(AUGLOOP_WAC_CLIENT_ID, "243c63a3-247d-41c5-9d83-7788c43f1c43");
      NodeAssert.equal(AUGLOOP_WAC_REDIRECT_URI, "https://oauth.officeapps.live.com/oa/OAuth.html");
      NodeAssert.equal(AUGLOOP_WAC_ORIGIN, "https://oauth.officeapps.live.com");
    },
  );

  NodeTest.it(
    "Word: recovers HTTP 403 image upload in-place without closing shared WS or interrupting an active sibling lane",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "word-img-403-ok-"));
      try {
        writeDirectSessionState(tmpDir, {
          version: 1,
          refreshToken: "old-shell-rt",
          augToken: "old-shell-aug-token",
          augTokenExpiresAt: FAR_FUTURE_MS,
          lanes: {},
          updatedAt: FIXED_ISO,
        });
        writeFakeStorageCookies(tmpDir);

        const sockets: MockSocket[] = [];
        let releaseLane0!: () => void;
        let lane0InFlight!: () => void;
        const lane0Started = new Promise<void>((r) => {
          lane0InFlight = r;
        });
        const lane0Gate = new Promise<void>((r) => {
          releaseLane0 = r;
        });

        let uploadAttempts = 0;
        let refreshCalls = 0;
        let cookieCalls = 0;

        const engine = new DirectWordAugLoopEngine({
          profileDir: tmpDir,
          maxLanes: 4,
          log: () => {},
          createWebSocket: () => {
            const sock = new MockSocket();
            sockets.push(sock);
            sock.onClientFrame = (frame, s) => {
              const t = (frame.H_ as { T_?: string } | undefined)?.T_;
              if (t === "AugLoop_Session_Protocol_SessionInitMessage") {
                queueMicrotask(() =>
                  s.pushServerJson({
                    H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                    sessionKey: "word-sess",
                    sliceUrl: "wss://mock-word.augloop.svc.cloud.microsoft/v2/",
                    origin: "ORIG",
                  }),
                );
                return;
              }
              if (t === "AugLoop_Session_Protocol_TokenProvisionMessage") {
                queueMicrotask(() =>
                  s.pushServerJson({
                    H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" },
                  }),
                );
                return;
              }
              if (t === "AugLoop_Session_Protocol_SyncMessage") {
                const body = (
                  frame.ops as Array<{
                    items?: Array<{
                      body?: { requestId?: string; content?: { query?: string } };
                    }>;
                  }>
                )?.[0]?.items?.[0]?.body;
                const reqId = body?.requestId;
                const query = body?.content?.query ?? "";
                if (!reqId) return;
                if (query.includes("LANE0")) {
                  lane0InFlight();
                  void lane0Gate.then(() => {
                    s.pushServerJson({
                      annotationType: "AugLoop_OfficeAgent_OfficeAgentAnnotation",
                      ops: [
                        {
                          items: [
                            {
                              body: {
                                requestId: reqId,
                                conversationId: "conv-0",
                                content: {
                                  messageType: "Chat",
                                  status: "completed",
                                  text: "LANE0_DONE",
                                },
                              },
                            },
                          ],
                        },
                      ],
                    });
                  });
                } else {
                  queueMicrotask(() => {
                    s.pushServerJson({
                      annotationType: "AugLoop_OfficeAgent_OfficeAgentAnnotation",
                      ops: [
                        {
                          items: [
                            {
                              body: {
                                requestId: reqId,
                                conversationId: "conv-1",
                                content: {
                                  messageType: "Chat",
                                  status: "completed",
                                  text: "IMAGE_OK",
                                },
                              },
                            },
                          ],
                        },
                      ],
                    });
                  });
                }
              }
            };
            return sock;
          },
          refreshTokenFn: async () => {
            refreshCalls += 1;
            throw new SeedExpiredError("invalid_grant (old 2821b473 rt)");
          },
          acquireTokenViaCookiesFn: async () => {
            cookieCalls += 1;
            return {
              accessToken: "fresh-wac-243c63a3-token",
              accessTokenExpiresAt: FAR_FUTURE_MS,
              refreshToken: "fresh-wac-243c63a3-rt",
              refreshTokenExpiresAt: FAR_FUTURE_MS,
            };
          },
          uploadImageFn: async (p) => {
            uploadAttempts += 1;
            if (p.augToken !== "fresh-wac-243c63a3-token") {
              throw new SeedExpiredError("Direct AugLoop image upload rejected with HTTP 403:");
            }
            return { fileId: p.fileKey, fileKey: p.fileKey, fileName: p.fileName };
          },
        });

        const model = resolveWordCopilotModel("claude-opus-5.5");
        const lane0Promise = engine.sendTurn({
          lane: 0,
          model,
          prompt: "LANE0 active stream",
          newConversation: true,
        });
        await lane0Started;

        const lane1Result = await engine.sendTurn({
          lane: 1,
          model,
          prompt: "Describe screenshot",
          newConversation: true,
          images: [{ mimeType: "image/png", data: TINY_PNG }],
        });

        releaseLane0();
        const lane0Result = await lane0Promise;

        NodeAssert.equal(lane1Result.text, "IMAGE_OK");
        NodeAssert.equal(lane0Result.text, "LANE0_DONE");
        NodeAssert.equal(sockets.length, 1, "must stay on the single shared WS");
        NodeAssert.equal(sockets[0]!.closedCount, 0, "must never close healthy shared WS");
        NodeAssert.equal(uploadAttempts, 2);
        NodeAssert.equal(refreshCalls, 1);
        NodeAssert.equal(cookieCalls, 1);

        const persisted = readDirectSessionState(tmpDir);
        NodeAssert.equal(persisted?.augToken, "fresh-wac-243c63a3-token");
        NodeAssert.equal(persisted?.refreshToken, "fresh-wac-243c63a3-rt");
        NodeAssert.equal(persisted?.augTokenClientId, AUGLOOP_WAC_CLIENT_ID);

        await engine.close();
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "Word: persistent /files HTTP 403 fails only that lane and NEVER tears down shared WS with active sibling lanes",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "word-img-403-iso-"));
      try {
        writeDirectSessionState(tmpDir, {
          version: 1,
          refreshToken: "wac-rt",
          augToken: "wac-tok-1",
          augTokenExpiresAt: FAR_FUTURE_MS,
          augTokenClientId: AUGLOOP_WAC_CLIENT_ID,
          lanes: {},
          updatedAt: FIXED_ISO,
        });

        const sockets: MockSocket[] = [];
        let releaseLane0!: () => void;
        let lane0InFlight!: () => void;
        const lane0Started = new Promise<void>((r) => {
          lane0InFlight = r;
        });
        const lane0Gate = new Promise<void>((r) => {
          releaseLane0 = r;
        });

        const engine = new DirectWordAugLoopEngine({
          profileDir: tmpDir,
          maxLanes: 4,
          log: () => {},
          createWebSocket: () => {
            const sock = new MockSocket();
            sockets.push(sock);
            sock.onClientFrame = (frame, s) => {
              const t = (frame.H_ as { T_?: string } | undefined)?.T_;
              if (t === "AugLoop_Session_Protocol_SessionInitMessage") {
                queueMicrotask(() =>
                  s.pushServerJson({
                    H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                    sessionKey: "word-sess",
                    sliceUrl: "wss://mock-word.augloop.svc.cloud.microsoft/v2/",
                    origin: "ORIG",
                  }),
                );
                return;
              }
              if (t === "AugLoop_Session_Protocol_TokenProvisionMessage") {
                queueMicrotask(() =>
                  s.pushServerJson({
                    H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" },
                  }),
                );
                return;
              }
              if (t === "AugLoop_Session_Protocol_SyncMessage") {
                const body = (
                  frame.ops as Array<{ items?: Array<{ body?: { requestId?: string } }> }>
                )?.[0]?.items?.[0]?.body;
                if (!body?.requestId) return;
                lane0InFlight();
                void lane0Gate.then(() => {
                  s.pushServerJson({
                    annotationType: "AugLoop_OfficeAgent_OfficeAgentAnnotation",
                    ops: [
                      {
                        items: [
                          {
                            body: {
                              requestId: body.requestId,
                              conversationId: "conv-0",
                              content: {
                                messageType: "Chat",
                                status: "completed",
                                text: "LANE0_SURVIVED",
                              },
                            },
                          },
                        ],
                      },
                    ],
                  });
                });
              }
            };
            return sock;
          },
          refreshTokenFn: async () => ({
            accessToken: "wac-tok-2",
            accessTokenExpiresAt: FAR_FUTURE_MS,
            refreshToken: "wac-rt-2",
            refreshTokenExpiresAt: FAR_FUTURE_MS,
          }),
          uploadImageFn: async () => {
            throw new SeedExpiredError("Direct AugLoop image upload rejected with HTTP 403:");
          },
        });

        const model = resolveWordCopilotModel("claude-opus-5.5");
        const lane0Promise = engine.sendTurn({
          lane: 0,
          model,
          prompt: "keep running",
          newConversation: true,
        });
        await lane0Started;

        await NodeAssert.rejects(
          () =>
            engine.sendTurn({
              lane: 1,
              model,
              prompt: "broken image",
              newConversation: true,
              images: [{ mimeType: "image/png", data: TINY_PNG }],
            }),
          (err: unknown) => err instanceof CopilotTransientError && /HTTP 403/.test(err.message),
        );

        releaseLane0();
        const lane0Result = await lane0Promise;
        NodeAssert.equal(lane0Result.text, "LANE0_SURVIVED");
        NodeAssert.equal(sockets.length, 1);
        NodeAssert.equal(sockets[0]!.closedCount, 0);

        await engine.close();
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "Word: ensureFreshTokens proactively upgrades legacy (pre-243c63a3) persisted tokens and ignores 2821b473 storage-state refresh tokens",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "word-legacy-upgrade-"));
      try {
        writeDirectSessionState(tmpDir, {
          version: 1,
          augToken: "legacy-2821b473-token",
          augTokenExpiresAt: FAR_FUTURE_MS,
          lanes: {},
          updatedAt: FIXED_ISO,
        });
        writeFakeStorageCookies(tmpDir, [
          {
            origin: "https://powerpoint.cloud.microsoft",
            localStorage: [
              {
                name: "msal.3|rt",
                value: JSON.stringify({
                  credentialType: "RefreshToken",
                  clientId: "2821b473-fe24-4c86-ba16-62834d6e80c3",
                  secret: "incompatible-shell-rt",
                  expiresOn: Math.floor(FAR_FUTURE_MS / 1_000),
                }),
              },
            ],
          },
        ]);

        let refreshCalls = 0;
        let cookieCalls = 0;
        const engine = new DirectWordAugLoopEngine({
          profileDir: tmpDir,
          log: () => {},
          refreshTokenFn: async () => {
            refreshCalls += 1;
            throw new Error("should not call refreshTokenFn with incompatible 2821b473 rt");
          },
          acquireTokenViaCookiesFn: async () => {
            cookieCalls += 1;
            return {
              accessToken: "upgraded-wac-token",
              accessTokenExpiresAt: FAR_FUTURE_MS,
              refreshToken: "upgraded-wac-rt",
              refreshTokenExpiresAt: FAR_FUTURE_MS,
            };
          },
        });

        NodeAssert.equal(await engine.ensureFreshTokens(), true);
        NodeAssert.equal(refreshCalls, 0);
        NodeAssert.equal(cookieCalls, 1);
        NodeAssert.equal(readDirectSessionState(tmpDir)?.augTokenClientId, AUGLOOP_WAC_CLIENT_ID);
        // Second call sees upgraded augTokenClientId and stays quiet.
        NodeAssert.equal(await engine.ensureFreshTokens(), false);
        NodeAssert.equal(cookieCalls, 1);

        await engine.close();
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "PowerPoint: recovers HTTP 403 image upload via pure-HTTP token refresh without triggering a 60s Chromium re-seed",
    async () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ppt-img-403-ok-"));
      try {
        NodeFS.writeFileSync(
          NodePath.join(tmpDir, "session_state.json"),
          JSON.stringify({
            logged_in: true,
            email: "test@example.com",
            deckUrl: "https://powerpoint.cloud.microsoft/open/onedrive?docId=mock",
            updatedAt: FIXED_ISO,
          }),
        );
        writeDirectSessionState(tmpDir, {
          version: 1,
          refreshToken: "old-shell-rt",
          augToken: "old-shell-token",
          augTokenExpiresAt: FAR_FUTURE_MS,
          lanes: { "0": makePptSeed() },
          updatedAt: FIXED_ISO,
        });
        writeFakeStorageCookies(tmpDir);

        let seedCalls = 0;
        let uploadCalls = 0;
        let cookieCalls = 0;

        const engine = new DirectAugLoopEngine({
          profileDir: tmpDir,
          log: () => {},
          createWebSocket: () => {
            const sock = new MockSocket();
            sock.onClientFrame = (frame, s) => {
              const t = (frame.H_ as { T_?: string } | undefined)?.T_;
              if (t === "AugLoop_Powerpoint_Session_Protocol_PowerPointSessionInitMessage") {
                queueMicrotask(() =>
                  s.pushServerJson({
                    H_: { T_: "AugLoop_Session_Protocol_SessionInitResponse" },
                    messageId: "s1",
                    sessionKey: frame.sessionKey,
                    sliceUrl: "wss://mock-slice.augloop.svc.cloud.microsoft/v2/?x-origin=ORIG",
                  }),
                );
              } else if (t === "AugLoop_Session_Protocol_TokenProvisionMessage") {
                queueMicrotask(() =>
                  s.pushServerJson({
                    H_: { T_: "AugLoop_Session_Protocol_TokenProvisionResponse" },
                    messageId: "s2",
                  }),
                );
              } else if (t === "AugLoop_Session_Protocol_SyncMessage") {
                const body = (
                  frame.ops as Array<{ items?: Array<{ body?: { queryId?: string } }> }>
                )?.[0]?.items?.[0]?.body;
                if (!body?.queryId) return;
                queueMicrotask(() => {
                  s.pushServerJson({
                    annotationType:
                      "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
                    ops: [
                      {
                        items: [
                          {
                            body: {
                              queryId: body.queryId,
                              responseStatus: "Completed",
                              finalResponse: {
                                assistantResponse: "PPT_IMAGE_OK",
                                responseId: "resp-1",
                                agentTelemetry: {
                                  agentModelTypeUsed: "Opus55Med",
                                  resolvedModelConfig: { effort: "high" },
                                },
                              },
                            },
                          },
                        ],
                      },
                    ],
                  });
                });
              }
            };
            return sock;
          },
          seedLaneFn: async () => {
            seedCalls += 1;
            throw new Error(
              "should not invoke Chromium seedLaneFn when pure-HTTP refresh fixes 403",
            );
          },
          refreshTokenFn: async () => {
            throw new SeedExpiredError("invalid_grant");
          },
          acquireTokenViaCookiesFn: async () => {
            cookieCalls += 1;
            return {
              accessToken: "fresh-wac-ppt-token",
              accessTokenExpiresAt: FAR_FUTURE_MS,
              refreshToken: "fresh-wac-ppt-rt",
              refreshTokenExpiresAt: FAR_FUTURE_MS,
            };
          },
          uploadImageFn: async (p) => {
            uploadCalls += 1;
            if (p.augToken !== "fresh-wac-ppt-token") {
              throw new SeedExpiredError("Direct AugLoop image upload rejected with HTTP 403:");
            }
            return { fileId: p.fileKey, fileKey: p.fileKey, fileName: p.fileName };
          },
        });

        const res = await engine.sendTurn({
          lane: 0,
          model: resolveCopilotWebModel("claude-opus-5.5"),
          prompt: "Inspect screenshot",
          effort: "high",
          newConversation: true,
          images: [{ mimeType: "image/png", data: TINY_PNG }],
        });

        NodeAssert.equal(res.text, "PPT_IMAGE_OK");
        NodeAssert.equal(seedCalls, 0);
        NodeAssert.equal(cookieCalls, 1);
        NodeAssert.equal(uploadCalls, 2);
        NodeAssert.equal(readDirectSessionState(tmpDir)?.augTokenClientId, AUGLOOP_WAC_CLIENT_ID);

        await engine.close();
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );
});
