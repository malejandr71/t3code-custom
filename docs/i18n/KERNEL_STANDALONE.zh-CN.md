[English](../KERNEL_STANDALONE.md) · **简体中文**

# Moltskin 独立内核直连指南（免桌面面板、免后台服务）

如果你**只想使用** Moltskin 自研的 C++ 防关联 Chromium `159.0.8154.113`（`v120`）底层内核，直接接进 **Playwright**、**Puppeteer**、**DrissionPage**、**Selenium**、**Go（Rod/chromedp）**、**Rust** 或你自己的浏览器管理工具——完全不需要安装桌面控制台，也不用启动 FastAPI 守护进程。

目前提供 **3 种零面板、零服务接入方式**，从开箱 SDK 到纯裸二进制任选：

| 方式 | 适用场景 | 免面板 / 免服务 | 自动生成自洽指纹与代理认证桥 |
| :--- | :--- | :---: | :---: |
| **1. Python 独立 SDK**（`pip install moltskin`） | Python + Playwright / `browser-use` / CDP | 是 | 是（`launch_browser`） |
| **2. Node.js 独立 SDK**（`npm install moltskin`） | TypeScript / JS + Playwright / Puppeteer / Stagehand | 是（免 Python、零依赖） | 是（`launchBrowser`） |
| **3. 裸内核二进制 + `--moltskin-*` 参数** | Go / Rust / Java / C# / DrissionPage / 自研调度器 | 是 | 直接传参或用 `moltskin kernel-args` 生成 |

---

## 一、下载三端预编译独立内核（`Chromium 159.0.8154.113 · v120`）

包含全部 10 组正交 C++ 防关联补丁与 V8 `Runtime.enable` 隐身补丁的独立内核压缩包，均已发布在 GitHub Releases [`chromium-kernels`](https://github.com/yushui2022/Moltskin-Browser/releases/tag/chromium-kernels) 标签下（含 **macOS arm64** / **macOS x64** / **Windows x64** / **Linux x64**）：

| 平台 | 独立内核直链 | 体积 | SHA-256 校验值 |
| :--- | :--- | :---: | :--- |
| **macOS (`arm64`)** | [`moltskin-kernel-159.0.8154.113-macos-arm64-v120.tar.gz`](https://github.com/yushui2022/Moltskin-Browser/releases/download/chromium-kernels/moltskin-kernel-159.0.8154.113-macos-arm64-v120.tar.gz) | ~187 MB | `c32a324c186e2a45b2d44003f85758a59a424e1dad3a0f2258c2a342a2fde420` |
| **macOS (`x64`)** | [`moltskin-kernel-159.0.8154.113-macos-x64-v120.tar.gz`](https://github.com/yushui2022/Moltskin-Browser/releases/download/chromium-kernels/moltskin-kernel-159.0.8154.113-macos-x64-v120.tar.gz) | ~207 MB | `57869d6a9a8a0e7749912273bc7c211b1f0f4f5475fd2d150adeba55eebac5ee` |
| **Windows (`x64`)** | [`moltskin-kernel-159.0.8154.113-windows-x64-v120.zip`](https://github.com/yushui2022/Moltskin-Browser/releases/download/chromium-kernels/moltskin-kernel-159.0.8154.113-windows-x64-v120.zip) | ~202 MB | `18ca60b624756e1455c66652b6c91a06a709815c010d42b8b8d24e5cba412014` |
| **Linux (`x86_64`)** | [`moltskin-kernel-159.0.8154.113-linux-x64-v120.tar.gz`](https://github.com/yushui2022/Moltskin-Browser/releases/download/chromium-kernels/moltskin-kernel-159.0.8154.113-linux-x64-v120.tar.gz) | ~203 MB | `6bf70bbc2387ac37ef25eae34334bde5d04e3f04b9f8fe8a5a156fa006abaf23` |

也可以用命令行一键拉取并自动校验 SHA-256（Python / Node.js / 桌面端共享同一份本地内核缓存）：

```bash
pip install moltskin && moltskin install
# 或纯 Node.js 18+（无需 Python）：
npm install moltskin && npx moltskin install
```

解压后可随时自检版本与全部 C++ 补丁能力探针：

```bash
# macOS:   ./Chromium.app/Contents/MacOS/Chromium --version --moltskin-capabilities
# Linux:   ./chrome --version --moltskin-capabilities
# Windows: .\chrome.exe --version --moltskin-capabilities
```

---

## 二、快速接入示例

### 1. Python 独立 SDK（3 行代码，免面板免服务）

`launch_browser()` 会自动解析内核、隔离目录、生成自洽硬件指纹并起本地代理认证桥，直接输出 CDP 地址：

```python
from playwright.sync_api import sync_playwright
from moltskin import launch_browser

with launch_browser(
    profile="us-demo-1",
    proxy="socks5://user:pass@1.2.3.4:1080",
    os_family="auto",          # auto | macos | windows | linux | android | ios
    language="en-US",
    timezone="America/New_York",
) as browser:
    with sync_playwright() as p:
        pw = browser.connect_playwright(p)
        page = pw.contexts[0].pages[0]
        page.goto("https://bot.sannysoft.com")
```

### 2. Node.js / TypeScript 独立 SDK（零 Python、零第三方依赖）

```ts
import { chromium } from "playwright";
import { launchBrowser } from "moltskin";

const moltskin = await launchBrowser({
  profile: "us-demo-1",
  proxy: "socks5://user:pass@proxy.example:1080",
  osFamily: "auto",
});

try {
  const browser = await moltskin.connectPlaywright({ chromium });
  const page = browser.contexts()[0].pages()[0];
  await page.goto("https://bot.sannysoft.com");
} finally {
  await moltskin.close();
}
```

### 3. 裸二进制 + `moltskin kernel-args`（Playwright / Puppeteer / DrissionPage / Go / Rust 通用）

不想手动拼十几个硬件、WebGL、屏幕和噪声参数？只需传一个 `--seed` 和目标系统，就能离线吐出整套自洽的 Chromium 启动参数（支持 `json` / `lines` / `shell` 三种格式）：

```bash
moltskin kernel-args \
  --os windows \
  --seed 1000 \
  --language en-US \
  --timezone America/New_York \
  --proxy socks5://127.0.0.1:1080 \
  --webrtc-policy proxy \
  --webrtc-public-ip 203.0.113.10 \
  --format json
```

**Playwright 直接指定 `executable_path` + `args`：**

```python
import os
from playwright.sync_api import sync_playwright
from moltskin import build_kernel_args

spec = build_kernel_args(
    os_family="windows",
    seed=1000,
    language="en-US",
    timezone="America/New_York",
)

with sync_playwright() as p:
    ctx = p.chromium.launch_persistent_context(
        user_data_dir="/tmp/moltskin-win-1000",
        executable_path=spec["binary"],
        args=spec["args"],
        env={**os.environ, **spec["env"]},
        ignore_default_args=["--enable-automation"],
    )
    page = ctx.pages[0]
    page.goto("https://bot.sannysoft.com")
```

**DrissionPage 接入：**

```python
from DrissionPage import Chromium, ChromiumOptions
from moltskin import build_kernel_args

spec = build_kernel_args(os_family="windows", seed=1000, language="en-US")
co = ChromiumOptions().set_browser_path(spec["binary"])
for flag in spec["args"]:
    co.set_argument(flag)
browser = Chromium(co)
```

**纯裸二进制命令行直接启动（完全不依赖 Python 或 Node.js）：**

```bash
TZ="America/New_York" /path/to/chrome \
  --user-data-dir=/tmp/profile-1000 \
  --no-first-run \
  --no-default-browser-check \
  --moltskin-hide-webdriver \
  --moltskin-brand=chrome \
  --moltskin-brand-version=159.0.0.0 \
  --moltskin-brand-full-version=159.0.8154.113 \
  --moltskin-platform=windows:10.0.0:x86_64 \
  --moltskin-webgl-vendor="Google Inc. (NVIDIA)" \
  --moltskin-webgl-renderer="ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)" \
  --moltskin-webgl-profile=windows-nvidia \
  --moltskin-webgpu-vendor=nvidia \
  --moltskin-webgpu-architecture=ampere \
  --moltskin-screen-metrics="1920x1080x24@1|1920x1040" \
  --window-size=1440,900 \
  --moltskin-hardware-concurrency=8 \
  --moltskin-device-memory=8 \
  --moltskin-hardware-seed=10001 \
  --moltskin-canvas-noise=10002 \
  --moltskin-client-rects-noise=10003 \
  --moltskin-audio-noise=10004 \
  --moltskin-disable-local-font-access \
  --moltskin-font-filter=windows \
  --moltskin-locale=en-US \
  --accept-lang=en-US,en \
  --moltskin-speech-voices=en-US \
  --moltskin-port-scan-protection=1
```

> **时区提示**：启动浏览器子进程时传入环境变量 `TZ`（如 `TZ=America/New_York`），内核的 `Date`、`Intl.DateTimeFormat` 和 Worker 会原生对齐目标时区。

---

## 三、完整 `--moltskin-*` 底层内核参数速查表

以下参数全部由 C++ 内核补丁（`chromium/patches/0001`–`0010` 及 `patches/v8/0001`）原生实现。

### 自动化与 CDP 隐身
| 参数 | 取值格式 | 作用说明 |
| :--- | :--- | :--- |
| `--moltskin-hide-webdriver` | *(开关)* | 强制 `navigator.webdriver === false`（含 Worker），隐藏自动化提示条，启用 V8/Blink Inspector `Runtime.enable` 与 `console.table` / `Error.prepareStackTrace` 隐身，清除 `HeadlessChrome` 特征。 |
| `--moltskin-port-scan-protection` | `1` 或逗号分隔允许的本地端口（如 `8080,9000`） | 拦截远程网页通过子资源或 WebSocket 扫描本机 `127.0.0.1` / `localhost` 端口。 |

### 平台、品牌与 Client Hints
| 参数 | 取值格式 | 作用说明 |
| :--- | :--- | :--- |
| `--moltskin-platform` | `<系统>:<版本>:<架构>`（如 `windows:10.0.0:x86_64`、`macos:15.5.0:arm64`、`linux:6.8.0:x86_64`、`android:14.0.0:arm64`） | 统一对齐 `navigator.platform`、默认 UA 平台字段、`navigator.userAgentData`、高熵 Client Hints（`architecture` / `bitness` / `platformVersion`）及 HTTP `Sec-CH-UA-*` 请求头（含 Worker）。 |
| `--moltskin-brand` | `chrome` | 在 `navigator.userAgentData.brands` 与 `Sec-CH-UA` 中输出 `Google Chrome` 品牌标识。 |
| `--moltskin-brand-version` | 精简版本号（如 `159.0.0.0`） | 精简 UA 与 `Sec-CH-UA` 版本号。 |
| `--moltskin-brand-full-version` | 完整版本号（如 `159.0.8154.113`） | 高熵 `fullVersionList` 与 `Sec-CH-UA-Full-Version-List` 版本号。 |

### WebGL 与 WebGPU 显卡画像
| 参数 | 取值格式 | 作用说明 |
| :--- | :--- | :--- |
| `--moltskin-webgl-vendor` | 显卡厂商字符串（如 `Google Inc. (NVIDIA)`） | 覆写 `UNMASKED_VENDOR_WEBGL`（同时保持标准 `VENDOR` 为 `WebKit`）。 |
| `--moltskin-webgl-renderer` | 显卡渲染器字符串 | 覆写 `UNMASKED_RENDERER_WEBGL`（保持标准 `RENDERER` 为 `WebKit WebGL`）。 |
| `--moltskin-webgl-profile` | `windows-intel` \| `windows-nvidia` \| `windows-amd` \| `macos-apple` \| `linux-mesa` | 套用对应硬件族的 WebGL1/2 参数上限表、扩展白名单以及 Windows D3D11 HLSL `WEBGL_debug_shaders` 输出。 |
| `--moltskin-webgpu-vendor` | 如 `nvidia`、`intel`、`amd`、`apple` | 对齐 WebGPU `adapter.info.vendor`，并按 GPU 档位向下封顶高内存宿主机显存上限。 |
| `--moltskin-webgpu-architecture` | 如 `ampere`、`gen-12lp`、`metal-3` | 对齐 WebGPU `adapter.info.architecture`。 |
| `--moltskin-block-webgl-debug-info` | *(开关)* | 彻底禁用 `WEBGL_debug_renderer_info` 扩展。 |

### 屏幕、硬件与媒体设备
| 参数 | 取值格式 | 作用说明 |
| :--- | :--- | :--- |
| `--moltskin-screen-metrics` | `<宽>x<高>x<色深>@<DPR>[|<可用宽>x<可用高>]`（如 `1920x1080x24@1.25\|1920x1040`） | 同步 `screen.*`、`devicePixelRatio` 与 CSS 媒体查询；建议搭配 `--force-device-scale-factor=<DPR>` 对齐亚像素布局。 |
| `--moltskin-hardware-concurrency` | 正整数（如 `8`） | 覆写页面与 Worker 的 `navigator.hardwareConcurrency`。 |
| `--moltskin-device-memory` | 量化内存档位（`2`、`4`、`8`） | 覆写 `navigator.deviceMemory` 及 `Device-Memory` / `Sec-CH-Device-Memory` 请求头。 |
| `--moltskin-limit-hardware-reporting` | *(开关)* | 将硬件核心数与内存报告封顶至 `<= 4`。 |
| `--moltskin-hardware-seed` | 32 位无符号整数种子 | 驱动确定性虚拟 `enumerateDevices` ID、`navigator.connection` 加盐等硬件防关联。 |
| `--moltskin-block-media-capture` | *(开关)* | 拦截摄像头/麦克风访问并隐藏输入设备。 |

### 确定性微扰噪声（Canvas / ClientRects / Audio）
| 参数 | 取值格式 | 作用说明 |
| :--- | :--- | :--- |
| `--moltskin-canvas-noise` | 32 位无符号整数种子 | 对 Canvas 2D（`getImageData`/`toDataURL`/`toBlob`/`OffscreenCanvas`）和 WebGL `readPixels` 抗锯齿边缘施加 `±1` 有界微扰，纯色填充和已知像素探针保持字节精确。 |
| `--moltskin-client-rects-noise` | 32 位无符号整数种子 | 基于解析后实际字体族的 `float32` 亚像素微扰，防 `getClientRects()` 关联。 |
| `--moltskin-audio-noise` | 32 位无符号整数种子 | 对 `OfflineAudioContext`、`decodeAudioData` 和 `AnalyserNode` 施加 `±1e-5` 确定性微扰（静音与直流信号保持精确）。 |
| `--moltskin-block-canvas-readback` | *(开关)* | 拦截 Canvas 2D 像素读回与导出调用。 |

### 字体、区域与语音
| 参数 | 取值格式 | 作用说明 |
| :--- | :--- | :--- |
| `--moltskin-disable-local-font-access` | *(开关)* | 在浏览器主进程直接拦截 `window.queryLocalFonts()`。 |
| `--moltskin-font-filter` | `windows` \| `macos` \| `linux` \| `android` \| `ios` | 按目标系统出厂字体表 + 确定性可选子集过滤 CSS `font-family`、`measureText`、`document.fonts.check()` 和 `FontFace(local(...))`。 |
| `--moltskin-locale` | BCP-47 语言标签（如 `en-US`、`ja-JP`） | 同步渲染器 ICU 默认区域（`Intl.DateTimeFormat` / `Intl.NumberFormat`），建议搭配 `--accept-lang`。 |
| `--moltskin-speech-voices` | BCP-47 语言标签（如 `en-US`） | 按目标语言合成 Windows 风格 `speechSynthesis.getVoices()` 列表。 |
| `--moltskin-speech-factory-only` | *(开关)* | 在 macOS 下仅保留系统出厂语音，屏蔽第三方安装语音。 |

### WebRTC、定位、DRM 与窗口徽章
| 参数 | 取值格式 | 作用说明 |
| :--- | :--- | :--- |
| `--moltskin-webrtc-public-ip` | 出口 IPv4 或 IPv6 地址 | 在 `onicecandidate`、SDP 与 `RTCPeerConnection.getStats()` 中一致合成 mDNS `host` 与代理 `srflx` 候选（建议配合 `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`）。 |
| `--moltskin-geolocation` | `<纬度>,<经度>,<精度米>`（如 `37.774900,-122.419400,25.0`） | 伪装定位坐标并叠加确定性微抖动。 |
| `--moltskin-block-geolocation` | *(开关)* | 拒绝地理位置 API 请求。 |
| `--moltskin-widevine-cdm-path` | 本机 Widevine CDM 目录路径 | 加载外部合规 Widevine CDM 以支持 DRM 播放（安装包本身不捆绑专有二进制）。 |
| `--moltskin-profile-label` / `--moltskin-dock-badge` / `--moltskin-badge-color` | 文案 / `#RRGGBB` \| `plain` \| `none` | 在 Chromium 原生工具栏及 macOS Dock / Windows 任务栏绘制环境标识，零网页 DOM 注入。 |
| `--moltskin-quit-on-last-window-close` | *(开关，macOS)* | 关闭最后一个浏览器窗口时立即退出 macOS Chromium 进程，不在 Dock 常驻。 |

---

## 四、延伸文档

- [指纹表面覆盖矩阵与防关联说明](fingerprint-coverage.zh-CN.md)
- [Chromium C++ 补丁开发与源码编译指南](chromium-README.zh-CN.md)
- [上游安全版本跟进 SLA](../../chromium/UPSTREAM_SLA.md)
- [Node.js / TypeScript 独立 SDK（`packages/js`）](../../packages/js/README.md)
