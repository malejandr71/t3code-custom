# Moltskin macOS Beta (`0.9.0-beta.1`)

This is a self-contained **Apple Silicon macOS 14+** desktop bundle (`arm64`) with zero external browser dependencies.

## What Is Included

- **Moltskin Studio Control Panel (`Moltskin.app`) & Local FastAPI Daemon**
- **Bundled `Moltskin Browser.app`** (`158.0.8127.88`, C++ patches `0001`–`0033`):
  - Self-consistent `macOS` / `Windows` / `Linux` hardware & high-entropy Client Hints presets (`0027`, `0033`)
  - Edge-aware Canvas/WebGL noise, silence-preserving AudioContext noise, cross-OS ANGLE D3D11 / WebGPU spoofing, locale/speech/font isolation, geolocation spoofing & WebRTC public IP replacement (`0031`), and zero-`Runtime.enable` CDP stealth (`0030`)
  - Separate macOS app identities (`0032` + Dock isolation shim): **`Moltskin.app`** (emerald console Control Panel) vs **`Moltskin Browser.app`** (cobalt orbital-globe Browser Windows with native Dock badges `1`, `2`, …)
  - **60fps Zero-Jump Embedded Binary WebSocket Live Wall** (`2×2` real-time multi-window monitor + 1-click full-screen interactive takeover)
  - **Built-in Parallel Multi-Window DeepSeek V4.1 / R1 Side Agent** (`Approval / Auto / Solo` modes, dual independent AI cursors, per-window Persona memory) + **57-Tool Stealth MCP Server**
  - Smart vendor `curl -U ... -x ...` proxy parser, encrypted local `ProxyBridge`, RFC 6238 2FA TOTP & biometric autofill
- **`Setup.command`**, **`Start Moltskin.command`**, and **`Install Moltskin.command`**

## Install & Run

1. Move the extracted folder to a permanent path (for example `~/Applications/Moltskin`).
2. Double-click **`Setup.command`** once to create the local `.venv` and install lightweight Python dependencies (if macOS Gatekeeper prompts, right-click → **Open**).
3. Double-click **`Start Moltskin.command`** to open the native **`Moltskin`** desktop workspace.
4. Optional: double-click **`Install Moltskin.command`** to add `Moltskin.app` into `~/Applications`.

Because this open-source bundle is ad-hoc signed rather than Apple-notarized, if Gatekeeper blocks first launch, clear quarantine once:

```bash
xattr -dr com.apple.quarantine "Moltskin-0.9.0-beta.1-macOS-arm64"
```

## Local Data Directory

All SQLite metadata, `Fernet`-encrypted proxy/account credentials, extensions, and isolated browser profile directories stay locally on your Mac under:

```text
~/Library/Application Support/Moltskin
```
