---
name: moltskin-browser
description: Open and operate real Chromium browsers, fill forms, click buttons, take screenshots, extract page data, log in, test web apps, manage isolated multi-account / per-profile proxy anti-detect windows (Chromium 159/158/156), and run structured 11-platform data extraction (YouTube, X, TikTok, Instagram, LinkedIn, Amazon, Reddit, GitHub, Hacker News, Threads, Facebook) from Codex, Claude Code, Antigravity, Cursor, Windsurf, or OpenClaw. Omit --profile to operate the user's personal Default Main Browser (logged-in sites & personal context); pass --profile for isolated multi-account / proxy environments. After conversation compaction or app upgrades, run `moltskin-browser skill` to refresh the version-matched guide.
---

# Moltskin Browser (`moltskin-browser`)

> **Version-matched guide refresh**: After conversation compaction or Moltskin upgrades, run `moltskin-browser skill` to print the live version-matched usage guide and locally installed Chromium kernels (ends with `[moltskin-browser:skill] end of guide`).

`moltskin-browser` works in **two seamless modes**:
1. **Default Main Browser (omit `--profile`)**: Automatically connects to (and launches if needed) your personal human-and-agent shared browser (`个人浏览器` / Personal Browser), reusing your logged-in websites and personal context with zero flags — ideal for everyday browsing, local QA, and personal tasks.
2. **Isolated Fingerprint Profiles (pass `--profile <name>`)**: Switches to dedicated isolated cookies/logins, per-profile proxies, or specific open-source Chromium kernel versions (`159 / 158 / 156`) for multi-account, e-commerce, or scraping workflows.

```bash
moltskin-browser open https://example.com   # Launch/focus Default Main Browser & open URL
moltskin-browser status                     # Check daemon, Default Main Browser, kernels & running profiles
moltskin-browser profiles                   # List profiles (#serial_number, group_name, tags, proxy_summary)
moltskin-browser profiles --group "跨境品牌店铺"  # Filter profiles by group name or group_id (also --tag / --running)
```

> **Binary path fallback**: If `moltskin-browser` is not yet in the current shell's `PATH` right after one-click installation, invoke `~/.local/bin/moltskin-browser` directly on macOS/Linux or `"%USERPROFILE%\.local\bin\moltskin-browser.cmd"` on Windows.

## Quick Check & Built-In 11-Platform CLI (`site`)

For 11 platforms (**YouTube, X, TikTok, Instagram, LinkedIn, Amazon, Reddit, GitHub, Hacker News, Threads, Facebook** — 185 vertical creator/content/search commands; run `site list` to browse them all), prefer `moltskin-browser site` first — it uses sub-second direct APIs where available or fast isolated-world extraction on Moltskin profiles, saving ~90% tokens compared to multi-turn raw DOM snapshots. Add `--format table` or `--format md` for human-readable output (for other platforms such as Bilibili or Xiaohongshu, use `moltskin-browser run` heredoc scripts):

```bash
# List all 11 built-in platform CLIs (185 actions) + detected host official CLIs (e.g. gh)
moltskin-browser site list --format md

# Creator profile (followers + recent works) & content intelligence
moltskin-browser site youtube channel "@JeffSu" --limit 5 --format table
moltskin-browser site youtube search "AI agent" --limit 5
moltskin-browser site youtube transcript "https://www.youtube.com/watch?v=FwOTs4UxQS4"
moltskin-browser site youtube comments "https://www.youtube.com/watch?v=FwOTs4UxQS4" --limit 8
moltskin-browser site ig profile "@instagram" --limit 6
moltskin-browser site linkedin jobs "AI Engineer" --limit 8
moltskin-browser site amazon search "usb c hub" --limit 8
moltskin-browser site amazon product B09B8V1LZ3
moltskin-browser site x search "moltskin" --limit 8
moltskin-browser site x profile "@elonmusk" --limit 5
moltskin-browser site x thread "https://x.com/user/status/123456"
moltskin-browser site tiktok profile "@tiktok" --limit 6 --format table
moltskin-browser site tiktok video "https://www.tiktok.com/@tiktok/video/..."
moltskin-browser site reddit search "browser automation" --limit 8
moltskin-browser site github repo yushui2022/Moltskin-Browser
moltskin-browser site hn top --limit 10 --format table
```

## Recommended Batch Workflow (1 Heredoc = Multiple Steps)

Batch navigation, inspection, and interactions into a single `moltskin-browser run` heredoc instead of one shell call per click. **Omit `--profile` to use your Default Main Browser**, or pass `--profile "research-us"` for an isolated environment. When running multiple concurrent agents on the same profile, pass `--session <id>` (or set `MOLTSKIN_SESSION_ID`) so each agent tracks its own active tab cleanly:

```bash
# Everyday personal browsing / QA (zero-flag -> Default Main Browser)
moltskin-browser run <<'EOF'
open_or_reuse_tab("https://example.com")
log(snapshot_text())
EOF

# Isolated fingerprint / proxy window (matches exact name, ID, #serial_number like "#7", or unique name substring;
# fails safely with PROFILE_NOT_FOUND instead of creating an unproxied window unless --create / --proxy / --kernel is passed)
moltskin-browser run --profile "research-us" <<'EOF'
open_or_reuse_tab("https://example.com")
log(snapshot_text())
EOF

# Draft-only safety lock: physically blocks clicking publish / send / checkout buttons (allows saving drafts)
moltskin-browser run --profile "#2" --draft-only <<'EOF'
open_or_reuse_tab("https://x.com/compose/articles")
log(snapshot_text())
EOF
```

Then act directly on the `@1`, `@2` refs returned by `snapshot_text()` — `@N` refs and the active tab **persist across CLI turns** automatically until the page navigates:

```bash
moltskin-browser run --profile "research-us" <<'EOF'
fill("@2", "moltskin", submit=True)
wait_for(text="Results", timeout=15)
log(snapshot_text(scope="viewport"))
EOF
```

For a long page, use `snapshot_text(scope="viewport", max_elements=20, include_text=False)` after scrolling.
The limit applies to controls in view. Keep `include_text=True` when you also need document text.
To wait for a spinner to disappear, use `wait_for("#spinner", state="hidden", timeout=5)`.
Use `state="attached"` for a node that may be hidden. The default is `visible`.
If a numbered ref disappears or changes during a retry, take a new snapshot and check the label before acting again.

Input cadence defaults to `--mode auto`: social media and high-risk commerce/payment/auth pages automatically use
biometric Fitts/Bézier mouse trajectories, digraph keystroke cadence, and natural inter-action pacing, while normal
pages, docs, forms, and local QA tasks automatically run in low-latency fast mode. Use `run --fast` (or `--mode fast`)
to force direct CDP input with zero pauses everywhere, `run --human` (or `--mode human`) to force biometric input
everywhere, or call `set_input_mode("auto" | "fast" | "human")` / per-call `humanize=True|False` inside a script.

### Rich Interactive Primitives (Forms, Uploads, Dialogs, Popups, Downloads, Shadow/iframe)

- **Shadow DOM & same-origin `<iframe>` piercing**: `snapshot_text()` automatically inspects open Shadow DOM (`[shadow]`) and visible same-origin iframes (`[iframe]`), generating `>>>` selectors that `click()` / `fill()` / `hover()` interact with natively.
- A visible cross-origin iframe embedded directly in the top document can also expose named control refs. Use the origin shown beside the ref to identify the form. Take a fresh snapshot if the embedded document reloads.
- **Dropdowns & File Uploads**: `select_option("@4", "Japan")` (matches option value or label); `upload("@5", "/path/to/photo.png")` (or list of paths — hidden `<input type="file">` controls are exposed in `snapshot_text()` with `[hidden]` so `@N` refs work directly without clicking native OS file dialogs).
- **Blocking Dialogs (`alert`/`confirm`/`prompt`)**: `click("@6", dialog="accept", prompt_text="ok")` handles dialogs atomically without hanging (returns `dialogs` info); or `handle_dialog(accept=True)` for an already-open dialog. During click, fill, or key input an unexpected dialog is dismissed and reported as `UNEXPECTED_DIALOG`. Read the page before repeating any input.
- **Popup Tracking (`target="_blank"`)**: `res = click("@7")` returns `res["popups"]` if clicking opened a new tab, so you can immediately `use_tab(res["popups"][0]["target_id"])`.
- **Downloads**: `dl = wait_for_download("@8", timeout=30)` (or pass a lambda) returns `{"path", "name", "size"}`.
- **Coordinates, Drag, Chords, History, Network, Safe CDP**: `click(x=400, y=300)`, `move_mouse(x, y)`, `drag("@1", "@2")`, `press("Control+a")`, `go_back()`, `go_forward()`, `reload()`, `capture_network_json(url, ["api/feed"])`, `cdp("Page.printToPDF", {...})`.

## Multi-Profile, Proxy & Kernel Options

```bash
# Auto-create and launch an isolated profile on Chromium 158 with a dedicated proxy
moltskin-browser run --profile "shop-eu" --kernel "158.0.8127.88" --proxy "socks5://user:pass@host:1080" <<'EOF'
open_or_reuse_tab("https://httpbin.org/ip")
log(snapshot_text())
EOF
```

Or switch between multiple isolated profiles inside one script:

```bash
moltskin-browser run <<'EOF'
log(list_profiles())
use_profile("account-a", kernel="159.0.8154.113")
open_or_reuse_tab("https://example.com")
log(snapshot_text(include_text=False))
EOF
```

## MCP Integration (One-Click for Antigravity, Codex, Claude Code, Cursor & Windsurf)

```bash
# Install Skills + least-privilege MCP config (`--toolset safe --auto-start` + scoped `msk_` token)
moltskin-browser install-skills --with-mcp
# Or run MCP server directly (`safe` least-privilege / `core` dev / `full` + plugin workbenches)
moltskin mcp --toolset safe --auto-start
moltskin mcp --toolset full --auto-start   # unlocks AI Account Pool (Muse/ChatGPT/Claude) + Social Calendar MCP tools
```

### AI Account Pool (Muse Video) → Social Matrix Fanout (MCP `--toolset full`)

When running `moltskin-mcp --toolset full` with `ai_accounts` and `social` plugins enabled, chain quota-aware video generation and staggered multi-platform publishing end-to-end (works with both master and scoped `msk_` tokens):

1. **Refresh & pick best account**: `ai_accounts_refresh_quotas(provider_id="muse")` → `ai_accounts_smart_switch(provider_id="muse", open_browser=True)` returns `account.profile_id` and `account.entry_url`.
2. **Generate video**: Use `open_or_reuse_tab`, `snapshot_page`, `upload_file_to_page` (reference image via `/api/v1/social-ops/media/...`), `run_browser_steps`, and `wait_for_page` on `account.profile_id`.
3. **Auto-rotate on quota/rate-limit**: Call `ai_accounts_cooldown(account_id, minutes=30)` and then `ai_accounts_smart_switch(provider_id="muse", exclude_account_id=account_id, open_browser=True)`.
4. **Download & stage in one step**: Call `download_click(selector="@N", profile_id=..., timeout=180, stage_to_media_vault=True)` — saves into managed `DATA_DIR/downloads` and immediately returns `staged_media.url` (`/api/v1/social-ops/media/med_...`) with zero `403` path friction.
5. **Fan out to social matrix**: Call `fanout_social_post(title=..., profile_ids=[...], content_body=..., media_urls=[staged_media.url], stagger_minutes=15, publish_mode="draft")` (or `"auto"` for automatic publishing; also supports `schedule_social_post` / `batch_schedule_social_posts` with `publish_mode="draft"|"auto"`).

## Social Ops, Autofill/2FA, Warm-up & Multi-Window Sync

All profile flags accept either **profile name or ID** (`pf_...`). Every helper below is also callable inside `moltskin-browser run` heredocs (`moltskin-browser help social`).

```bash
# Credential autofill (human-typed username/password/2FA), email/SMS OTP, TOTP & biometric typing
moltskin-browser autofill --profile "xhs-01" --submit
moltskin-browser autofill --profile "xhs-01" --email-otp --submit   # or --sms-otp
moltskin-browser totp --profile "xhs-01"
moltskin-browser paste-human --profile "xhs-01" --selector "textarea" --text "Natural typing without Ctrl+V"

# Cookie Robot warm-up (single profile or comma-separated batch)
moltskin-browser warmup --profile "xhs-01" --preset social_global --dwell 2.5
moltskin-browser warmup --profiles "xhs-01,xhs-02" --preset ecommerce_us

# Multi-window broadcast & tiling (omit --profiles to target all running windows)
moltskin-browser arrange --layout grid --profiles "xhs-01,xhs-02"
moltskin-browser broadcast navigate --profiles "xhs-01,xhs-02" --url "https://x.com/home"
moltskin-browser broadcast paste_unique --profiles "xhs-01,xhs-02" --window-text "Reply A" --window-text "Reply B" --submit

# Social Calendar: stage local media, schedule, multi-window staggered fanout, batch JSON, list & run
# (Requires the 'social' workbench plugin enabled in Extensions Center)
moltskin-browser social stage /abs/path/to/video.mp4
moltskin-browser social schedule --profile "tt-01" --platform TikTok --title "Launch clip" --body "Caption #ai" --media /abs/path/to/video.mp4 --at "2026-12-22T18:00"
moltskin-browser social fanout --profiles "xhs-01,xhs-02,tt-01" --title "Cross-post" --body-file caption.txt --media /abs/path/to/clip.mp4 --stagger 15
moltskin-browser social batch --file posts.json --platform Xiaohongshu --interval 720
moltskin-browser social list --status scheduled --format table
moltskin-browser social run <task_id>
moltskin-browser social pause && moltskin-browser social resume
```

## Core Rules

1. **Batch steps in one heredoc** — combine `open_or_reuse_tab`, `snapshot_text`, `click`, `fill`, `wait_for`, and `js` in one invocation to save tokens and round-trips.
2. **Use `open_or_reuse_tab(url)`** — idempotently reuses an existing tab for that URL/origin instead of opening duplicate tabs on retries.
3. **Prefer `@N` or `loc=` locators** — `@1` (from latest `snapshot_text()`), `loc=text:Sign in`, `loc=role:button:Submit`, `loc=href:/pricing`, `loc=css:...`, or raw CSS. Transient DOM errors auto-retry; permanent errors fail fast.
4. **Stealth-first defaults** — `snapshot_text()` and `js()` run in an **isolated world** (`isolated=True`) by default, and sequential interactions (`click`/`fill`/`press`/`scroll`) automatically use `--mode auto` (biometric cadence on social/commerce/auth pages; fast on normal docs/QA).
5. **Human handoff for 2FA / login / CAPTCHA** — call `wait_for_human("请完成 2FA 验证", url_contains="/dashboard", timeout=180)` to focus the window, send a desktop notification, and auto-resume as soon as the user finishes in the visible Moltskin window.
6. **Zero conflict with built-in Moltskin Agent** — `moltskin-browser` only talks to profile/page endpoints (`/api/v1/profiles/...`) on the profile you specify. Pass `--session <id>` when multiple coding agents share a profile.
7. **Visual inspection** — call `screenshot("/tmp/page.png", format="jpeg")` when layout/visual state matters (returns a saved image path instead of dumping base64 into context). Use `full_page=True` to capture the full document. Oversized images return `SCREENSHOT_TOO_LARGE`.
8. **Full API on demand** — run `moltskin-browser help` (or call `help()` inside a script) for all helper signatures.
