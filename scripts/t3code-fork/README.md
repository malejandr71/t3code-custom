# T3 Code Custom Fork

Personal fork of [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) maintained on branch `custom`, with automatic rebasing and AppImage repacking on upstream updates.

## Included Customizations

1. **Plugins, Full Plugin Store, Skills, MCPs & Create Plugin** — Codex, ChatGPT, Claude Code, and Claude Desktop plugins, skills, and MCP servers integrated into Settings and Composer.
2. **Built-in OpenCode 2, ZCode (Z.AI), Google Gemini Web (AGX) & Google Flow Providers** — First-class `opencode2`, `zcode` (with live ZCode Lite quota via `t3-zcode-quota`), `googleGemini` (multi-account Google Gemini Web via [`malejandr71/agx`](https://github.com/malejandr71/agx/tree/custom) (fork of `xsser/agx`) with per-account isolation, official Google logo, built-in browser sign-in, and real per-model Gemini 4 effort levels), and `googleFlow` (multi-account Google Flow provider with Nano Banana 3, Gemini Omni 1.2 Flash, Veo 3.1, and Imagen 4).
3. **All-Providers & Multi-Account Usage Limits** — Shows every enabled provider and every connected account separately with live quota windows (Claude, OpenCode, OpenCode 2, ZCode, Kimi Code, and managed Codex).
4. **Kimi Code ACP Plan Mode Fix** — Treats `"Already in plan mode"` responses idempotently during `session/set_config_option` and `session/set_mode`.
5. **One-Click MCP OAuth Sign-In** — Auto-opens the browser, auto-detects localhost OAuth completion, and allows verifying completion without pasting a callback URL.
6. **Built-in Google Colab CLI Plugin, Skill & App-Level MCP Server (`colab-cli`)** — Automatically provisions the local `colab-cli` plugin, `colab-operator` skill, and zero-dependency `app:colab-cli` stdio MCP server across all T3 Code providers (`PluginHttp` / `PluginService` bootstrap).
7. **Built-in Google Flow Director Plugin, Skill & App-Level MCP Server (`google-flow`)** — Automatically provisions the local `google-flow` plugin, `google-flow-director` skill, `gflow_acp.py` ACP bridge, and `app:google-flow` stdio MCP server with multi-account credit rotation, Nano Banana 3 + Gemini Omni 1.2 Flash generation, ffmpeg contact-sheet visual QA, and local video editing.

## ChatGPT Web inside real Codex, Gemini Web inside real Antigravity

Both web providers run inside the vendor's own agent harness, so every tool, skill, MCP server, plugin, subagent and approval works exactly as in Codex or Antigravity. Only the model calls go to the web session.

- **ChatGPT Web**: T3 instance `chatgpt_web_codex` (driver `codex`, setup `existing`, binary `~/.t3/chatgpt-web/bin/codex-chatgpt-web`). The launcher [`chatgpt-web/codex-chatgpt-web`](chatgpt-web/codex-chatgpt-web) starts the local Responses bridge (`apps/server/src/provider/chatgptWeb/bridgeMain.ts`, port 18790) and runs the managed Codex CLI with `model_provider=chatgpt_web` and the Web model catalog, passed as `-c` overrides so `~/.codex/config.toml` is untouched. Requests go to your ChatGPT plan through the signed-in browser profile, never to the Codex API, so they use no Codex quota.
  - `codex-chatgpt-web --signin` signs in; `--bridge-status` / `--bridge-start` / `--bridge-stop` manage the bridge; logs are in `~/.t3/chatgpt-web/bridge.log`; `CHATGPT_WEB_BRIDGE_DEBUG=1` saves the last request and prompt.
- **Gemini Web**: T3 instances `gemini_web_<account>` (driver `antigravity`). The real `agy acp` runs; its model calls go to the account's local AGX gateway (`agx-gateway@<slot>.service`, which signs in to gemini.google.com with that account's browser session). The only instance setting is `AGX_HOME=~/.config/agx-google-<slot>`; the driver reads the gateway's port and local key from that account, so there is no API key, Vertex or Google Cloud field to fill (they are hidden for these instances). [`GeminiWebModels.ts`](../../apps/server/src/provider/Drivers/GeminiWebModels.ts) shows the account's real Web models (Auto / Helium / Neon, only the ones Gemini lists for it) with the thinking levels Gemini offers each one (Helium and Neon: Low / Medium / High; Auto: none), and [`GeminiWebAuth.ts`](../../apps/server/src/provider/Drivers/GeminiWebAuth.ts) replaces Antigravity's sign-in with **Sign in with Google**, which opens the account's own browser window (`agx_acp.py --sign-in`, or `--sign-in --fresh` to pick another account) and imports the Gemini Web session. [`agx/agx-model-tier-fallback.patch`](agx/agx-model-tier-fallback.patch) routes each Antigravity model ID to the matching Web model. These AGX changes live on the `custom` branch of the AGX fork, [malejandr71/agx](https://github.com/malejandr71/agx/tree/custom); install from there (`git clone -b custom https://github.com/malejandr71/agx ~/.local/opt/agx`) instead of applying the patch by hand. `AGX_HOME=~/.config/agx-google-<slot> python3 ~/.local/opt/agx/src/agx_cli.py sync` refreshes an account's models and levels.
- The gateway talks to Gemini Web through [`gemini_webapi`](https://github.com/HanaokaYuzu/Gemini-API) (`src/webapi_backend.py` in the AGX fork): the Gemini app's own `StreamGenerate` endpoint with a browser TLS fingerprint, automatic `__Secure-1PSIDTS` rotation written back to `cookie.txt`, and recovery of turns whose stream was dropped. AGX's older BG3 GraphQL path left Pro models (Neon) unanswered and is now only used with `AGX_BACKEND=bg3`. Install or update it with `~/.local/opt/agx/scripts/install-webapi-backend.sh`, which pins the library, applies the thinking-level patch (Low / Medium / High) and points `agx-gateway@.service` at its venv.
- Each Antigravity session keeps one Gemini conversation: after the first step the gateway sends only the new items (tool results, your next message). Tool results that Antigravity files under the model role count as new input.
- If Neon returns no answer or Gemini's canned failure text, the request fails with a retryable 503 and Neon requests go to Helium on the same account for 15 minutes (`AGX_PRO_COOLDOWN_SECONDS`).
- Sign-in keeps the account's browser profile, which also carries Google's `GOOGLE_ABUSE_EXEMPTION` cookie after a network check; AGX imports it with the session cookies.

## Shared slash commands

Portable Markdown and TOML prompt commands are imported with their resources into `~/.t3/commands`. Every provider receives the same shared `/t3:<namespace>:<command>` entries, in addition to its own native commands. T3 expands shared commands before sending the prompt to the selected provider; provider-specific tools and hooks still require their original capabilities. The importer runs during custom builds and can be rerun with `python3 scripts/t3code-fork/import-commands.py`.

## Commands

- **Check for upstream updates:**
  ```bash
  t3code-update --check
  ```
- **Update to the latest official release & reapply all customizations:**
  ```bash
  t3code-update
  ```
- **Update to a specific tag or `upstream/main`:**
  ```bash
  t3code-update --tag v0.1.14
  t3code-update --main
  ```
- **Rebuild & repack after making local edits:**
  ```bash
  t3code-update --rebuild
  ```
- **Connect & push this fork to your GitHub account:**
  ```bash
  gh auth login
  t3code-fork-push
  ```
- **Install the `colab` CLI binary and link skills across agent harnesses:**
  ```bash
  ./scripts/t3code-fork/install-colab-cli.sh
  ```
- **Install the `gflow` CLI binary (Google Flow) and link the `google-flow-director` skill:**
  ```bash
  ./scripts/t3code-fork/install-google-flow.sh
  ```

## Recovery: t3code-doctor and releases

Several providers depend on files outside the AppImage (AGX gateways, the vendored `gemini_webapi` PR387 snapshot, botguard and its Playwright Chrome, the Copilot/ChatGPT Web launchers, systemd units).

- `t3code-doctor` (this folder's `doctor.sh`) checks all of them; `t3code-doctor --fix` restores anything missing from this repo, the `custom` branch of `malejandr71/agx`, and the vendored snapshots. It never touches accounts, cookies, tokens or browser profiles.
- Every `t3code-update` build keeps the replaced AppImage as `T3-Code-x86_64.AppImage.prev`, runs `t3code-doctor --fix`, and publishes a `custom-v<version>-<sha>` release on this fork with the AppImage, a providers bundle and `SHA256SUMS` (the last 5 are kept; `--no-release` skips it).
- Fresh machine: download the AppImage from the latest release, `git clone -b custom https://github.com/malejandr71/t3code-custom ~/.local/opt/t3code-src`, then run `scripts/t3code-fork/doctor.sh --fix` and sign in to each provider again.
