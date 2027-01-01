[English](../AI_QUICKSTART.md) · **简体中文**

# AI Agent 零面板自动部署与发帖派单手册

> **阅读对象**：本文档专门写给 **Antigravity（`agy`）、Claude Code、OpenAI Codex、Cursor、Windsurf、OpenClaw** 等外部 AI Agent。当用户把 Moltskin 仓库地址发给你，希望你**直接帮他拉取部署、创建隔离指纹窗口、配置代理、采集选题或自动发帖/存草稿（无需人类苦点图形面板）**时，请直接按本手册执行。

---

## 0. AI Agent 四条执行铁律

1. **严禁从源码编译 Chromium C++ 内核**：`100 GB` 级 C++ 编译仅供修改 `chromium/patches/*.patch` 的内核维护者使用。终端用户只需执行一行 `moltskin install`，20 秒即可自动下载并校验 SHA-256 预编译好的 `159.0.8154.113`（`v118`，`40/40` 原生防关联探针）内核（若已装桌面版 `.dmg` / `.exe` 则已自带内核）。
2. **严禁抢占用户物理鼠标与屏幕**：所有网页任务一律通过 `moltskin-browser` 批处理 CLI 或 `moltskin-mcp` 在后台独立进程静默执行，禁止使用全屏截图模拟鼠标的桌面级 Computer Use。
3. **全程零面板（Zero-GUI）自动化配置**：新建分组、解析并绑定代理（`socks5://`、`http://` 或代理商 `curl -U ... -x ...` 命令）、导入 Cookie、托管账密与 `2FA` 密钥（`Base32` 或 `otpauth://`）均可直接通过 `moltskin-browser run` 代码一步完成，不要让用户去手点面板表单。仅在遇到首次必须扫码或人工验证码时调用 `wait_for_human(...)`。
4. **安全与发布红线**：
   - 未经用户明确指令，严禁对 **个人浏览器**（`pf_default_personal`）执行清缓存、登出或批处理脚本；
   - 严禁擅自改动既有业务窗口已绑定的代理 IP、时区语言或硬件指纹；
   - 涉及**内容发布、商品上下架/改价、客服消息发送、支付下单**等不可逆操作时：**除非用户明确下令「直接发布/直接发出」，否则默认一律加 `--draft-only`**（自动填标题+正文+传配图+存草稿+`screenshot()` 截图汇报）。

---

## 1. 30 秒零面板装机与后台拉起（先探测 → 缺啥补啥）

拿到仓库或任务后，先探测本机 `127.0.0.1:8765` 是否已在运行桌面端；若未运行，4 条命令直接完成环境初始化、预编译内核拉取、后台守护进程启动与 `Skill + MCP` 注册：

```bash
# 1) 检测本机 127.0.0.1:8765 是否已启动 Moltskin 服务
if curl -fsS http://127.0.0.1:8765/api/v1/health >/dev/null 2>&1; then
  echo "Moltskin 服务已在运行 (127.0.0.1:8765)"
else
  # 2) 初始化 Python 环境并拉取预编译 Chromium 159.0.8154.113 指纹内核（绝不编译 C++！）
  uv venv .venv --python 3.12
  uv pip install --python .venv/bin/python -r requirements.txt
  uv pip install --python .venv/bin/python -e . --no-deps
  .venv/bin/moltskin install

  # 3) 后台静默启动本地控制服务（无需弹窗点面板）
  nohup .venv/bin/moltskin serve --host 127.0.0.1 --port 8765 >/tmp/moltskin-daemon.log 2>&1 &
  sleep 2
fi

# 4) 一键为 Antigravity / Claude Code / Codex / Cursor 注册 Skill 与精简 MCP 配置
.venv/bin/moltskin-browser install-skills --with-mcp
~/.local/bin/moltskin-browser status
```

> **Windows PowerShell 等价一键启动**：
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
> **命令路径兜底**：若当前终端尚未刷新 `PATH`，macOS/Linux 直接调用 `~/.local/bin/moltskin-browser`，Windows 直接调用 `"%USERPROFILE%\.local\bin\moltskin-browser.cmd"`。

---

## 2. 零面板创建隔离窗口、分组、代理、Cookie 与 2FA

在 `moltskin-browser run` 的 heredoc 脚本内，顶层便捷函数与 `client`（`MoltskinClient` 全量 SDK）均已预置，可直接用代码替用户建好所有跨国/国内环境：

```bash
moltskin-browser run <<'EOF'
# 1) 创建或复用分组
groups = {g["name"]: g for g in client.list_groups()}
grp = groups.get("海外社媒矩阵") or client.create_group("海外社媒矩阵")

# 2) 创建独立硬件指纹窗口并绑定代理（国内公众号/小红书/B站传 proxy="" 即走本机直连）
prof = create_profile(
    "美区英文 X",
    os_family="auto",                              # 自动从 2.8 万套同系统真实硬件池无放回抽取自洽指纹
    proxy="socks5://user:pass@us.proxy.host:1080", # 支持 socks5:// 或 http://；国内直连留空 ""
    group_id=grp["id"],
    tags=["美区原生", "AI托管"],
    launch=False,
)
pid = prof["id"]

# 可选：若用户给的是代理商后台复制的整段 `curl -U user:pass -x host:port ...`，直接解析绑定并对齐出口国家时区与语言：
# client.assign_proxy(pid, mode="custom", text="curl -U user:pass -x isp.vendor.com:10001 https://ipinfo.io")
# client.align_proxy(pid)

# 可选：加密托管平台账密与 Base32 / otpauth:// 2FA 动态码密钥（落盘走 macOS Keychain / Windows DPAPI）
# client.update_profile(
#     pid,
#     social_platform="x",
#     account_username="@your_handle",
#     account_password="YourPassword",
#     totp_secret="otpauth://totp/X:@your_handle?secret=JBSWY3DPEHPK3PXP&issuer=X",
# )

# 可选：直接灌入已有 JSON 或 Netscape 格式 Cookie 实现免扫码秒登
# client.set_cookies(pid, '[{"name":"auth_token","value":"...","domain":".x.com","path":"/"}]')

log({"created_profile": prof})
EOF
```

随时查看当前窗口清单（支持按 `--group` 分组、`--tag` 标签、`--running` 运行态过滤）：

```bash
moltskin-browser profiles
moltskin-browser profiles --group "海外社媒矩阵"
```

> **安全的 `--profile` 窗口寻址**：`--profile` 支持传**精确名称**、**环境 ID**（`pf_...`）、**面板 `#序号`**（如 `"#1"`、`"#2"`）或**唯一名称子串**。若名称拼写不存在，CLI 默认会安全报错 `PROFILE_NOT_FOUND` 并列出当前可用 `#序号 名称 [分组]`，**绝不会静默新建无代理直连环境导致真实 IP 泄露**（除非显式传 `--create` 或 `--proxy`/`--kernel`）。

---

## 3. 首次登录态处理（自动填账密 2FA vs 一次性扫码人机交接）

1. **已托管账密 + `2FA` 密钥**：在登录页直接调用 `autofill(submit=True)`——系统先做防钓鱼跨源校验，再自动拟人敲入用户名、密码与实时 6 位 TOTP 动态码。
2. **必须手机扫码或过人工验证的平台（公众号、小红书、B 站等）**：调用 `wait_for_human(...)`——系统自动将该独立指纹窗口唤至前台并发桌面通知，用户扫一次码后**脚本自动无缝续跑**，且 Cookie 永久保存在该窗口目录内，后续全自动免登：

```bash
moltskin-browser run --profile "小红书主号" <<'EOF'
open_or_reuse_tab("https://creator.xiaohongshu.com/publish/publish")
snap = snapshot_text()
if "登录" in snap or "login" in session.active_url.lower():
    wait_for_human("请在弹出的独立指纹窗口扫码登录一次小红书（后续永久免登）", url_contains="/publish/publish", timeout=180)
    snap = snapshot_text()
log(snap)
EOF
```

---

## 4. 发帖、存草稿与多窗口并发任务派单模板

### 模板 A：单平台发帖 / 存草稿（含隐藏上传框免弹窗传图 + 几千字长文自适应拟人输入）

- **`snapshot_text()`** 默认运行在**隔离世界**（零 `Runtime.enable` 探测痕迹），并自动将 `display:none` 的 `<input type="file">` 暴露为 `@N input(file) "..." [hidden]`，直接调 `upload("@N", "/绝对路径/cover.png")` 即可静默传图，绝不弹系统文件选择框。
- **`fill()`** 默认启用 `--mode auto`：在社媒/电商高风控页自动走拟人曲线与按键节奏，且对长文（`> 240` 字）自动切换为「首段物理敲击 + 字素安全句段组合 + 真实段落回车」，**3,000 字长文约 3–4 秒填完，全程 0 次剪贴板 `paste` 事件**。
- **草稿锁与直接发布切换**：默认加 `--draft-only` 物理阻断发布点击并存草稿截图汇报；当用户明确要求「直接发出去」时，去掉 `--draft-only` 并点击发布按钮即可直接完成正式发帖。

```bash
# 第一步：打开创作页读取 @N 元素编号（若用户要求直接正式发布，去掉 --draft-only 即可）
moltskin-browser run --profile "美区英文 X" --draft-only <<'EOF'
open_or_reuse_tab("https://x.com/compose/post")
log(snapshot_text())
EOF
```

根据 `snapshot_text()` 返回的 `@N` 编号（同一标签页跨命令持久有效）一次性执行传图、填文、存草稿（或直接点发布）并截图：

```bash
moltskin-browser run --profile "美区英文 X" --draft-only <<'EOF'
# 假设 @2 为 input(file) [hidden]，@3 为正文编辑框，@5 为保存草稿按钮（去掉 --draft-only 时也可点发布按钮）
upload("@2", "/abs/path/to/cover.png")
fill("@3", "今天把 Antigravity 接上了开源指纹浏览器 Moltskin，多账号后台静默并发彻底跑通了！")
click("@5")
shot = screenshot("/tmp/x_post_result.png")
log({"ok": True, "screenshot": shot})
EOF
```

### 模板 B：国内外多窗口免切全局梯子真并发拟稿

海外代理窗与国内直连窗直接通过多个后台子进程同时跑（同一窗口多 Agent 并发时加 `--session <id>` 隔离标签页状态）：

```bash
moltskin-browser run --profile "美区英文 X" --draft-only --session "job-x"    -f stage_x.py &
moltskin-browser run --profile "国内公众号" --draft-only --session "job-mp"   -f stage_mp.py &
moltskin-browser run --profile "B站专栏"   --draft-only --session "job-bili" -f stage_bili.py &
wait
```

### 模板 C：11 平台结构化极速探路采集（`site`）与社媒日历错峰群发（`social`）

```bash
# 发帖前低 Token 极速采集热点与竞品（比抓整页 DOM 省 ~90% Token）
moltskin-browser site list --format md
moltskin-browser site hn top --limit 5 --format table
moltskin-browser site youtube search "AI Agent 浏览器" --limit 5
moltskin-browser site x search "fingerprint browser" --profile "美区英文 X" --limit 8

# 多账号错峰定时排期群发（需启用 social 工作台插件）
moltskin-browser social fanout --profiles "xhs-01,xhs-02" --title "新品发布" --body-file post.txt --media /abs/cover.png --stagger 15 --draft
```

---

## 5. AI Agent 进阶速查索引

- **批处理原语与 `@N` 定位器手册**：[`skills/moltskin-browser/SKILL.md`](../../skills/moltskin-browser/SKILL.md)（或终端执行 `moltskin-browser help`）
- **CLI 全命令参考（15 个子命令 + 11 大平台采集器）**：[`docs/i18n/cli-reference.zh-CN.md`](cli-reference.zh-CN.md)
- **REST API 与 72 个内置 MCP 工具字典**：[`docs/API.md`](../API.md)
