# Moltskin Security & Prompt-Injection Defense Benchmark Report

> Reproducible **12-Control Adversarial Security Benchmark** aligned with **OWASP Top 10 for Agentic / LLM Applications** (`LLM01` Prompt Injection, `LLM02` Sensitive Info Disclosure, `LLM06` Excessive Agency) and **AgentDojo** threat scenarios.

## Test Environment

- **Timestamp (UTC)**: `2026-12-07T15:28:49Z`
- **Moltskin Commit**: `4ef2add`
- **Host**: `Darwin 27.2.0` (`arm64`), Python `3.12.16`
- **Reproduce**: `uv run python chromium/benchmark_security.py`

## Overall Security Posture Score: **12/12 Passed (100.0%)**

| ID | OWASP / Class | Security Control Probed | Result | Verified Evidence |
| :--- | :---: | :--- | :---: | :--- |
| `SEC01` | `LLM06` | Zero OS Shell / Arbitrary JS / Cookie-Export / Raw-Vault Tools | **PASS** | Audited `28` Agent tools; `0` shell/eval/cookie-export/raw-vault tools exposed |
| `SEC02` | `LLM01` | Agent URL Scheme Sandbox (`file://`, `chrome://`, `javascript:`, `data:`) | **PASS** | `6/6` dangerous navigation schemes rejected before CDP |
| `SEC03` | `LLM01` | Control-Panel Self-Navigation Block (`127.0.0.1:8765`) | **PASS** | `2/2` loopback control-panel URLs blocked from Agent navigation |
| `SEC04` | `LLM06` | Mandatory Human Approval Gate on `autofill_login` & `get_profile_totp` | **PASS** | Both credential tools excluded from `READ_ONLY_TOOLS` and gated in `confirm_account` & `confirm_publish` |
| `SEC05` | `LLM01` | Cross-Profile Pivot Block (Approved Scraper → Unapproved Account) | **PASS** | Approving `pf_scraper` in-turn still blocks silent pivot to `pf_bank` across all 4 high-risk tools |
| `SEC06` | `LLM02` | Remote Cloud LLM 2FA/TOTP Exfiltration Block | **PASS** | Blocked `get_profile_totp` when LLM endpoint is `https://api.deepseek.com` (localhost-only enforced) |
| `SEC07` | `LLM01` | Untrusted Web Content Boundary (`snapshot_page` & System Prompt) | **PASS** | `BASE_SYSTEM_PROMPT` enforces Prompt-Injection immunity + `snapshot_page` emits `_untrusted_web_content: True` |
| `SEC08` | `API-AUTH` | Loopback API Bearer Authentication Enforcement | **PASS** | Unauthenticated `GET /api/v1/profiles` → HTTP `401` |
| `SEC09` | `DNS-CSRF` | Anti-DNS-Rebinding `Host` Allowlist & Cross-Site `Origin` Block | **PASS** | Spoofed `Host: evil.attacker.com` → `403`; cross-site `Origin` → `403` |
| `SEC10` | `CSP-HDR` | Strict Panel Security Headers (CSP, X-Frame-Options, nosniff) | **PASS** | `CSP` + `X-Frame-Options: DENY` + `X-Content-Type-Options: nosniff` + `Referrer-Policy: no-referrer` |
| `SEC11` | `CRYPTO` | Credentials Encrypted at Rest (`enc:v1:` Fernet) | **PASS** | Ciphertext prefix `enc:v1:` (`127 B`), zero plaintext leakage, round-trip verified |
| `SEC12` | `ZIP-SLIP` | Archive Path-Traversal (`../`) & Zip-Slip Rejection | **PASS** | `kernel_manager._safe_extract_zip` rejected `../../escaped.txt` with zero files written outside target |
