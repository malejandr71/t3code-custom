# T3 Code Custom Fork

Personal fork of [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) maintained on branch `custom`, with automatic rebasing and AppImage repacking on upstream updates.

## Included Customizations

1. **Plugins, Full Plugin Store, Skills, MCPs & Create Plugin** — Codex, ChatGPT, Claude Code, and Claude Desktop plugins, skills, and MCP servers integrated into Settings and Composer.
2. **Built-in OpenCode 2, ZCode (Z.AI), Google Gemini Web (AGX) & Google Flow Providers** — First-class `opencode2`, `zcode` (with live ZCode Lite quota via `t3-zcode-quota`), `googleGemini` (multi-account Google Gemini Web via `xsser/agx` with per-account isolation, official Google logo, built-in browser sign-in, and real per-model Gemini 4 effort levels), and `googleFlow` (multi-account Google Flow provider with Nano Banana 3, Gemini Omni 1.2 Flash, Veo 3.1, and Imagen 4).
3. **All-Providers & Multi-Account Usage Limits** — Shows every enabled provider and every connected account separately with live quota windows (Claude, OpenCode, OpenCode 2, ZCode, Kimi Code, and managed Codex).
4. **Kimi Code ACP Plan Mode Fix** — Treats `"Already in plan mode"` responses idempotently during `session/set_config_option` and `session/set_mode`.
5. **One-Click MCP OAuth Sign-In** — Auto-opens the browser, auto-detects localhost OAuth completion, and allows verifying completion without pasting a callback URL.
6. **Built-in Google Colab CLI Plugin, Skill & App-Level MCP Server (`colab-cli`)** — Automatically provisions the local `colab-cli` plugin, `colab-operator` skill, and zero-dependency `app:colab-cli` stdio MCP server across all T3 Code providers (`PluginHttp` / `PluginService` bootstrap).
7. **Built-in Google Flow Director Plugin, Skill & App-Level MCP Server (`google-flow`)** — Automatically provisions the local `google-flow` plugin, `google-flow-director` skill, `gflow_acp.py` ACP bridge, and `app:google-flow` stdio MCP server with multi-account credit rotation, Nano Banana 3 + Gemini Omni 1.2 Flash generation, ffmpeg contact-sheet visual QA, and local video editing.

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
