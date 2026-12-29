**English** · [简体中文](i18n/cli-reference.zh-CN.md)

# Moltskin CLI Command Reference

> **AI Agent Zero-GUI Quickstart**: If an AI coding agent is bootstrapping Moltskin or dispatching multi-account posting tasks without GUI clicks, start with **[AI_QUICKSTART.md](AI_QUICKSTART.md)** and **[`SKILL.md`](../skills/moltskin-browser/SKILL.md)**.
>
> **Site CLI observed benchmark**: `macOS arm64` · Moltskin Chromium `159.0.8154.113` (full measurements: [platform-cli-benchmark.md](platform-cli-benchmark.md)).

Installing `moltskin` (`pip install moltskin` or from source) provides three entrypoints:
- **`moltskin`**: kernel installer, standalone stealth launcher (no daemon required), local control server, and MCP server;
- **`moltskin-mcp`**: direct stdio MCP server entrypoint for Claude Code, OpenAI Codex, Cursor, and Windsurf;
- **`moltskin-browser`**: batch browser scripting (`run`), local status inspection, AI skill installation, and pluggable multi-platform site adapters.

---

## 1. Top-Level `moltskin` CLI (PyPI / Developer Entrypoint)

| Command | Description |
| :--- | :--- |
| `moltskin install [--version 159.0.8154.113] [--force]` | Download and SHA-256 verify the prebuilt patched Moltskin Chromium kernel (macOS `arm64` & Windows `x64`) |
| `moltskin kernels [--json]` | List installed and downloadable Moltskin Chromium kernels with native capability counts |
| `moltskin launch [--profile NAME] [--proxy URL] [--os auto\|macos\|windows\|linux\|android\|ios] [--headless] [--badge TEXT] [--json]` | Launch a standalone profile-isolated stealth Chromium instance without running the daemon, printing `cdp_url` and `ws_url` |
| `moltskin serve [--host 127.0.0.1] [--port 8765]` | Run the local Moltskin FastAPI control panel and REST API |
| `moltskin mcp` | Start the stdio MCP server (equivalent to `moltskin-mcp`) |
| `moltskin browser <args...>` | Forward arguments to `moltskin-browser` below |
| `moltskin version [--json]` | Print Moltskin package version, resolved Chromium kernel version, and native capability count |

Common `moltskin launch` options also include `--language <tag>`, `--timezone <IANA>`, `--window-size <WxH>`, `--url <URL>` (repeatable), `--badge-color <#RRGGBB|plain|none>`, `--kernel <version>`, `--no-install`, and `-q`/`--quiet`.

---

## 2. `moltskin-browser` Command Suite (15 Subcommands)

`moltskin-browser` is built for both **terminal users** and **AI Agents (Antigravity / Claude Code / OpenAI Codex / Cursor)**:
- **Tier 1 · Fast API path** (`~150–800 ms`): direct public JSON endpoints without launching a browser window;
- **Tier 2 · Isolated browser path**:
  - **Cold start (spawning a fresh isolated Chromium process)**: `~2.5–4.8 s`
  - **Warm profile · new page / query**: `~0.9–1.8 s`
  - **Warm profile · same-tab extraction**: `~65–250 ms`

| Command | Description | Typical Latency |
| :--- | :--- | :--- |
| `moltskin-browser status` | Check local Moltskin daemon, Default Main Browser, installed Chromium kernels, and running profiles | `~30 ms` |
| `moltskin-browser open [url] [--background]` | Launch or focus the personal Default Main Browser (`个人浏览器`), optionally opening a URL | `~120 ms` |
| `moltskin-browser profiles [--group G] [--tag T] [--running]` | List profiles with `#serial_number`, `group_name`, `tags`, `proxy_summary`, and `kernel_version` | `~30 ms` |
| `moltskin-browser run [--profile <name\|id\|#serial>] [--create] [--draft-only] [--session ID] <<'EOF' ... EOF` | Universal heredoc batch runner (`@N` persistent refs, `[hidden]` file uploads, adaptive biometric typing, `--draft-only` publish lock, `wait_for_human()` handoff) | Step-dependent |
| `moltskin-browser site list [--format md\|table\|json]` | List all built-in platforms / actions (11 platforms, 185 actions) and detect locally installed official CLIs (`gh`) | `~20 ms` |
| `moltskin-browser site <platform> <action> [args]` | Run a structured site command (supports `--profile`, `--limit`, `--format`, `--proxy`, `--kernel`) | See tables below |
| `moltskin-browser autofill -p <ref> [--submit] [--email-otp\|--sms-otp]` | Biometrically type saved login username, password, 2FA TOTP, or bound email/SMS OTP (anti-phishing origin checked) | `~0.8–2.2 s` |
| `moltskin-browser totp -p <ref> [--platform KEY]` | Generate the current 6-digit RFC 6238 2FA code from stored `Base32` or `otpauth://` secret | `~25 ms` |
| `moltskin-browser paste-human -p <ref> [--selector CSS] [--text TXT \| --text-file FILE]` | Type text with biometric cadence without `Ctrl+V` clipboard paste events | Length-dependent |
| `moltskin-browser warmup -p <refs> [--preset social_global\|ecommerce_us\|tech_creator]` | Run Cookie Robot warm-up across one or comma-separated multiple profiles | Dwell-dependent |
| `moltskin-browser broadcast <navigate\|paste_same\|paste_unique\|scroll> [--profiles <refs>]` | Synchronize navigation, per-window unique captions, or scrolling across multiple open windows (multi-tab aware) | `~0.4–2.5 s` |
| `moltskin-browser arrange [--layout grid\|horizontal\|cascade] [--profiles <refs>]` | Tile or cascade open browser windows on screen | `~80 ms` |
| `moltskin-browser social <stage\|schedule\|fanout\|batch\|list\|run\|pause\|resume\|delete>` | Stage local media and schedule or stagger-fanout posts in the Social Operations Calendar | `~40–300 ms` |
| `moltskin-browser install-skills [--with-mcp] [--toolset core\|full]` | Install `~/.local/bin/moltskin-browser`, configure user `PATH`, and register Skill + MCP across coding agents | `~50 ms` |
| `moltskin-browser install-mcp` / `moltskin-browser help [topic]` | Configure standalone MCP server entries or print the heredoc batch helper API (`profiles\|tabs\|inspect\|interact\|social\|util`) | `~20 ms` |

**Common output formats (`site` commands)**:
- `--format json` (default): structured JSON for compact AI token usage;
- `--format table`: aligned terminal columns for quick inspection;
- `--format md`: Markdown table ready to paste into docs or Notion.

---

## 3. Pluggable Site Commands (11 Platforms · 185 Actions)

> **Extensibility & Resilience**: Run `moltskin-browser site list` to view all 11 built-in platforms (185 actions, including Threads & Facebook). Adapters automatically fall back to generic `snapshot_page` semantic snapshots whenever an upstream page redesigns, and support zero-rebuild hot-extension via `~/.moltskin/adapters/*.py` (see [SITE_ADAPTERS.md](SITE_ADAPTERS.md)). For arbitrary websites, use `moltskin-browser run` or generic MCP primitives (`snapshot_page` + `click` / `fill` / `upload`).
>
> Platform aliases: `yt` → `youtube`, `twitter` → `x`, `ig`/`ins` → `instagram`, `li` → `linkedin`, `amz` → `amazon`, `th` → `threads`, `fb`/`meta` → `facebook`, `gh` → `github`, `hackernews` → `hn`.

### 1. YouTube (`youtube` / `yt`) — 5 commands
| Command | Action | Login Required | Observed Latency (Cold / Warm Nav / Same Tab) |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site youtube search "<query>"` | Search videos (title, channel, duration, views, URL) | None | `~3.2s` / `~1.6s` / `~96ms` |
| `moltskin-browser site youtube trending` | Trending videos feed | None | `~3.2s` / `~1.5s` / `~120ms` |
| `moltskin-browser site youtube channel "@handle"` | Channel overview (name, bio, recent videos) | None | `~3.5–8s` / `~1.6s` |
| `moltskin-browser site youtube transcript "<URL or ID>"` | Video metadata and caption transcript (`json3`/XML) | None | `~3–6s` / `~1.8s` |
| `moltskin-browser site youtube comments "<URL or ID>"` | Top comments and like counts | None | `~3.5–6s` / `~2.0s` |

### 2. TikTok (`tiktok`) — 4 commands
| Command | Action | Login Required | Observed Latency (Cold / Warm) |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site tiktok profile "@handle"` | Creator profile (followers, total likes, bio, recent videos) | None | `~3.5s` / **`~109ms`** |
| `moltskin-browser site tiktok video "<URL>"` | Single video details (author, caption, likes/comments/shares) | None | `~3.5s` / `~1.5s` |
| `moltskin-browser site tiktok search "<query>"` | Search TikTok videos | Sometimes | `~3.8s` / `~1.8s` |
| `moltskin-browser site tiktok feed` | Extract For-You feed items | None | `~3.5s` / `~1.5s` |

### 3. X / Twitter (`x` / `twitter`) — 4 commands
| Command | Action | Login Required | Observed Latency (Cold / Warm) |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site x search "<query>"` | Search posts (author, body, likes/reposts/replies) | Sign in once | `~4.0s` / `~1.6s` |
| `moltskin-browser site x home` | Home timeline feed | Sign in once | `~3.8s` / `~1.4s` |
| `moltskin-browser site x profile "@handle"` | Account profile (bio, followers/following, recent posts) | Sign in once | `~3.8s` / `~1.5s` |
| `moltskin-browser site x thread "<post URL>"` | Extract full thread and top replies | Sign in once | `~4.0s` / `~1.6s` |

### 4. Instagram (`instagram` / `ig`) — 3 commands
| Command | Action | Login Required | Observed Latency (Cold / Warm) |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site ig profile "@handle"` | Profile overview (posts/followers/following, bio, recent media) | Sign in once | `~3.8s` / `~1.5s` |
| `moltskin-browser site ig search "<tag>"` | Browse top posts by hashtag | Sign in once | `~3.8s` / `~1.6s` |
| `moltskin-browser site ig post "<URL>"` | Extract post/Reel URL and caption | Sign in once | `~3.5s` / `~1.5s` |

### 5. LinkedIn (`linkedin` / `li`) — 3 commands
| Command | Action | Login Required | Observed Latency (Cold / Warm) |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site linkedin search "<query>"` | Combined people and company search | Sign in once | `~4.0s` / `~1.8s` |
| `moltskin-browser site linkedin jobs "<role>"` | Job listings search | Optional (more results when signed in) | `~3.8s` / `~1.6s` |
| `moltskin-browser site linkedin profile "<URL>"` | Public profile summary (name, headline, location) | Sign in once | `~3.8s` / `~1.6s` |

### 6. Amazon (`amazon` / `amz`) — 2 commands
> Uses a dedicated scout profile `cli-amazon` by default so your main seller profiles are never touched.

| Command | Action | Login Required | Observed Latency (Cold / Warm Query / Same Tab) |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site amazon search "<query>"` | Product search (ASIN, price, rating, reviews, sponsored flag) | None | **`4,577ms`** / **`1,401ms`** / **`235ms`** |
| `moltskin-browser site amazon product <ASIN>` | Product detail extraction (brand, price, rating, availability, bullets) | None | `~4.5s` / `~1.5s` |

### 7. Reddit (`reddit`) — 2 commands
| Command | Action | Login Required | Observed Latency (Cold / Warm) |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site reddit search "<query>"` | Site-wide post search | Depends on exit IP | `~3.2s` / `~1.5s` |
| `moltskin-browser site reddit hot [subreddit]` | Front page or subreddit hot posts | Depends on exit IP | `~3.0s` / `~1.4s` |

### 8. GitHub (`github` / `gh`) — 3 commands
| Command | Action | Login Required | Observed Latency |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site github repo <owner/name>` | Repository metadata (stars, forks, license, latest release, topics) | None | **`~300–600ms`** (Fast API) |
| `moltskin-browser site github search "<query>"` | Search repositories sorted by stars | None | **`~300–600ms`** (Fast API) |
| `moltskin-browser site github trending` | GitHub daily trending repositories | None | **`~2.9s`** (Cold) / `~1.1s` (Warm) |

### 9. Hacker News (`hn`) — 2 commands
| Command | Action | Login Required | Observed Latency |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site hn top` | Front-page top stories (title, score, comments, URL) | None | **`~809ms`** (Fast API) |
| `moltskin-browser site hn search "<query>"` | Search historical and recent stories | None | **`~755ms`** (Fast API) |

### 10. Threads (`threads` / `th`) — 7 commands
| Command | Action | Login Required | Typical Latency (Cold / Warm) |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site threads profile "@handle"` | Creator profile & recent Threads posts | Optional | `~3.5s` / `~1.4s` |
| `moltskin-browser site threads search "<query>"` | Search public Threads discussions (plus `post`, `replies`, `reposts`, `recent`, `search_users`) | Sign in once | `~3.8s` / `~1.6s` |

### 11. Facebook (`facebook` / `fb`) — 26 commands
| Command | Action | Login Required | Typical Latency (Cold / Warm) |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site fb page "<handle>"` | Public Page posts, videos, reels, events & reviews | Optional | `~3.8s` / `~1.5s` |
| `moltskin-browser site fb search "<query>"` | Search posts, pages, groups, Marketplace & Ad Library (`ad_library`, `marketplace`, etc.) | Sign in once | `~4.0s` / `~1.7s` |
