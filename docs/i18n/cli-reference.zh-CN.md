[English](../cli-reference.md) · **简体中文**

# Moltskin CLI 命令大全

> **AI Agent 零面板自动部署与发帖手册**：若要把仓库直接交给 AI 自动装机、建窗配代理或发帖/存草稿，请先阅读 **[AI_QUICKSTART.zh-CN.md](AI_QUICKSTART.zh-CN.md)** 与 **[`SKILL.md`](../../skills/moltskin-browser/SKILL.md)**。
>
> **站点命令实测基准**：`macOS arm64` · Moltskin Chromium `159.0.8154.113`（完整数据与脚本见 [platform-cli-benchmark.md](../platform-cli-benchmark.md)）。

通过 `pip install moltskin`（或源码安装）后，提供三组入口：`moltskin`（内核安装、独立启动与服务/MCP）、`moltskin-mcp`（stdio MCP 服务端）以及 `moltskin-browser`（多账号浏览器批处理与站点命令）。

---

## 一、顶层 `moltskin` CLI（PyPI / 开发者入口）

| 命令 | 说明 |
| :--- | :--- |
| `moltskin install [--version 159.0.8154.113] [--force]` | 下载并校验 SHA-256，安装预编译的 Moltskin Chromium 内核（macOS `arm64` / Windows `x64`） |
| `moltskin kernels [--json]` | 列出本地已安装及可下载的 Moltskin Chromium 内核版本与能力数 |
| `moltskin launch [--profile NAME] [--proxy URL] [--os auto\|macos\|windows\|linux\|android\|ios] [--headless] [--badge TEXT] [--json]` | 无需启动守护进程，直接拉起一个独立隐身 Chromium 环境并输出 `cdp_url` / `ws_url` |
| `moltskin serve [--host 127.0.0.1] [--port 8765]` | 启动本地 Moltskin FastAPI 面板与控制服务 |
| `moltskin mcp` | 启动 stdio MCP 服务端（等价于 `moltskin-mcp`），供 Claude Code / Codex / Cursor 接入 |
| `moltskin browser <args...>` | 转发至下文的 `moltskin-browser` 命令 |
| `moltskin version [--json]` | 查看 Moltskin 版本、已安装的 Chromium 版本与能力探针数 |

---

## 二、`moltskin-browser` 完整命令集（15 个子命令）

`moltskin-browser` 面向 **终端用户** 与 **AI Agent（Antigravity / Claude Code / OpenAI Codex / Cursor）**：
- **Tier 1 · Fast API 毫秒级路径**（`~150–800 ms`）：公开 JSON 接口直连，无需启动浏览器渲染；
- **Tier 2 · 隔离浏览器路径**：
  - **冷启动（首次拉起隔离 Chromium 进程）**：`~2.5–4.8 s`
  - **复用窗口 · 新页面/新关键词**：`~0.9–1.8 s`
  - **复用窗口 · 同标签页提取**：`~65–250 ms`

| 命令 | 说明 | 典型耗时 |
| :--- | :--- | :--- |
| `moltskin-browser status` | 检查本地服务、个人浏览器、已装 Chromium 内核与运行中窗口 | `~30 ms` |
| `moltskin-browser open [url] [--background]` | 启动或聚焦「个人浏览器」（加 `--background` 后台静默不抢焦点） | `~120 ms` |
| `moltskin-browser profiles [--group 组] [--tag 标签] [--running]` | 列出窗口清单（含面板 `#serial_number`、`group_name`、`tags`、`proxy_summary`） | `~30 ms` |
| `moltskin-browser run [--profile <名\|ID\|#序号>] [--create] [--draft-only] [--session ID] <<'EOF' ... EOF` | 通用批处理脚本（持久 `@N` 引用、`[hidden]` 隐藏上传框、长文自适应拟人输入、`--draft-only` 发布硬锁、`wait_for_human()` 扫码交接） | 视步骤而定 |
| `moltskin-browser site list [--format md\|table\|json]` | 查看全部内置平台与接口（11 平台 185 条动作）+ 检测本机已装官方 CLI（`gh`） | `~20 ms` |
| `moltskin-browser site <平台> <动作> [参数]` | 执行内置结构化站点命令（支持 `--profile`、`--limit`、`--format`、`--proxy`、`--kernel`） | 见下表 |
| `moltskin-browser autofill -p <窗口> [--submit] [--email-otp\|--sms-otp]` | 拟人自动填入已托管账密、6 位 2FA 动态码或绑定邮箱/短信验证码（含防钓鱼跨源拦截） | `~0.8–2.2 s` |
| `moltskin-browser totp -p <窗口> [--platform 平台]` | 基于保存的 `Base32` 或 `otpauth://` 密钥实时生成 6 位 TOTP 动态码 | `~25 ms` |
| `moltskin-browser paste-human -p <窗口> [--selector CSS] [--text 文本 \| --text-file 文件]` | 零剪贴板 `paste` 事件的拟人节奏文本输入 | 视字数而定 |
| `moltskin-browser warmup -p <窗口列表> [--preset social_global\|ecommerce_us\|tech_creator]` | 单窗口或多窗口批量运行 Cookie Robot 养号预热 | 视停留时长 |
| `moltskin-browser broadcast <navigate\|paste_same\|paste_unique\|scroll> [--profiles <窗口列表>]` | 多窗口同步跳转、按窗口差异化拟人输入或同步滚动（支持多标签页自动寻址） | `~0.4–2.5 s` |
| `moltskin-browser arrange [--layout grid\|horizontal\|cascade] [--profiles <窗口列表>]` | 将运行中浏览器窗口按网格、横排或层叠自动排布 | `~80 ms` |
| `moltskin-browser social <stage\|schedule\|fanout\|batch\|list\|run\|pause\|resume\|delete>` | 社媒日历媒体入库、单窗定时发帖、多窗错峰群发（`fanout`）与紧急暂停/恢复 | `~40–300 ms` |
| `moltskin-browser install-skills [--with-mcp] [--toolset core\|full]` | 一键安装 `~/.local/bin/moltskin-browser`、配置用户 `PATH`，并向各大 Agent 注册 Skill + MCP | `~50 ms` |
| `moltskin-browser install-mcp` / `moltskin-browser help [模块]` | 单独写入 MCP 配置或打印批处理脚本 API 速查（`profiles\|tabs\|inspect\|interact\|social\|util`） | `~20 ms` |

**通用输出格式参数（`site` 命令）**：
- `--format json`（默认）：结构化 JSON，最省 AI Token；
- `--format table`：终端对齐列表，适合命令行阅读与截图；
- `--format md`：Markdown 表格，可直接粘贴进文档/Notion。

---

## 三、可选平台快捷命令速查（11 平台 · 185 条动作）

> **扩展与容错机制**：运行 `moltskin-browser site list` 可查看全部 11 个内置平台（含 Threads、Facebook 共 185 条动作）。内置 5 层采集降级链路，网站改版时自动回退通用 `snapshot_page` 语义快照，并支持通过 `~/.moltskin/adapters/*.py` 免重编热扩展（详见 [SITE_ADAPTERS.md](../SITE_ADAPTERS.md)）。任意未收录网站可直接使用 `moltskin-browser run` 或通用 MCP 原语驱动。
>
> 支持平台简称别名：`yt`→`youtube`、`twitter`→`x`、`ig`/`ins`→`instagram`、`li`→`linkedin`、`amz`→`amazon`、`th`→`threads`、`fb`/`meta`→`facebook`、`gh`→`github`、`hackernews`→`hn`。

### 1. YouTube (`youtube` / `yt`) — 5 条
| 命令 | 功能 | 登录要求 | 典型耗时（冷启动 / 复用新页 / 同页复用） |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site youtube search "<词>"` | 搜索视频（标题、频道、时长、播放量、链接） | 免登录 | `~3.2s` / `~1.6s` / `~96ms` |
| `moltskin-browser site youtube trending` | 热门趋势视频榜 | 免登录 | `~3.2s` / `~1.5s` / `~120ms` |
| `moltskin-browser site youtube channel "@handle"` | 频道画像（频道名、简介、近期视频列表） | 免登录 | `~3.5–8s` / `~1.6s` |
| `moltskin-browser site youtube transcript "<URL或ID>"` | 提取视频元信息与字幕逐字稿（json3/XML） | 免登录 | `~3–6s` / `~1.8s` |
| `moltskin-browser site youtube comments "<URL或ID>"` | 抓取高赞评论区与点赞数 | 免登录 | `~3.5–6s` / `~2.0s` |

### 2. TikTok (`tiktok`) — 4 条
| 命令 | 功能 | 登录要求 | 典型耗时（冷启动 / 复用） |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site tiktok profile "@handle"` | 达人画像（粉丝数、总获赞、简介、近期视频） | 免登录 | `~3.5s` / **`~109ms`** |
| `moltskin-browser site tiktok video "<URL>"` | 单条视频详情（作者、文案、点赞/评论/分享） | 免登录 | `~3.5s` / `~1.5s` |
| `moltskin-browser site tiktok search "<词>"` | 搜索 TikTok 视频 | 部分需登录 | `~3.8s` / `~1.8s` |
| `moltskin-browser site tiktok feed` | 推荐流浏览提取 | 免登录 | `~3.5s` / `~1.5s` |

### 3. X / Twitter (`x` / `twitter`) — 4 条
| 命令 | 功能 | 登录要求 | 典型耗时（冷启动 / 复用） |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site x search "<词>"` | 实时推文搜索（作者、正文、赞/转/评） | 需登录 1 次 | `~4.0s` / `~1.6s` |
| `moltskin-browser site x home` | 时间线推荐流 | 需登录 1 次 | `~3.8s` / `~1.4s` |
| `moltskin-browser site x profile "@handle"` | 博主画像（简介、粉丝/关注、近期推文） | 需登录 1 次 | `~3.8s` / `~1.5s` |
| `moltskin-browser site x thread "<推文URL>"` | 提取整条长推 Thread 与热门回复 | 需登录 1 次 | `~4.0s` / `~1.6s` |

### 4. Instagram (`instagram` / `ig`) — 3 条
| 命令 | 功能 | 登录要求 | 典型耗时（冷启动 / 复用） |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site ig profile "@handle"` | 博主主页（帖子/粉丝/关注数、简介、近期作品） | 需登录 1 次 | `~3.8s` / `~1.5s` |
| `moltskin-browser site ig search "<标签>"` | 按 Hashtag 浏览热门帖子 | 需登录 1 次 | `~3.8s` / `~1.6s` |
| `moltskin-browser site ig post "<URL>"` | 单条帖子/Reel 链接与文案提取 | 需登录 1 次 | `~3.5s` / `~1.5s` |

### 5. LinkedIn (`linkedin` / `li`) — 3 条
| 命令 | 功能 | 登录要求 | 典型耗时（冷启动 / 复用） |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site linkedin search "<词>"` | 综合搜索人脉与公司 | 需登录 1 次 | `~4.0s` / `~1.8s` |
| `moltskin-browser site linkedin jobs "<职位>"` | 招聘职位检索 | 免登录/登录更全 | `~3.8s` / `~1.6s` |
| `moltskin-browser site linkedin profile "<URL>"` | 个人主页（姓名、头衔、地区） | 需登录 1 次 | `~3.8s` / `~1.6s` |

### 6. Amazon (`amazon` / `amz`) — 2 条
> 默认自动使用独立侦察窗口 `cli-amazon`，绝不触碰你的主力卖家店铺窗口。

| 命令 | 功能 | 登录要求 | 实测耗时（冷启动 / 复用新词 / 同页复用） |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site amazon search "<词>"` | 商品搜索（ASIN、价格、评分、评论数、是否广告） | 免登录 | **`4,577ms`** / **`1,401ms`** / **`235ms`** |
| `moltskin-browser site amazon product <ASIN>` | 单品深度解析（品牌、价格、评分、库存、五点卖点） | 免登录 | `~4.5s` / `~1.5s` |

### 7. Reddit (`reddit`) — 2 条
| 命令 | 功能 | 登录要求 | 典型耗时（冷启动 / 复用） |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site reddit search "<词>"` | 全站帖子搜索 | 视出口 IP 需登录 | `~3.2s` / `~1.5s` |
| `moltskin-browser site reddit hot [板块名]` | 热门帖或指定 Subreddit 热榜 | 视出口 IP 需登录 | `~3.0s` / `~1.4s` |

### 8. GitHub (`github` / `gh`) — 3 条
| 命令 | 功能 | 登录要求 | 典型耗时 |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site github repo <owner/name>` | 仓库详情（Star/Fork/License/最新 Release/Topics） | 免登录 | **`~300–600ms`**（Fast API） |
| `moltskin-browser site github search "<词>"` | 仓库按 Star 搜索 | 免登录 | **`~300–600ms`**（Fast API） |
| `moltskin-browser site github trending` | GitHub 今日趋势榜 | 免登录 | **`~2.9s`**（冷启动）/ `~1.1s`（复用） |

### 9. Hacker News (`hn`) — 2 条
| 命令 | 功能 | 登录要求 | 实测耗时 |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site hn top` | 首页热榜（标题、分数、评论数、原链接） | 免登录 | **`~809ms`**（Fast API） |
| `moltskin-browser site hn search "<词>"` | 历史与最新文章检索 | 免登录 | **`~755ms`**（Fast API） |

### 10. Threads (`threads` / `th`) — 7 条
| 命令 | 功能 | 登录要求 | 典型耗时（冷启动 / 复用） |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site threads profile "@handle"` | 博主主页与近期 Threads 动态 | 可选登录 | `~3.5s` / `~1.4s` |
| `moltskin-browser site threads search "<词>"` | 搜索话题动态（另含 `post`、`replies`、`reposts`、`recent`、`search_users`） | 需登录 1 次 | `~3.8s` / `~1.6s` |

### 11. Facebook (`facebook` / `fb`) — 26 条
| 命令 | 功能 | 登录要求 | 典型耗时（冷启动 / 复用） |
| :--- | :--- | :--- | :--- |
| `moltskin-browser site fb page "<主页名>"` | 公共主页动态、视频、Reels、活动与评价提取 | 可选登录 | `~3.8s` / `~1.5s` |
| `moltskin-browser site fb search "<词>"` | 搜索帖子、主页、群组、Marketplace 与广告资料库（`ad_library` 等） | 需登录 1 次 | `~4.0s` / `~1.7s` |
