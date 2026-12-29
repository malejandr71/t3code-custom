# Moltskin 贡献指南

[English](../../CONTRIBUTING.md) | **简体中文**

感谢你关注并参与 **Moltskin** 开源共建！Moltskin 是一个本地优先、MIT 协议开源的多环境指纹隔离与 AI 浏览器工作台，由自研定制 Chromium C++ 内核（`chromium/patches/0001`–`0010`）、本地 FastAPI 控制服务（`moltskin/`）、零构建桌面控制面板（`web/`）以及 Node.js SDK / CLI（`packages/js/`）组成。

---

## 如何认领与参与开发

- **小改动无需等待分配（Assignment）**：对于明确的 Bug 修复、文档/多语言完善、补充单测或范围清晰的小型增强，可以直接在对应 [Issue](https://github.com/yushui2022/Moltskin-Browser/issues) 下留言说明，或直接提交 Draft PR，无需等待维护者手动分配。
- **大型改动请先沟通**：如果你计划提交大范围架构重构、新增 Chromium C++ 补丁、或破坏性 API / 数据库结构变更，请先在 [GitHub Discussions](https://github.com/yushui2022/Moltskin-Browser/discussions)、Issue 或官方 [Discord 社区](https://discord.gg/KaRR3RXVB) 中简述方案，避免返工。
- **欢迎优先贡献的方向**：
  - 跨平台系统适配与体验打磨（`platforms/windows.py`、`platforms/linux.py`、`platforms/macos.py`）
  - 桌面面板交互优化与 19 语言翻译校对（`web/js/`、`web/i18n/*.json`）
  - CLI、MCP 与 JS SDK 易用性改进（`moltskin/cli.py`、`packages/js/`）
  - 只读平台适配器扩展（[docs/SITE_ADAPTERS.md](../SITE_ADAPTERS.md)）
  - 离线单测与原生内核回归测试覆盖（`tests/`）

---

## 仓库目录导航

| 目录 | 职责说明 |
| :--- | :--- |
| `chromium/` | 10 组正交 C++ 补丁（`0001`–`0010`）、`kernels_catalog.json`、20 维指纹基准探针（`benchmark_fingerprint.py`）、上游 rebase 与编译脚本 |
| `moltskin/` | 本地 FastAPI 控制服务（`services/core/`、`services/routers/`）、CLI（`cli.py`）、MCP 服务（`services/core/mcp_server.py`）、内置侧边 Agent、环境/代理/凭证/同步逻辑 |
| `web/` | 零构建桌面控制台（`index.html`、`js/*.js`、`css/`、`i18n.js` 及 19 套 `i18n/*.json` 语言包） |
| `packages/js/` | 官方 Node.js SDK 与 `moltskin-browser` npm CLI 包 |
| `platforms/` | 操作系统适配层（`macos.py`、`windows.py`、`linux.py`、`posix.py`、`locks.py`） |
| `skills/` | 外部 AI Agent 技能说明书（`skills/moltskin-browser/SKILL.md`） |
| `tests/` | 离线单元测试 / 安全边界 / 契约测试，以及原生 Chromium 集成测试 |
| `docs/` | 架构文档（[ARCHITECTURE.md](../ARCHITECTURE.md)）、API 文档（[API.md](../API.md)）、CLI 参考（[cli-reference.zh-CN.md](cli-reference.zh-CN.md)）、验证报告与多语言镜像 |

---

## 本地开发环境搭建

```bash
uv venv .venv --python 3.12
uv pip install --python .venv/bin/python -r requirements-dev.txt
uv run uvicorn moltskin.services.core.main:app --host 127.0.0.1 --port 8765
```

- 桌面控制面板：<http://127.0.0.1:8765>
- 交互式 OpenAPI 文档：<http://127.0.0.1:8765/docs>
- **数据隔离提示**：切勿直接用个人真实 `data/moltskin.db` 或正在运行的 `127.0.0.1:8765` 服务跑实验脚本或测试；请使用 pytest 临时目录，或通过独立的 `MOLTSKIN_DATA_DIR` 隔离数据。

### 从源码编译自研 Chromium 内核（可选）

绝大多数 Python 后端、Web 面板、CLI、MCP 与 JS SDK 贡献都**不需要**本地编译 Chromium。如果你需要修改 C++ 补丁或构建桌面内核，请参考：

- **macOS / Linux**：[chromium-README.zh-CN.md](chromium-README.zh-CN.md) 与 [chromium/build_linux.py](../../chromium/build_linux.py)
- **Windows x64**：[WINDOWS_AGENT_GUIDE.md](../../WINDOWS_AGENT_GUIDE.md) 与 [chromium/build_windows.py](../../chromium/build_windows.py)
- **上游安全跟进与 rebase SLA**：[chromium/UPSTREAM_SLA.md](../../chromium/UPSTREAM_SLA.md)

---

## 提交 PR 前的必跑检查

请在发起或更新 PR 前，在本地执行与 `.github/workflows/ci.yml` 一致的检查命令：

```bash
# 1. Python 静态检查（E9 语法/运行错误与 F pyflakes）
uv tool run ruff check --select E9,F chromium moltskin tests scripts

# 2. Python 字节码编译检查
uv run python -m compileall -q chromium moltskin tests scripts

# 3. 离线 Python 测试集（无需本地 Chromium 内核，也不触发系统钥匙串弹窗）
MOLTSKIN_CHROMIUM_BINARY=/nonexistent MOLTSKIN_KEY_BACKEND=file uv run pytest -q tests

# 4. 前端面板 JS 语法检查（修改 web/ 时必跑）
for f in web/i18n.js web/js/*.js; do node --check "$f"; done

# 5. JS SDK 与 CLI 测试（修改 packages/js/ 或 kernels_catalog.json 时必跑）
npm --prefix packages/js test
```

> **快速迭代建议**：开发期间可先单独跑相关测试文件，例如 `tests/test_docs_consistency.py`、`tests/test_profile_contract.py`、`tests/test_i18n_english_completeness.py`、`tests/test_panel_assets.py`、`tests/test_kernel_manager.py`、`tests/test_security_hardening_p0.py`，准备推送前再跑完整离线测试集。

### 原生 Chromium 验证（可选）

如果本机已安装 Moltskin Chromium 内核，且本次改动涉及启动参数、指纹预设或 C++ 补丁，建议补充运行：

```bash
MOLTSKIN_TEST_NATIVE_BROWSERS=1 MOLTSKIN_KEY_BACKEND=file uv run pytest -q tests/test_chromium_webdriver.py tests/test_chromium_platform.py
python3 scripts/verify_moltskin.py
```

---

## 项目工程红线与必须遵守的约束

以下是 Moltskin 的核心工程不变量，触碰这些红线的 PR 将无法直接合入：

### 1. 防关联与指纹一致性红线
- **严禁削弱原生 TLS/JA3/JA4**：禁止使用 `--cipher-suite-blacklist` 或人为裁剪 BoringSSL 标准密码套件/扩展。
- **严禁伪造跨大版本 UA**：`ua_versions` 与环境预设必须与本机实际安装的 Chromium 内核匹配，不得在旧/新内核上硬写不兼容的 Chrome 主版本号。
- **保持多表面自洽**：确保 `Window`、`Worker`、Client Hints（`Sec-CH-UA*`）、WebGL、屏幕/DPR、时区/语言与字体之间一致；凡是有 C++ 原生补丁能力（`chromium/patches/0001`–`0010`）的表面，不要退回脆弱的纯 JS Hook。
- **严禁加入签名逆向或验证码绕过**：不逆向或内置第三方平台请求签名算法（如 `a_bogus`、`x-s`）及验证码破解器（详见 [SECURITY.md](../../SECURITY.md)）。

### 2. 多文件同步约束（CI 自动校验）
以下多份文件是有意保持镜像同步的，修改其中一处时必须同步更新对应副本并通过测试：

- **SQLite `profiles` 表结构**（`moltskin/services/core/db.py`）：保持 `CREATE TABLE profiles`、`_migrate()` 与 `profiles__new` 列定义完全一致；变更环境字段时同步更新 `PROFILE_FORMAT_VERSION` 与 `tests/test_profile_contract.py`。
- **桌面面板多语言**（`web/i18n/*.json`）：新增或修改界面文案时同步维护全部 19 个语言文件，并通过 `tests/test_i18n_english_completeness.py` 与 `tests/test_panel_assets.py`。
- **外部 Agent `SKILL.md`**：保持 `skills/moltskin-browser/SKILL.md` 与 `moltskin/_skills/moltskin-browser/SKILL.md` 字节级一致（`tests/test_agent_control_upgrades.py`）。
- **内核清单 `kernels_catalog.json`**：保持 `chromium/kernels_catalog.json`、`moltskin/_chromium/kernels_catalog.json` 与 `packages/js/kernels_catalog.json` 字节级一致（`tests/test_kernel_manager.py` 与 `tests/test_docs_consistency.py`）。
- **文档与指标防漂移**：若改动影响补丁统计、原生能力项数、MCP 工具数、FastAPI Router 数或包版本号，需同步更新对应文档并通过 `tests/test_docs_consistency.py`。

### 3. 安全边界与安全类 Issue / PR 准则
- 提交安全相关 Issue 或加固 PR 前，请先阅读 [SECURITY.md](../../SECURITY.md)。
- Moltskin 的定位是**本地单用户桌面工作台**（监听 `127.0.0.1`，配合 Host/Origin/Fetch-Metadata/Bearer/RBAC 多重校验）。
- 安全类报告和 PR 必须在该威胁模型下提供**具体、可复现的真实影响**；请勿直接搬运静态扫描器误报，也不要为了“形式上通过扫描”而破坏合理的本地功能（例如本地/局域网 Webhook、用户显式配置的前置代理、或文档中声明的兼容回退策略）。
- 发现敏感安全漏洞请先私下联系维护者，不要直接公开披露或附带真实凭证。

### 4. 严禁提交的内容
- 构建产物与安装包（`dist/`、`out/`、`*.dmg`、`*.exe`、`*.zip`、`*.apk`）
- 本地环境数据与数据库（`data/`）
- 任何真实代理密码、Cookie、密码库明文或 API Key

---

## 代码规范与 PR 要求

- **单一职责**：每个 PR 只聚焦一个清晰的问题或特性，便于审阅与回滚。
- **测试先行**：行为变更必须附带对应的单元测试或回归测试。
- **Python 规范**：使用 Python 3.10+ 类型注解并统一加 `from __future__ import annotations`；保持运行期依赖精简并兼顾跨平台（`platforms/`）。
- **前端面板（`web/`）**：原生 HTML/CSS/JS，保持零构建步骤。
- **日志脱敏**：严禁在日志、异常或响应中打印代理密码、Vault 秘钥、Cookie 或 Bearer/API Token。
- **文档实事求是**：同步维护 [README.md](../../README.md)、[README.zh-CN.md](README.zh-CN.md) 与 [fingerprint-coverage.zh-CN.md](fingerprint-coverage.zh-CN.md) 时，只描述经验证的技术机制与覆盖范围，不做未经证实的效果承诺。
- **填写 PR 模板**：请如实勾选 [PR 模板](../../.github/PULL_REQUEST_TEMPLATE.md) 并写明你在本地实际执行过的验证命令。
