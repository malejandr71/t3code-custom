**English** · [简体中文](i18n/AI_QUICKSTART.zh-CN.md)

# AI Agent Zero-GUI Quickstart & Task Playbook

> **Audience**: This document is written directly for **AI Coding Agents** (**Antigravity (`agy`)**, **Claude Code**, **OpenAI Codex**, **Cursor**, **Windsurf**, **OpenClaw**) when a user shares the Moltskin repository and asks you to install it, manage isolated multi-account environments, scrape data, or draft/publish posts **without asking the human to click through the GUI control panel**.

---

## 0. Four Golden Rules for AI Agents

1. **NEVER compile Chromium from C++ source**: Prebuilt, SHA-256-verified patched Chromium `159.0.8154.113` (`v118`, `40/40` native anti-association probes) installs in ~20 seconds via `moltskin install` (or comes bundled inside the desktop `.dmg` / `.exe`). Only kernel maintainers modifying `chromium/patches/*.patch` ever compile C++.
2. **NEVER hijack the user's physical mouse or screen**: Do not use OS-level screenshot Computer Use for web tasks. Drive isolated Moltskin Chromium windows silently in the background via `moltskin-browser` CLI heredocs or `moltskin-mcp`.
3. **Zero-GUI Provisioning**: Create groups, parse/bind proxies (`socks5://`, `http://`, or vendor `curl -U ... -x ...` commands), import cookies, store 2FA TOTP keys (`Base32` or `otpauth://`), and launch profiles programmatically via `moltskin-browser run`. Only call `wait_for_human(...)` when a site requires a one-time QR scan or human CAPTCHA.
4. **Safety & Publish Redlines**:
   - Never clear cookies, log out, or run batch scripts on the user's **Personal Browser** (`个人浏览器` / `pf_default_personal`) unless explicitly instructed.
   - Never silently overwrite an existing profile's bound proxy or hardware fingerprint during a task.
   - For irreversible actions (publishing posts, listing/pricing changes, sending customer messages, checkout/payment), **default to `--draft-only`** (fill form + upload media + save draft + `screenshot()` report) unless the user explicitly tells you to publish/submit immediately.

---

## 1. 30-Second Zero-GUI Bootstrap (Detect → Install → Start Daemon)

Run this check first so you reuse an already-running desktop app if present, or bootstrap a headless/background daemon from source/PyPI if not:

```bash
# 1) Check if Moltskin daemon is already running on 127.0.0.1:8765
if curl -fsS http://127.0.0.1:8765/api/v1/health >/dev/null 2>&1; then
  echo "Moltskin daemon already running on 127.0.0.1:8765"
else
  # 2) Bootstrap Python environment + prebuilt patched Chromium 159.0.8154.113 kernel (NO C++ build!)
  uv venv .venv --python 3.12
  uv pip install --python .venv/bin/python -r requirements.txt
  uv pip install --python .venv/bin/python -e . --no-deps
  .venv/bin/moltskin install

  # 3) Start local FastAPI daemon in the background (zero GUI clicking required)
  nohup .venv/bin/moltskin serve --host 127.0.0.1 --port 8765 >/tmp/moltskin-daemon.log 2>&1 &
  sleep 2
fi

# 4) Register `moltskin-browser` CLI + Skill + lean MCP config across Antigravity, Claude Code, Codex & Cursor
.venv/bin/moltskin-browser install-skills --with-mcp
~/.local/bin/moltskin-browser status
```

> **Windows Bootstrap Equivalent**:
> ```powershell
> uv venv .venv --python 3.12
> uv pip install --python .venv\Scripts\python.exe -r requirements.txt
> uv pip install --python .venv\Scripts\python.exe -e . --no-deps
> .venv\Scripts\moltskin.exe install
> Start-Process -WindowStyle Hidden .venv\Scripts\moltskin.exe -ArgumentList "serve --host 127.0.0.1 --port 8765"
> .venv\Scripts\moltskin-browser.exe install-skills --with-mcp
> & "$env:USERPROFILE\.local\bin\moltskin-browser.cmd" status
> ```
>
> **PATH Fallback**: If `moltskin-browser` is not yet in the current shell's `PATH`, invoke `~/.local/bin/moltskin-browser` directly on macOS/Linux or `"%USERPROFILE%\.local\bin\moltskin-browser.cmd"` on Windows.

---

## 2. Zero-GUI Environment, Group, Proxy, Cookie & 2FA Creation

Inside any `moltskin-browser run` heredoc, both high-level session helpers and `client` (`MoltskinClient`) are preloaded. You can provision complete anti-detect profiles without opening the web panel:

```bash
moltskin-browser run <<'EOF'
# 1) Create or find a profile group
groups = {g["name"]: g for g in client.list_groups()}
grp = groups.get("海外社媒矩阵") or client.create_group("海外社媒矩阵")

# 2) Create an isolated fingerprint profile with a SOCKS5/HTTP proxy (or omit proxy for domestic direct connection)
prof = create_profile(
    "美区英文 X",
    os_family="auto",                              # Coherent host-OS hardware fingerprint sampled without replacement
    proxy="socks5://user:pass@us.proxy.host:1080", # Or pass "" for direct connection (WeChat MP / Bilibili / Xiaohongshu)
    group_id=grp["id"],
    tags=["美区原生", "AI托管"],
    launch=False,
)
pid = prof["id"]

# Optional: If the user gave a vendor `curl -U user:pass -x host:port ...` string, bind & auto-align timezone/language:
# client.assign_proxy(pid, mode="custom", text="curl -U user:pass -x isp.vendor.com:10001 https://ipinfo.io")
# client.align_proxy(pid)

# Optional: Save encrypted login credentials + Base32 or otpauth:// 2FA secret (encrypted via OS Keychain / DPAPI)
# client.update_profile(
#     pid,
#     social_platform="x",
#     account_username="@your_handle",
#     account_password="YourPassword",
#     totp_secret="otpauth://totp/X:@your_handle?secret=JBSWY3DPEHPK3PXP&issuer=X",
# )

# Optional: Import existing JSON or Netscape cookies so no login is needed
# client.set_cookies(pid, '[{"name":"auth_token","value":"...","domain":".x.com","path":"/"}]')

log({"created_profile": prof})
EOF
```

Inspect existing windows at any time (filterable by `--group`, `--tag`, or `--running`):

```bash
moltskin-browser profiles
moltskin-browser profiles --group "海外社媒矩阵"
```

> **Safe `--profile` Resolution**: `moltskin-browser run --profile <ref>` accepts **exact name**, **profile ID** (`pf_...`), **`#serial_number`** (e.g. `"#1"`, `"#2"`), or a **unique name substring**. If a name does not exist, it fails safely with `PROFILE_NOT_FOUND` (listing available profiles) instead of leaking a new unproxied direct-IP window, unless `--create` or `--proxy`/`--kernel` is explicitly passed.

---

## 3. Handling First-Time Login (`autofill` vs One-Time Human QR Scan)

When operating an account for the first time:

1. **Saved Password + 2FA TOTP**: Call `autofill(submit=True)` — Moltskin verifies origin scope (anti-phishing) and human-types username, password, and the live 6-digit RFC 6238 TOTP code.
2. **QR Code / SMS / CAPTCHA Login (WeChat MP, Xiaohongshu, Bilibili, etc.)**: Call `wait_for_human(...)` — Moltskin brings that specific browser window forward, sends a desktop notification, waits for the user to scan once, and **automatically resumes your script** as soon as the target URL/element appears (cookies persist permanently across future runs):

```bash
moltskin-browser run --profile "小红书主号" <<'EOF'
open_or_reuse_tab("https://creator.xiaohongshu.com/publish/publish")
snap = snapshot_text()
if "登录" in snap or "login" in session.active_url.lower():
    # Brings window to front & auto-resumes the moment QR login redirects to publish studio
    wait_for_human("请在弹出的指纹窗口扫码登录一次小红书（后续永久免登）", url_contains="/publish/publish", timeout=180)
    snap = snapshot_text()
log(snap)
EOF
```

---

## 4. End-to-End Task Dispatch Templates

### Template A: Draft or Publish a Post (with Hidden File Upload & Biometric Long-Text Typing)

- **`snapshot_text()`** runs in an **isolated V8 world** (zero `Runtime.enable` leak) and automatically exposes hidden `<input type="file">` controls with `[hidden]` so `upload("@N", "/abs/path/img.png")` attaches media directly without opening native OS file dialogs.
- **`fill()`** uses `--mode auto` by default: on social/commerce sites it types with biometric mouse/key cadence, automatically switching long articles (`> 240` chars) to physical lead-in keystrokes + grapheme-safe composition bursts + physical `Enter` keys (~3–4s for 3,000 chars, **0 clipboard `paste` events**).
- Pass **`--draft-only`** whenever the user wants to review drafts first (physically blocks clicking `Publish / Post / 群发 / 立即投稿 / 发布笔记` while allowing `Save draft / 保存草稿`). Omit `--draft-only` **only** when the user explicitly asks you to publish immediately.

```bash
# Safe draft mode (--draft-only). Remove --draft-only ONLY when user explicitly says "publish directly".
moltskin-browser run --profile "美区英文 X" --draft-only <<'EOF'
open_or_reuse_tab("https://x.com/compose/post")
log(snapshot_text())
EOF
```

After inspecting the `@N` refs printed by `snapshot_text()` (refs persist across turns for the same tab):

```bash
moltskin-browser run --profile "美区英文 X" --draft-only <<'EOF'
# Suppose @2 is the hidden input(file) [hidden], @3 is the post textbox, and @5 is Save Draft (or Post when not --draft-only)
upload("@2", "/abs/path/to/cover.png")
fill("@3", "Shipping our new open-source release today — isolated C++ fingerprint profiles for AI agents.")
shot = screenshot("/tmp/x_draft_preview.png")
log({"status": "ready_for_review", "screenshot": shot})
EOF
```

### Template B: Cross-Region Parallel Multi-Window Staging (Overseas Proxy + Domestic Direct Simultaneously)

Run multiple `moltskin-browser run` commands in parallel background jobs (pass distinct `--session <id>` if two jobs ever share one profile). Overseas proxied windows and domestic direct windows run concurrently without touching system global VPN:

```bash
moltskin-browser run --profile "美区英文 X" --draft-only --session "job-x" -f stage_x.py &
moltskin-browser run --profile "国内公众号" --draft-only --session "job-mp" -f stage_mp.py &
moltskin-browser run --profile "B站专栏"   --draft-only --session "job-bili" -f stage_bili.py &
wait
```

### Template C: 11-Platform Structured Recon (`site`) & Staggered Social Calendar (`social`)

```bash
# Fast structured recon before writing posts (saves ~90% tokens vs raw DOM scraping)
moltskin-browser site list --format md
moltskin-browser site hn top --limit 5 --format table
moltskin-browser site youtube search "AI browser automation" --limit 5
moltskin-browser site x search "fingerprint browser" --profile "美区英文 X" --limit 8

# Enable Social Operations Calendar plugin & fan out staggered posts across multiple windows
curl -fsS -X POST http://127.0.0.1:8765/api/v1/plugins/social/enable \
  -H "Authorization: Bearer $(cat ~/Library/Application\ Support/Moltskin/api.token 2>/dev/null || cat data/api.token)"
moltskin-browser social fanout --profiles "xhs-01,xhs-02" --title "Launch Note" --body-file note.txt --media /abs/cover.png --stagger 15 --draft
```

---

## 5. Next References for AI Agents

- **Batch Scripting & `@N` Locator Skill**: [`skills/moltskin-browser/SKILL.md`](../skills/moltskin-browser/SKILL.md) (or run `moltskin-browser help`)
- **Full CLI Reference (15 Subcommands + 11 Site Adapters)**: [`docs/cli-reference.md`](cli-reference.md)
- **REST API & 72 MCP Tools Reference**: [`docs/API.md`](API.md)
