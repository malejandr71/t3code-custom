# Moltskin Behavioral Biometrics Telemetry Benchmark Report

> Quantitative audit of Moltskin's humanized browser input engine (`humanize.py` + `cdp.py`) against the behavioral telemetry signals monitored by modern enterprise anti-bot systems (mouse curvature, velocity modulation, 2D Gaussian click dispersion, keystroke bigram cadence, scroll bursts, and `isTrusted` integrity).

## Test Environment

- **Timestamp (UTC)**: `2026-12-07T15:20:26Z`
- **Moltskin Commit**: `bafe80a`
- **Chromium Kernel**: `159.0.8154.59` (`31` native C++ capabilities)
- **Host**: `Darwin 27.2.0` (`arm64`), CPU `Apple M5 Max`, RAM `64.0 GB`
- **Reproduce**: `uv run python chromium/benchmark_behavioral.py`

## Overall Behavioral Telemetry Score: **6/6 Passed (100.0%)**

| ID | Behavioral Telemetry Signal | Result | Measured Evidence |
| :--- | :--- | :---: | :--- |
| `BT01` | Trusted Browser Event Integrity (`event.isTrusted`) | **PASS** | `211/211` (100.0%) mouse/click/key/wheel events had `isTrusted=True` |
| `BT02` | Mouse Trajectory Non-Linearity (Bezier Curvature) | **PASS** | Avg `18.2` move points/stroke, path/chord ratio `1.0201`, median lateral curve `21.71 px` (zero teleportation) |
| `BT03` | Mouse Velocity Modulation (Anti-Constant-Speed) | **PASS** | Median speed CV = `1.406` (natural accelerate → cruise → decelerate profile) |
| `BT04` | Click Hitbox 2D Gaussian Dispersion | **PASS** | `8/8` distinct landing points on target button (`σx=31.79px`, `σy=5.33px`, never pinned to center) |
| `BT05` | Keystroke Bigram Cadence & Flight-Time Variance | **PASS** | Flight p50 `92.9 ms`, CV `0.482`, dwell p50 `39.8 ms` across `26` keystrokes |
| `BT06` | Scroll Gesture Multi-Step Wheel Burst | **PASS** | `12` trusted incremental wheel ticks scrolling to `scrollY=650px` |
