# macOS Release Tooling

## 1. Self-Contained Consumer `.dmg` (Recommended)

Builds a single drag-to-Applications `Moltskin.app` inside a compressed `.dmg` disk image (`dist/Moltskin-<version>-macOS-<arch>.dmg`), bundling:
- Native Cocoa Menu Bar supervisor (`menubar_launcher.m`) with zero-Terminal double-click launch & graceful shutdown (`NSWorkspaceWillPowerOffNotification` + `Cmd+Q`)
- Self-contained relocatable CPython 3.12 runtime + pre-installed dependencies (no host Python, Homebrew, Xcode CLT, or network `pip install` required)
- Patched `Moltskin Browser.app` (`Chromium 158.0.8127.88`)

```bash
./release/macos/build_dmg.sh
```

Optional Developer ID code signing & notarization:

```bash
APPLE_SIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
APPLE_NOTARY_PROFILE="moltskin-notary" \
  ./release/macos/build_dmg.sh
```

## 2. Legacy Technical-Preview `.zip`

```bash
./release/macos/build_alpha.sh
```
