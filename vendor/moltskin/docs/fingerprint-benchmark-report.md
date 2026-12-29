# Moltskin 20-Surface Fingerprint Spoofing & Isolation Benchmark Report

> Reproducible **20-surface Anti-Detect Fingerprint Benchmark** executed via Moltskin's exact production launch pipeline (`chromium.prepare_launch`). Audits all 10 C++ patch subsystems (`0001`–`0010`) across **3 completely distinct simulated identities + a cross-restart determinism run**.

## Test Environment

- **Timestamp (UTC)**: `2026-12-07T15:13:46Z`
- **Moltskin Commit**: `f055f6e`
- **Chromium Kernel**: `159.0.8154.59` (`31` native C++ capabilities)
- **Host**: `Darwin 27.2.0` (`arm64`), CPU `Apple M5 Max`, RAM `64.0 GB`
- **Simulated Profiles**:
  - **Profile A (`US-Win-RTX3060`)**: `Win32` · `Windows 10` · `RTX 3060` · `1920×1080 @1x` · `en-US` · `America/New_York` · `8c/8GB` · NYC Geolocation · WebRTC Proxy IP `198.51.100.11` (**Run 1 + Restart**)
  - **Profile B (`DE-Mac-M3Pro`)**: `MacIntel` · `macOS 14.6` · `Apple M3 Pro` · `1440×900 @2x` · `de-DE` · `Europe/Berlin` · `12c/8GB` · Berlin Geolocation · WebRTC Proxy IP `203.0.113.22` · Restricted local fonts
  - **Profile C (`JP-Mobile-390`)**: Mobile `390×844 @3x` · `ja-JP` · `Asia/Tokyo` · `6c/4GB` · Touch & coarse pointer emulation · WebRTC disabled
- **Reproduce**: `uv run python chromium/benchmark_fingerprint.py`

## Overall Fingerprint Integrity Score: **20/20 Passed (100.0%)**

| ID | C++ Patch | Fingerprint & Anti-Detect Surface | Result | Verified Evidence (Profile A Run 1 / Restart vs. B & C) |
| :--- | :---: | :--- | :---: | :--- |
| `FP01` | `0010` | WebDriver & Automation Stealth (Window + Worker) | **PASS** | All 3 profiles & Workers `webdriver=False`, 0 `cdc_` globals, zero `HeadlessChrome` in UA |
| `FP02` | `0003` | Canvas 2D Determinism & Cross-Profile Isolation | **PASS** | A1 `fc9f0a89f7c41008` == A2 `fc9f0a89f7c41008` ≠ B `c3393ac81a7d23f7` ≠ C `f070bc1e73d21a55` |
| `FP03` | `0003` | Canvas Solid-Fill Anti-Anomaly Preservation | **PASS** | Solid `#176251` preserved exact RGBA `[23, 98, 81, 255]` (edge-aware noise only) |
| `FP04` | `0003` | OffscreenCanvas (Web Worker) Determinism & Isolation | **PASS** | Worker OffscreenCanvas A1 `f67a55cc0463f784` == A2 `f67a55cc0463f784` ≠ B `cd7337ca46abf22e` |
| `FP05` | `0003` | ClientRects Fractional Sub-Pixel Noise | **PASS** | A1 `166.421814x25.000000` == A2 `166.421814x25.000000` ≠ B `179.421783x25.000000` |
| `FP06` | `0004` | WebAudio Determinism & Cross-Profile Isolation | **PASS** | A1 `0bd5397eeb501454` == A2 `0bd5397eeb501454` ≠ B `91715bfd62b752f5` |
| `FP07` | `0004` | WebAudio Silence-Frame Preservation | **PASS** | Silent buffer max |amplitude| = `0` (zero false noise on silence) |
| `FP08` | `0005` | WebGL1 Vendor & Renderer Spoofing | **PASS** | A: `Google Inc. (NVIDIA)` / RTX 3060 vs B: `Google Inc. (Apple)` / Apple M3 Pro |
| `FP09` | `0005` | WebGL2 Vendor, Renderer & Parameter Consistency | **PASS** | WebGL2 matches WebGL1 identically on A (`maxTex=16384`) & B (`maxTex=16384`) |
| `FP10` | `0005` | WebGPU `adapter.info` Vendor Alignment | **PASS** | A: `nvidia` (`ampere`) vs B: `apple` (`metal-3`) |
| `FP11` | `0008` | Platform & High-Entropy UA-CH Alignment | **PASS** | A: `Win32`/`Windows` (x86) vs B: `MacIntel`/`macOS` (arm) |
| `FP12` | `0008` | Hardware Concurrency & Device Memory (Window ↔ Worker) | **PASS** | A: `8c/8GB` · B: `12c/8GB` · C: `6c/4GB` (all Worker-aligned) |
| `FP13` | `0008` | Screen Metrics & Device Pixel Ratio | **PASS** | A: `1920x1080 @1x` · B: `1440x900 @2x` · C: `390x844 @3x` |
| `FP14` | `0009` | Locale, Accept-Language & Timezone (Window ↔ Worker) | **PASS** | A: `en-US`/`America/New_York` · B: `de-DE`/`Europe/Berlin` · C: `ja-JP`/`Asia/Tokyo` |
| `FP15` | `0009` | SpeechSynthesis Voices & Host-Voice Leak Defense | **PASS** | A (`en-US`): `en-US` (3 voices); B (`de-DE`): `de-DE` (180 voices, 0 host `en`/`zh` voice leaks) |
| `FP16` | `0006` | Local Font Access Restriction (Anti-Enumeration) | **PASS** | Restricted Profile B `queryLocalFonts()`: `resolved` (exposed fonts: `0`) |
| `FP17` | `0007` | Per-Profile Geolocation Spoofing (NYC vs Berlin) | **PASS** | A: `(40.7128, -74.006)` (NYC) vs B: `(52.52, 13.405)` (Berlin) |
| `FP18` | `0007` | WebRTC Private LAN IP Leak Protection | **PASS** | 0 private RFC1918 LAN IPs (`10.x`/`172.16-31.x`/`192.168.x`) leaked across A, B, and C |
| `FP19` | `0008` | Mobile Viewport, Touch Points & Coarse Pointer Emulation | **PASS** | Mobile C: `maxTouchPoints=5`, `coarsePointer=True` vs Desktop A: `coarsePointer=False` |
| `FP20` | `0001` | Cross-Profile Cookie & localStorage Isolation | **PASS** | Profile A persisted across restart; Profiles B & C saw 0 bytes of Profile A cookies/localStorage |
