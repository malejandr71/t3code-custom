# Moltskin Windows (x64) 移植、内核编译与打包执行指南（供 Windows Agent 阅读）

本文档面向运行在 **Windows 11 x64** 开发/编译机上的 AI Coding Agent。请在拉取仓库最新 `main` 分支后，严格按本指南的 5 个阶段依次执行，完成 Moltskin 指纹浏览器的 Windows 原生内核编译、Python 宿主层适配、实机指纹回归测试与安装包封装。

---

## 0. 铁律与仓库协作规范（必读）

1. **严禁分叉独立分支，统一在 `main` 主干维护**
   - **不要**创建独立的 `windows` 分支长期分叉。所有改动必须与现有的 macOS / Linux 逻辑和平共存于 `main` 分支。
   - C++ 内核层统一使用 `#if BUILDFLAG(IS_WIN)`（或 `#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_WIN)`）隔离平台差异，并导出为编号递增的补丁文件（`chromium/patches/0040-windows-support.patch`）。
   - Python 宿主层优先集中在 `platforms/windows.py` 实现，其余零星窗口调用使用 `if sys.platform == "darwin": ... elif sys.platform == "win32": ...`，**严禁删除或破坏任何现有 `darwin` / `posix` 分支代码**。
2. **禁止提交构建产物与敏感数据**
   - 严禁将 `dist/`、`out/`、`*.exe`、`*.dll`、`*.pdb`、本地浏览器 `profiles/` 数据目录、真实代理账密或 API Key 提交到 Git。
3. **保持依赖轻量**
   - Windows 进程与窗口控制优先使用 Python 标准库 `ctypes`（`kernel32` / `user32` / `psapi`），避免引入笨重的平台专属二进制扩展。

---

## Phase 1：Windows 编译环境与 Chromium 158 源码基线准备

### 1.1 工具链要求
- **操作系统**：Windows 11 x64（建议内存 ≥ 32 GB，推荐 64 GB；NVMe SSD 可用空间 ≥ 250 GB，文件系统 NTFS）。
- **Visual Studio 2022**：安装工作负载 **Desktop development with C++**，并勾选：
  - MSVC v143 C++ x64/x86 build tools
  - C++ ATL / C++ MFC for latest v143 build tools
- **Windows 11 SDK**：版本 `10.0.22621.0` 或 `10.0.26100.0` 以上（**必须在控制面板「修改」Windows SDK 安装项，勾选 `Debugging Tools for Windows`**，否则 GN 会报错找不到 `cdb.exe`）。
- **depot_tools**：解压至例如 `C:\src\depot_tools` 并置于 `PATH` 最前，设置系统环境变量：
  ```powershell
  $env:DEPOT_TOOLS_WIN_TOOLCHAIN = "0"
  [Environment]::SetEnvironmentVariable("DEPOT_TOOLS_WIN_TOOLCHAIN", "0", "User")
  ```
- **Python 包管理器**：安装 `uv`（项目使用 `uv run pytest` 与 `uv tool run ruff`）。

### 1.2 检出精确匹配的 Chromium 基线版本
读取仓库内 `chromium/upstream.json`，当前基线固定为：
- **Chromium Version**：`158.0.8127.88`
- **Baseline Commit**：`0cefb18236a23db1ebb6b2bc040fbbaf8cbe759e`

在编译目录（如 `C:\chromium-baseline`）拉取源码并对齐 commit：
```powershell
mkdir C:\chromium-baseline
cd C:\chromium-baseline
fetch --nohooks chromium
cd src
git fetch origin 0cefb18236a23db1ebb6b2bc040fbbaf8cbe759e --depth=1
git checkout -B moltskin-win 0cefb18236a23db1ebb6b2bc040fbbaf8cbe759e
gclient sync --with_branch_heads --with_tags -D
```

### 1.3 依次打入现有 39 个内核补丁（`0001`–`0039`）
仓库 `chromium/patches/0001-*.patch` 至 `0039-*.patch` 中：
- 36 个补丁位于跨平台的 `third_party/blink/`、`content/`、`components/`、`chrome/browser/ui/views/`，在 Windows 上直接编译生效；
- 3 个涉及 macOS `.mm` 文件的改动在 Windows GN 构建中会被自动跳过，不会引发编译错误。

按文件名顺序应用全部 39 个补丁（遇到纯 `diff` 格式补丁可用 `git apply --index` + `git commit`，遇到 `git format-patch` 格式可用 `git am`）：
```powershell
Get-ChildItem "<MOLTSKIN_REPO>\chromium\patches\*.patch" | Sort-Object Name | ForEach-Object {
    Write-Host "Applying $($_.Name)..."
    git apply --index --whitespace=nowarn $_.FullName
    if ($LASTEXITCODE -ne 0) { throw "Failed on $($_.Name)" }
    git commit -m "Apply $($_.BaseName)"
}
```

---

## Phase 2：编写并导出 `0040-windows-support.patch` 并编译内核

### 2.1 需要修改的 4 个 C++ 文件（打通 Windows 面板路由与能力上报）
早期补丁 `0002` 与 `0003` 将部分桌面特性限定在了 `#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)`。请在 Chromium 源码中修改以下 **4 个文件**，将对应的宏扩展为 `#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_WIN)`：

1. **`chrome/app/chrome_main_delegate.cc`**
   - 在 `HandleVersionSwitches()` 内（上游 Chromium 158 已包含 `#if BUILDFLAG(IS_WIN) base::RouteStdioToConsole(false);`），将：
     ```cpp
     #if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)
           puts("moltskin-panel");
           puts("moltskin-toolbar");
           puts("moltskin-workbench-button");
     #endif
     ```
     改为：
     ```cpp
     #if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_WIN)
           puts("moltskin-panel");
           puts("moltskin-toolbar");
           puts("moltskin-workbench-button");
     #endif
     ```
     > 注意：`moltskin-dock-badge` 保持 `#if BUILDFLAG(IS_MAC)` 不变（`chromium/native.py` 的 `DESKTOP_CAPABILITIES` 不要求 Windows 上报 `moltskin-dock-badge`）。

2. **`chrome/browser/ui/navigator/browser_navigator.cc`**
   - 将 `NavigateImpl` 中调用 `startup::ResolveMoltskinPanelURL(&params->url);` 外层的 `#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)` 加上 `|| BUILDFLAG(IS_WIN)`。

3. **`chrome/browser/ui/startup/url_util.cc`**
   - 将 `ValidateLaunchUrlWebUnsafe` 中放行 `kMoltskinPanelURL`（`chrome://moltskin/`）外层的 `#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)` 加上 `|| BUILDFLAG(IS_WIN)`。

4. **`chrome/browser/ui/views/toolbar/toolbar_view.cc`**
   - 将文件中控制 `MoltskinToolbarIcon()` 与右上角工作台按钮创建/布局的 **3 处** `#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)` 全部加上 `|| BUILDFLAG(IS_WIN)`（同步更新对应的 `#endif` 注释）。

5. **（可选核验）Windows 字体过滤兜底检查**
   - 补丁 `0026` 已在跨平台的 `font_cache.cc`、`font_face_set.cc`、`local_font_face_source.cc` 接入 `IsMoltskinFontAllowed()`，且 `skia/font_cache_skia.cc` 的 `FontCache::GetLastResortFallbackFont` 在 `IS_WIN` 下已使用 `AlternateFontName::kLastResort`。实测开启 `--moltskin-font-filter=windows` 或跨平台模拟 Android/iOS/macOS 时，确保页面不崩溃且非白名单宿主字体（如 `Microsoft YaHei`、`SimSun` 在非中文画像下）按预期被过滤。

6. **导出补丁回写到 Moltskin 仓库**
   - 提交上述改动并导出为 `<MOLTSKIN_REPO>\chromium\patches\0040-windows-support.patch`（使用 `git format-patch -1 --stdout > ...`）。

### 2.2 生成 GN 配置并编译 `chrome.exe`
参照仓库 `chromium/args.gn`，创建 `out\Moltskin\args.gn`：
```gn
is_debug = false
symbol_level = 0
dcheck_always_on = false
is_component_build = false
target_cpu = "x64"
proprietary_codecs = true
ffmpeg_branding = "Chrome"
enable_nacl = false
```
执行编译：
```powershell
gn gen out\Moltskin
autoninja -C out\Moltskin chrome
```

### 2.3 内核二进制第一关验收
在 PowerShell 中运行管道捕获测试，确认 `DESKTOP_CAPABILITIES`（定义于 `chromium/native.py`）全部输出：
```powershell
python -c "import subprocess; r = subprocess.run([r'C:\chromium-baseline\src\out\Moltskin\chrome.exe', '--version', '--moltskin-capabilities'], capture_output=True, text=True); print(r.stdout)"
```
输出首行必须包含版本号 `158.0.8127.88`，后续行必须包含 `moltskin-disable-local-font-access`、`moltskin-cdp-stealth`、`moltskin-port-scan-protection`、`moltskin-mobile`、`moltskin-panel`、`moltskin-toolbar` 等全部 26 项桌面能力。

---

## Phase 3：完成 Python 宿主适配层（`platforms/windows.py` 与 Win32 窗口控制）

### Task 3.1：完整实现 `platforms/windows.py`
仓库已预留好完整的抽象基类 `platforms/base.py` 与占位文件 `platforms/windows.py`。请在不改动 `platforms/macos.py` 和 `platforms/posix.py` 的前提下，完整实现 `WindowsPlatform`：

1. **开启开关**：
   - 设置 `supports_chromium = True`，`unsupported_chromium_message = ""`。
2. **默认内核路径查找 (`default_chromium_binary`)**：
   - 优先读取环境变量 `MOLTSKIN_CHROMIUM_BINARY`；
   - 其次依次探测打包相对目录（如 `<repo_or_dist>/Chromium/chrome.exe`、`<repo_or_dist>/Application/chrome.exe`）以及 `%LOCALAPPDATA%\Moltskin\Chromium\chrome.exe`。
3. **进程存活、枚举与命令行读取（纯 `ctypes` 实现）**：
   - `pid_alive(pid)`：通过 `kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION=0x1000, False, pid)` + `GetExitCodeProcess` 判断退出码等于 `STILL_ACTIVE (259)`。
   - `process_executable(pid)`：调用 `QueryFullProcessImageNameW` 返回可执行文件名（如 `"chrome.exe"`）。
   - `process_command(pid)` 与 `process_list()`：可通过 PowerShell / WMI（`Get-CimInstance Win32_Process -Filter "ProcessId = ..."` 或枚举 `Name = 'chrome.exe'` 的 `ProcessId, CommandLine`）或 Win32 PEB 读取完整命令行，确保 `matches_process(profile_dir, pid)` 能准确匹配 `--user-data-dir=<profile_dir.resolve()>`（注意 Windows 路径大小写与引号处理，Chromium 在 Windows 下可能给含空格的 `--user-data-dir="..."` 加双引号！）。
4. **优雅停止与强杀 (`send_stop` / `send_kill`)**：
   - **`send_stop(pid, engine)`（极其关键，关系到 Cookie 与登录态落盘！）**：
     - 不要直接 `TerminateProcess`！先通过 `user32.EnumWindows` 找出 `GetWindowThreadProcessId` 等于 `pid` 的所有顶层窗口句柄 `HWND`，发送 `PostMessageW(hwnd, WM_CLOSE=0x0010, 0, 0)`，让 Chromium 正常走退出流程把 SQLite Cookies / LocalStorage 刷入磁盘（`launcher.py` 已有等待超时后才调 `send_kill` 的兜底机制）。若该进程为无头模式无顶层窗口，再降级使用 `TerminateProcess` 或 CDP `Browser.close`。
   - **`send_kill(pid)`**：调用 `OpenProcess(PROCESS_TERMINATE=0x0001, False, pid)` + `TerminateProcess(handle, 1)`。
5. **Windows 用户目录锁检测（重要平台差异！）**：
   - **注意**：Chromium 在 macOS/Linux 上创建软链接 `SingletonLock -> hostname-pid`；**但在 Windows 上，Chromium 不创建 `SingletonLock` 软链接，而是以独占模式打开并锁住 `user_data / "lockfile"`！**
   - `chromium_owns_directory(user_data)`：
     - 若 `lockfile = user_data / "lockfile"` 不存在，返回 `False`；
     - 尝试用 `kernel32.CreateFileW(str(lockfile), GENERIC_READ | GENERIC_WRITE, 0, ...)`（`dwShareMode = 0` 不允许共享）打开后再立即关闭句柄：若失败且 `GetLastError() == 32` (`ERROR_SHARING_VIOLATION`)，说明有活着的 Chromium 进程正独占持有该目录，返回 `True`；若能成功独占打开说明只是上次崩溃残留的死文件，关闭句柄并返回 `False`！
   - `owns_lock(profile_dir, pid)`：结合 `pid_alive(pid)`、`chromium_owns_directory(profile_dir)` 与 `matches_process(profile_dir, pid)` 返回布尔值。
6. **时区与独立凭据参数**：
   - `launch_environment(timezone)`：传入 `{"TZ": timezone}`（Chromium ICU 在 Windows 下同样读取 `TZ` 环境变量覆盖渲染进程默认时区，见现有 `test_chromium_timezone.py` 验证）。
   - `disposable_keychain_args()`：Windows 使用 DPAPI 绑定本机当前用户加密 `Local State` 的 `os_crypt`，单机使用传 `[]` 即可。

### Task 3.2：补齐 3 处 Win32 桌面窗口控制分支
搜索仓库中现有的 `sys.platform == "darwin"` / `sys.platform != "darwin"`，在不改动 `darwin` 逻辑的前提下增加 `win32` 分支：

1. **`moltskin/services/core/window_manager.py`（多窗口宫格平铺与置顶）**
   - `_read_profile_pid(profile_dir)`：在 `sys.platform == "win32"` 时，通过数据库会话或 `host_platform.process_list()` 查找持有 `--user-data-dir=<profile_dir>` 的主浏览器进程 `pid`。
   - 新增 `_raise_windows_browser_pids(pids)` 并在 `arrange_browser_windows()` 末尾调用：
     - 使用 `user32.EnumWindows` 找到属于目标 `pids` 且 `IsWindowVisible(hwnd)` 的顶层窗口；
     - 若 `IsIconic(hwnd)` 则调用 `ShowWindow(hwnd, SW_RESTORE=9)`；
     - 调用 `SetWindowPos(hwnd, HWND_TOP, ...)` + `SetForegroundWindow(hwnd)`（可使用 `keybd_event(0,0,0,0)` 或 `AttachThreadInput` 解除 Windows 前台窗口抢占限制），确保用户在网页控制台点击「宫格自动平铺」后，所有被排列的 `Moltskin Browser` 窗口立即置顶呈现。
2. **`moltskin/services/core/launcher.py` 与 `moltskin/services/core/live_view.py`（内嵌操控的「收起桌面窗 / 显示桌面窗」与遮挡防卡死）**
   - 检查 `launcher.py`（约 146、172、208 行）与 `live_view.py`（约 604 行）的 `darwin` 窗口隐藏/恢复辅助函数：
     - 注意在 Windows 上，最小化窗口（`SW_MINIMIZE`）同样可能暂停部分合成器帧率；若启用了 `--disable-backgrounding-occluded-windows`（`chromium.py` 已传），「收起桌面窗」在 Windows 上可将窗口移至屏幕可见区外或置底，点击「显示桌面窗」再恢复原位并 `SetForegroundWindow`。
3. **`chromium/open_panel.py`（桌面面板一键启动器）**
   - 补齐 `sys.platform == "win32"` 下的面板进程拉起与单实例前置逻辑，使 `python chromium/open_panel.py` 在 Windows 下也能直接弹出无地址栏的原生感桌面管理窗。

---

## Phase 4：全量自动化测试与实机验收清单

设置环境变量指向刚编好的 `chrome.exe` 后，在仓库根目录运行验证：

```powershell
$env:MOLTSKIN_CHROMIUM_BINARY = "C:\chromium-baseline\src\out\Moltskin\chrome.exe"

# 1. 静态检查与前端脚本语法检查
uv tool run ruff check --select E9,F chromium moltskin tests
node --check web/i18n.js

# 2. 核心单元与 API 回归测试
uv run pytest -q tests/test_ecommerce_upgrade.py tests/test_vault.py tests/test_fetch_models.py

# 3. Chromium 内核指纹与隐身实机回归测试全集
uv run pytest -q tests/test_chromium_*.py
```

**人工/脚本冒烟必查项**：
- [ ] 创建并同时打开 4 个不同代理、不同语言/时区的窗口，关闭窗口再重开，确认 `Cookies` 与 `LocalStorage` 完整保留，且 `status` 在关闭后准确回到 `ready`（无僵尸残留锁）。
- [ ] 新建 Android（Pixel 8）与 iOS（iPhone 16 Pro）移动画像窗口，核验 `matchMedia('(pointer: coarse)') == true`、`navigator.plugins.length == 0`、窗口宽度按手机视口收敛。
- [ ] 点击「窗口排列 → 宫格自动平铺」，确认 4 个 `chrome.exe` 窗口在当前显示器整齐 2×2 平铺并置顶到最前方。
- [ ] 测试「账号密码保险箱」新建凭证、2FA 动态码生成、对运行中窗口一键拟人填入账密。
- [ ] 测试「设置 → 数据 → 清理缓存（保登录态）」在已关闭窗口上正常释放 `Cache / Code Cache` 且保留 `Cookies`。

---

## Phase 5：Windows 绿色便携包与安装包封装（`chromium/windows_bundle.py`）

参考 `chromium/macos_bundle.py` 的做法，新增 **`chromium/windows_bundle.py`**，将编译产物与控制端打包为开箱即用的发行目录 `dist/Moltskin-<version>-Windows-x64/`：

1. **提取精简版 Chromium 运行时到 `dist/.../Chromium/`**（严禁拷入 `*.pdb`、`obj/`、`gen/`，体积应控制在 **200～280 MB** 左右）：
   - `chrome.exe`、`chrome.dll`、`chrome_elf.dll`、`chrome_pwa_launcher.exe`（如有）
   - `icudtl.dat`、`v8_context_snapshot.bin`
   - `resources.pak`、`chrome_100_percent.pak`、`chrome_200_percent.pak`
   - `locales\*.pak`（保留完整多语言包，供 `--moltskin-locale` 切换表单原生校验语种）
   - ANGLE / SwiftShader 图形依赖：`libEGL.dll`、`libGLESv2.dll`、`d3dcompiler_47.dll`、`vk_swiftshader.dll`、`vk_swiftshader_icd.json`、`vulkan-1.dll`、`dxcompiler.dll`、`dxil.dll`（按 `out\Moltskin` 实际生成项拷贝）
2. **拷贝控制面板代码**：
   - `moltskin/`、`platforms/`、`chromium/`（Python 脚本与 `native.py`，不含旧 `.dylib`）、`web/`、`run.py`、`requirements.txt`、`LICENSE`、`README.md`。
3. **生成 Windows 双击启动脚本**：
   - `Setup.bat`：首次运行检测/安装 Python 虚拟环境与依赖；
   - `Start Moltskin.bat`（及可选无黑框 `Start Moltskin.vbs`）：自动注入 `MOLTSKIN_CHROMIUM_BINARY=%~dp0Chromium\chrome.exe`、拉起本地后台服务并打开控制面板窗口。
4. **提交代码**：
   - 将新增/更新的源码文件（`chromium/patches/0040-windows-support.patch`、`platforms/windows.py`、`moltskin/services/core/window_manager.py`、`moltskin/services/core/launcher.py`、`moltskin/services/core/live_view.py`、`chromium/open_panel.py`、`chromium/windows_bundle.py` 及对应测试）提交并推送到 `origin/main`。
