// oxlint-disable effecttsgo/node-builtin-import -- Standalone CLI for the ChatGPT Web Responses bridge.
/**
 * `bridgeMain.ts serve`   start the local Responses API bridge (used by the codex-chatgpt-web launcher)
 * `bridgeMain.ts catalog` print the Codex `model_catalog_json` document for the Web models
 * `bridgeMain.ts signin`  open a visible browser to sign in to ChatGPT for the bridge profile
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ChatGptWebBrowserEngine, expandHome } from "./browserEngine.ts";
import { buildCodexModelCatalog, startResponsesBridge } from "./responsesBridge.ts";

function flag(args: ReadonlyArray<string>, name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}

function defaultProfileDir(): string {
  const configured = process.env.CHATGPT_WEB_PROFILE_DIR?.trim();
  if (configured) return expandHome(configured);
  // Reuse the profile the ChatGPT Web provider already signed in with.
  const root = NodePath.join(NodeOS.homedir(), ".t3", "chatgpt-web");
  for (const candidate of ["chatgptWeb", "default"]) {
    const dir = NodePath.join(root, candidate);
    if (NodeFS.existsSync(NodePath.join(dir, "session_state.json"))) return dir;
  }
  return NodePath.join(root, "chatgptWeb");
}

export async function runChatGptWebBridgeCli(args: ReadonlyArray<string>): Promise<void> {
  const command = args[0] ?? "serve";
  const profileDir = expandHome(flag(args, "profile") ?? defaultProfileDir());
  const browserPath = flag(args, "browser") ?? process.env.CHATGPT_WEB_BROWSER_PATH?.trim();

  if (command === "catalog") {
    process.stdout.write(`${JSON.stringify(buildCodexModelCatalog(), null, 2)}\n`);
    return;
  }

  if (command === "signin") {
    const engine = new ChatGptWebBrowserEngine({
      profileDir,
      ...(browserPath ? { browserPath } : {}),
    });
    process.stderr.write(`Opening ChatGPT sign-in for profile ${profileDir}...\n`);
    await engine.signInInteractive({});
    await engine.close();
    process.stderr.write("ChatGPT Web sign-in finished.\n");
    return;
  }

  if (command !== "serve") throw new Error(`Unknown bridge command: ${command}`);
  const port = Number(flag(args, "port") ?? process.env.CHATGPT_WEB_BRIDGE_PORT ?? 18790);
  const idleMinutes = Number(
    flag(args, "idle-exit-minutes") ?? process.env.CHATGPT_WEB_BRIDGE_IDLE_MINUTES ?? 0,
  );
  const bridge = await startResponsesBridge({
    port,
    profileDir,
    ...(browserPath ? { browserPath } : {}),
    useTemporaryChats: ["1", "true"].includes(process.env.CHATGPT_WEB_USE_TEMP_CHATS ?? ""),
    ...(process.env.CHATGPT_WEB_BRIDGE_TOKEN
      ? { token: process.env.CHATGPT_WEB_BRIDGE_TOKEN }
      : {}),
    idleExitMs: Math.max(0, idleMinutes) * 60_000,
  });
  const shutdown = () => {
    void bridge.close().finally(() => process.exit(0));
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
  runChatGptWebBridgeCli(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exit(1);
  });
}
