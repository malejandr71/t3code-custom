// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Standalone CLI for the Copilot Web multi-protocol API bridge.
/** Commands: serve (start the bridge), catalog (print Codex `model_catalog_json`), signin, logout, status. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expandHome } from "../chatgptWeb/browserEngine.ts";
import {
  buildCopilotCodexModelCatalog,
  buildM365CodexModelCatalog,
  buildWordCodexModelCatalog,
  startCopilotApiBridge,
} from "./apiBridge.ts";
import { WORD_COPILOT_MODELS } from "./wordModelCatalog.ts";
import {
  CopilotWebBrowserEngine,
  DEFAULT_COPILOT_PROFILE_DIR,
  readCopilotSessionState,
  resolveCopilotModelCatalog,
} from "./browserEngine.ts";
import { readDirectSessionState } from "./directAugLoopEngine.ts";
import { readDirectM365State } from "./directM365ChatEngine.ts";
import { hasStorageStateCookies } from "./oauthCookieAuth.ts";

function flag(args: ReadonlyArray<string>, name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}

function hasFlag(args: ReadonlyArray<string>, name: string): boolean {
  return args.includes(`--${name}`);
}

function defaultProfileDir(): string {
  const configured = process.env.COPILOT_WEB_PROFILE_DIR?.trim();
  if (configured) return expandHome(configured);
  const homeDir = process.env.COPILOT_WEB_HOME?.trim();
  if (homeDir) return NodePath.join(expandHome(homeDir), "default");
  return DEFAULT_COPILOT_PROFILE_DIR;
}

export async function runCopilotWebBridgeCli(args: ReadonlyArray<string>): Promise<void> {
  const command = args[0] ?? "serve";
  const profileDir = expandHome(flag(args, "profile") ?? defaultProfileDir());
  const browserPath = flag(args, "browser") ?? process.env.COPILOT_WEB_BROWSER_PATH?.trim();

  if (command === "catalog") {
    process.stdout.write(`${JSON.stringify(buildCopilotCodexModelCatalog(profileDir), null, 2)}\n`);
    return;
  }

  if (command === "m365-catalog") {
    process.stdout.write(`${JSON.stringify(buildM365CodexModelCatalog(), null, 2)}\n`);
    return;
  }

  if (command === "word-catalog") {
    process.stdout.write(`${JSON.stringify(buildWordCodexModelCatalog(), null, 2)}\n`);
    return;
  }

  if (command === "status") {
    const state = readCopilotSessionState(profileDir);
    const direct = readDirectSessionState(profileDir);
    const directM365 = readDirectM365State(profileDir);
    const catalog = resolveCopilotModelCatalog(profileDir);
    const now = Date.now();
    process.stdout.write(
      `${JSON.stringify(
        {
          profileDir,
          loggedIn: Boolean(state?.logged_in),
          email: state?.email ?? null,
          deckUrl: state?.deckUrl ?? null,
          updatedAt: state?.updatedAt ?? null,
          directApi: !["0", "false"].includes(
            (process.env.COPILOT_WEB_DIRECT_API ?? "").trim().toLowerCase(),
          ),
          hasStorageCookies: hasStorageStateCookies(
            NodePath.join(profileDir, "storage-state.json"),
          ),
          directSession: {
            seededLanes: direct
              ? Object.values(direct.lanes).filter((l) => l.anonymousTokenExpiresAt > now).length
              : 0,
            hasRefreshToken: Boolean(direct?.refreshToken),
            augTokenExpiresAt: direct?.augTokenExpiresAt
              ? new Date(direct.augTokenExpiresAt).toISOString()
              : null,
            refreshTokenExpiresAt: direct?.refreshTokenExpiresAt
              ? new Date(direct.refreshTokenExpiresAt).toISOString()
              : null,
          },
          directM365Session: {
            ready: Boolean(directM365?.chathubBasePath),
            hasRefreshToken: Boolean(directM365?.refreshToken),
            sydneyTokenExpiresAt: directM365?.sydneyTokenExpiresAt
              ? new Date(directM365.sydneyTokenExpiresAt).toISOString()
              : null,
            refreshTokenExpiresAt: directM365?.refreshTokenExpiresAt
              ? new Date(directM365.refreshTokenExpiresAt).toISOString()
              : null,
          },
          models: catalog.map((m) => ({ id: m.id, slug: m.slug, displayName: m.displayName })),
          wordModels: WORD_COPILOT_MODELS.map((m) => ({
            id: m.id,
            slug: m.slug,
            displayName: m.displayName,
          })),
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  if (command === "signin") {
    const engine = new CopilotWebBrowserEngine({
      profileDir,
      ...(browserPath ? { browserPath } : {}),
    });
    const state = await engine.signInInteractive({
      fresh: hasFlag(args, "fresh"),
      onProgress: (msg) => process.stderr.write(`[copilot-web] ${msg}\n`),
    });
    await engine.close();
    process.stderr.write(
      `[copilot-web] Sign-in complete (${state.email ?? "signed in"}, deck: ${state.deckUrl ? "ready" : "home"}).\n`,
    );
    return;
  }

  if (command === "logout") {
    const engine = new CopilotWebBrowserEngine({
      profileDir,
      ...(browserPath ? { browserPath } : {}),
    });
    await engine.logout();
    process.stderr.write(`[copilot-web] Signed out of ${profileDir}.\n`);
    return;
  }

  if (command !== "serve") {
    throw new Error(`Unknown Copilot Web bridge command: ${command}`);
  }

  const port = Number(flag(args, "port") ?? process.env.COPILOT_WEB_BRIDGE_PORT ?? 18791);
  const idleMinutes = Number(
    flag(args, "idle-exit-minutes") ?? process.env.COPILOT_WEB_BRIDGE_IDLE_MINUTES ?? 0,
  );
  const allowEditingEnv = (process.env.COPILOT_WEB_ALLOW_EDITING ?? "").trim().toLowerCase();
  const bridge = await startCopilotApiBridge({
    port,
    profileDir,
    ...(browserPath ? { browserPath } : {}),
    ...(process.env.COPILOT_WEB_DECK_URL ? { deckUrl: process.env.COPILOT_WEB_DECK_URL } : {}),
    ...(process.env.COPILOT_WEB_BRIDGE_TOKEN
      ? { token: process.env.COPILOT_WEB_BRIDGE_TOKEN }
      : {}),
    ...(allowEditingEnv
      ? { allowEditingByDefault: !["0", "false"].includes(allowEditingEnv) }
      : {}),
    idleExitMs: Math.max(0, idleMinutes) * 60_000,
  });

  let shuttingDown = false;
  const drainMs = Number(process.env.COPILOT_WEB_DRAIN_MS ?? 60_000);
  const shutdown = () => {
    if (shuttingDown) {
      // Second signal forces immediate exit.
      process.exit(0);
    }
    shuttingDown = true;
    void bridge
      .close({ drainMs: Number.isFinite(drainMs) && drainMs > 0 ? drainMs : 0 })
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return NodeFS.realpathSync(entry) === NodeFS.realpathSync(new URL(import.meta.url).pathname);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCopilotWebBridgeCli(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exit(1);
  });
}
