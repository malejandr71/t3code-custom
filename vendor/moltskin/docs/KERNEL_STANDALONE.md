**English** · [简体中文](i18n/KERNEL_STANDALONE.zh-CN.md)

# Standalone Moltskin Chromium Kernel Guide (No Panel, No Daemon)

Want to use **only** Moltskin's C++-patched anti-detect Chromium `159.0.8154.113` (`v120`) binary directly inside **Playwright**, **Puppeteer**, **DrissionPage**, **Selenium**, **Go (Rod/chromedp)**, **Rust**, or your own browser manager — without installing the Desktop Panel or running the FastAPI daemon?

You have **three** zero-daemon options, from highest-level to bare-metal binary:

| Option | Best For | Zero Panel / Zero Daemon | Auto Coherent Fingerprints & Auth Proxy Bridge |
| :--- | :--- | :---: | :---: |
| **1. Python SDK** (`pip install moltskin`) | Python + Playwright / `browser-use` / CDP | Yes | Yes (`launch_browser`) |
| **2. Node.js SDK** (`npm install moltskin`) | TypeScript / JS + Playwright / Puppeteer / Stagehand | Yes (zero Python, zero deps) | Yes (`launchBrowser`) |
| **3. Bare Kernel Binary + `--moltskin-*` Flags** | Go, Rust, Java, C#, DrissionPage, custom orchestrators | Yes | Via CLI flags or `moltskin kernel-args` |

---

## 1. Download the Prebuilt Standalone Kernel (`Chromium 159.0.8154.113 · v120`)

Prebuilt, SHA-256 verified standalone kernel archives (containing all 10 orthogonal C++ anti-detect patches + V8 `Runtime.enable` stealth) are published under the [`chromium-kernels`](https://github.com/yushui2022/Moltskin-Browser/releases/tag/chromium-kernels) release tag:

| Platform | Direct Kernel Archive | Size | SHA-256 |
| :--- | :--- | :---: | :--- |
| **macOS (`arm64`)** | [`moltskin-kernel-159.0.8154.113-macos-arm64-v120.tar.gz`](https://github.com/yushui2022/Moltskin-Browser/releases/download/chromium-kernels/moltskin-kernel-159.0.8154.113-macos-arm64-v120.tar.gz) | ~187 MB | `c32a324c186e2a45b2d44003f85758a59a424e1dad3a0f2258c2a342a2fde420` |
| **macOS (`x64`)** | [`moltskin-kernel-159.0.8154.113-macos-x64-v120.tar.gz`](https://github.com/yushui2022/Moltskin-Browser/releases/download/chromium-kernels/moltskin-kernel-159.0.8154.113-macos-x64-v120.tar.gz) | ~207 MB | `57869d6a9a8a0e7749912273bc7c211b1f0f4f5475fd2d150adeba55eebac5ee` |
| **Windows (`x64`)** | [`moltskin-kernel-159.0.8154.113-windows-x64-v120.zip`](https://github.com/yushui2022/Moltskin-Browser/releases/download/chromium-kernels/moltskin-kernel-159.0.8154.113-windows-x64-v120.zip) | ~202 MB | `18ca60b624756e1455c66652b6c91a06a709815c010d42b8b8d24e5cba412014` |
| **Linux (`x86_64`)** | [`moltskin-kernel-159.0.8154.113-linux-x64-v120.tar.gz`](https://github.com/yushui2022/Moltskin-Browser/releases/download/chromium-kernels/moltskin-kernel-159.0.8154.113-linux-x64-v120.tar.gz) | ~203 MB | `6bf70bbc2387ac37ef25eae34334bde5d04e3f04b9f8fe8a5a156fa006abaf23` |

Or download & verify automatically from CLI (shares the same local kernel cache across Python, Node.js, and Desktop):

```bash
pip install moltskin && moltskin install
# or (Node.js 18+, zero Python required):
npm install moltskin && npx moltskin install
```

Verify any unpacked binary and inspect all active C++ patch capabilities:

```bash
# macOS:   ./Chromium.app/Contents/MacOS/Chromium --version --moltskin-capabilities
# Linux:   ./chrome --version --moltskin-capabilities
# Windows: .\chrome.exe --version --moltskin-capabilities
```

---

## 2. Quick Integration Examples

### A. Python Standalone SDK (3 Lines, Zero Daemon)

`launch_browser()` automatically handles kernel resolution, persistent profile isolation, coherent hardware presets, and authenticated HTTP/SOCKS5 proxy bridging:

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

### B. Node.js / TypeScript SDK (Zero Python, Zero Runtime Dependencies)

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

### C. Bare Binary + `moltskin kernel-args` (Playwright / Puppeteer / DrissionPage / Go / Rust)

Instead of manually assembling a dozen hardware/WebGL/screen flags, generate a deterministic, internally consistent flag set from a single seed:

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

Use `--format json` (structured `{binary, args, env, fingerprint}`), `--format lines` (one arg per line), or `--format shell` (copy-pasteable shell command).

**Playwright (`executable_path` + `args` directly, no Moltskin daemon):**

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

**DrissionPage (Python):**

```python
from DrissionPage import Chromium, ChromiumOptions
from moltskin import build_kernel_args

spec = build_kernel_args(os_family="windows", seed=1000, language="en-US")
co = ChromiumOptions().set_browser_path(spec["binary"])
for flag in spec["args"]:
    co.set_argument(flag)
browser = Chromium(co)
```

**Bare Binary Command Line (Zero Python / Zero Node):**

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

> **Tip on Timezone**: Set the `TZ` environment variable (e.g., `TZ=America/New_York` on macOS/Linux) when spawning the browser process so `Date`, `Intl.DateTimeFormat`, and Workers all reflect the target timezone natively.

---

## 3. Complete `--moltskin-*` Kernel CLI Flag Reference

All flags below are implemented natively in C++ (`chromium/patches/0001`–`0010` + `patches/v8/0001`).

### Automation & CDP Stealth
| Flag | Value / Format | Effect |
| :--- | :--- | :--- |
| `--moltskin-hide-webdriver` | *(boolean switch)* | Sets `navigator.webdriver === false` (pages & Workers), suppresses automation infobar, enables V8/Blink Inspector `Runtime.enable` & `console.table` / `Error.prepareStackTrace` stealth, strips `HeadlessChrome` token. |
| `--moltskin-port-scan-protection` | `1` or comma-separated allowed loopback ports (e.g. `1` or `8080,9000`) | Blocks remote websites from probing `127.0.0.1` / `localhost` ports via subresources or WebSockets. |

### Platform, Brand & Client Hints
| Flag | Value / Format | Effect |
| :--- | :--- | :--- |
| `--moltskin-platform` | `<os>:<version>:<arch>` (e.g. `windows:10.0.0:x86_64`, `macos:15.5.0:arm64`, `linux:6.8.0:x86_64`, `android:14.0.0:arm64`) | Aligns `navigator.platform`, default UA OS tokens, `navigator.userAgentData`, high-entropy Client Hints (`architecture`, `bitness`, `platformVersion`), and HTTP `Sec-CH-UA-*` headers across pages & Workers. |
| `--moltskin-brand` | `chrome` | Emits `Google Chrome` brand tokens in `navigator.userAgentData.brands` and `Sec-CH-UA`. |
| `--moltskin-brand-version` | Reduced version (e.g. `159.0.0.0`) | Brand reduced version for UA / `Sec-CH-UA`. |
| `--moltskin-brand-full-version` | Full version (e.g. `159.0.8154.113`) | High-entropy `fullVersionList` & `Sec-CH-UA-Full-Version-List`. |

### WebGL & WebGPU
| Flag | Value / Format | Effect |
| :--- | :--- | :--- |
| `--moltskin-webgl-vendor` | Unmasked vendor string (e.g. `Google Inc. (NVIDIA)`) | Overrides `UNMASKED_VENDOR_WEBGL` (keeping masked `VENDOR` standard). |
| `--moltskin-webgl-renderer` | Unmasked renderer string | Overrides `UNMASKED_RENDERER_WEBGL` (keeping masked `RENDERER` standard). |
| `--moltskin-webgl-profile` | `windows-intel` \| `windows-nvidia` \| `windows-amd` \| `macos-apple` \| `linux-mesa` | Applies hardware-modeled WebGL1/2 limits, extension allowlists, and Windows D3D11 HLSL `WEBGL_debug_shaders` output. |
| `--moltskin-webgpu-vendor` | e.g. `nvidia`, `intel`, `amd`, `apple` | Aligns WebGPU `adapter.info.vendor` (and caps high-RAM host WebGPU limits downward to the GPU tier). |
| `--moltskin-webgpu-architecture` | e.g. `ampere`, `gen-12lp`, `metal-3` | Aligns WebGPU `adapter.info.architecture`. |
| `--moltskin-block-webgl-debug-info` | *(boolean switch)* | Disables `WEBGL_debug_renderer_info` completely. |

### Screen, Hardware & Media Devices
| Flag | Value / Format | Effect |
| :--- | :--- | :--- |
| `--moltskin-screen-metrics` | `<W>x<H>x<depth>@<dpr>[|<availW>x<availH>]` (e.g. `1920x1080x24@1.25\|1920x1040`) | Synchronizes `screen.width/height/availWidth/availHeight/colorDepth`, `devicePixelRatio`, and CSS media queries. Pair with `--force-device-scale-factor=<dpr>` for subpixel layout alignment. |
| `--moltskin-hardware-concurrency` | Positive integer (e.g. `8`) | Overrides `navigator.hardwareConcurrency` across pages & Workers. |
| `--moltskin-device-memory` | Quantized GiB tier (`2`, `4`, `8`) | Overrides `navigator.deviceMemory` and `Device-Memory` / `Sec-CH-Device-Memory` headers. |
| `--moltskin-limit-hardware-reporting` | *(boolean switch)* | Caps reported concurrency/memory to `<= 4` without setting explicit overrides. |
| `--moltskin-hardware-seed` | Unsigned 32-bit integer | Deterministic per-profile hardware seed for virtual `enumerateDevices` IDs, `navigator.connection` salting, and anti-correlation. |
| `--moltskin-block-media-capture` | *(boolean switch)* | Rejects camera/microphone access and hides input devices. |

### Deterministic Anti-Correlation Noise (Canvas, ClientRects, Audio)
| Flag | Value / Format | Effect |
| :--- | :--- | :--- |
| `--moltskin-canvas-noise` | Unsigned 32-bit integer seed | Sparse `±1` edge-bounded noise on Canvas 2D (`getImageData`, `toDataURL`, `toBlob`, `OffscreenCanvas`) and WebGL `readPixels`, leaving solid fills and known-pixel probes byte-exact. |
| `--moltskin-client-rects-noise` | Unsigned 32-bit integer seed | Resolved-typeface `float32` subpixel perturbation on `getClientRects()` / `getBoundingClientRect()`. |
| `--moltskin-audio-noise` | Unsigned 32-bit integer seed | Deterministic `±1e-5` noise on `OfflineAudioContext`, `decodeAudioData`, and `AnalyserNode` (leaving silence/DC exact). |
| `--moltskin-block-canvas-readback` | *(boolean switch)* | Rejects Canvas 2D pixel readback / export calls with a permission error. |

### Fonts, Locale & Speech
| Flag | Value / Format | Effect |
| :--- | :--- | :--- |
| `--moltskin-disable-local-font-access` | *(boolean switch)* | Blocks `window.queryLocalFonts()` in the browser process. |
| `--moltskin-font-filter` | `windows` \| `macos` \| `linux` \| `android` \| `ios` | Filters CSS `font-family`, `measureText`, `document.fonts.check()`, and `FontFace(local(...))` to the target OS factory font catalog plus deterministic optional subsets. |
| `--moltskin-locale` | BCP-47 tag (e.g. `en-US`, `ja-JP`) | Sets renderer ICU default locale (`Intl.DateTimeFormat`, `Intl.NumberFormat`) in sync with `--accept-lang`. |
| `--moltskin-speech-voices` | BCP-47 tag (e.g. `en-US`) | Synthesizes consistent Windows-style `speechSynthesis.getVoices()` entries for the target locale. |
| `--moltskin-speech-factory-only` | *(boolean switch)* | Restricts macOS `speechSynthesis` voices to factory OS voices only. |

### WebRTC, Geolocation, DRM & Window Lifecycle
| Flag | Value / Format | Effect |
| :--- | :--- | :--- |
| `--moltskin-webrtc-public-ip` | IPv4 or IPv6 exit address | Synthesizes consistent mDNS `host` + proxy `srflx` candidates across `onicecandidate`, SDP, and `RTCPeerConnection.getStats()` (pair with `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`). |
| `--moltskin-geolocation` | `<lat>,<lon>,<accuracy_m>` (e.g. `37.774900,-122.419400,25.0`) | Spoofs Geolocation API coordinates with deterministic micro-jitter. |
| `--moltskin-block-geolocation` | *(boolean switch)* | Denies Geolocation API requests. |
| `--moltskin-widevine-cdm-path` | Path to local Widevine CDM directory | Loads an externally supplied Widevine CDM binary for DRM playback without bundling proprietary blobs. |
| `--moltskin-profile-label` / `--moltskin-dock-badge` / `--moltskin-badge-color` | Text / `#RRGGBB` \| `plain` \| `none` | Renders native Chromium toolbar chip and macOS Dock / Windows Taskbar badge with zero web DOM injection. |
| `--moltskin-quit-on-last-window-close` | *(boolean switch, macOS)* | Exits the macOS Chromium process cleanly when its last browser window closes. |

---

## 4. Related Docs

- [Fingerprint Coverage & Surface Matrix](../chromium/fingerprint-coverage.md)
- [Chromium C++ Patch Architecture & Build-from-Source Guide](../chromium/README.md)
- [Upstream Security Rebase SLA](../chromium/UPSTREAM_SLA.md)
- [Node.js / TypeScript SDK (`packages/js`)](../packages/js/README.md)
