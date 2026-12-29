# Contributing to Moltskin

**English** | [简体中文](docs/i18n/CONTRIBUTING.zh-CN.md)

Thanks for your interest in contributing to **Moltskin**! Moltskin is a local-first, MIT-licensed desktop multi-profile anti-detect and AI browser workspace built around a pinned, custom-patched Chromium engine (`chromium/patches/0001`–`0010`), a local FastAPI control service (`moltskin/`), a zero-build desktop panel (`web/`), and a Node.js SDK / CLI (`packages/js/`).

---

## Picking Up Work

- **No formal issue assignment required**: For focused bug fixes, docs/i18n improvements, test coverage, or self-contained enhancements, comment on an existing [Issue](https://github.com/yushui2022/Moltskin-Browser/issues) (or open a draft PR directly) so others know it is in progress.
- **Discuss big changes first**: Before proposing large architectural refactors, new C++ Chromium patches, or breaking API/schema changes, open a brief thread in [GitHub Discussions](https://github.com/yushui2022/Moltskin-Browser/discussions), an Issue, or our [Discord community](https://discord.gg/KaRR3RXVB) to align on design and scope.
- **High-impact areas for contributors**:
  - Cross-platform host polish (`platforms/windows.py`, `platforms/linux.py`, `platforms/macos.py`)
  - Desktop panel UX & 19-language translations (`web/js/`, `web/i18n/*.json`)
  - CLI, MCP, and JS SDK ergonomic improvements (`moltskin/cli.py`, `packages/js/`)
  - Read-only site adapters ([docs/SITE_ADAPTERS.md](docs/SITE_ADAPTERS.md))
  - Offline & native Chromium regression tests (`tests/`)

---

## Repository Map

| Path | Responsibility |
| :--- | :--- |
| `chromium/` | 10 orthogonal C++ patches (`0001`–`0010`), `kernels_catalog.json`, 20-surface fingerprint benchmark (`benchmark_fingerprint.py`), upstream rebase & build scripts |
| `moltskin/` | Local FastAPI service (`services/core/`, `services/routers/`), CLI (`cli.py`), MCP server (`services/core/mcp_server.py`), built-in side agent, profile/proxy/vault/sync logic |
| `web/` | Zero-build desktop console (`index.html`, `js/*.js`, `css/`, `i18n.js`, and 19 `i18n/*.json` locale files) |
| `packages/js/` | Official Node.js SDK & `moltskin-browser` npm CLI package |
| `platforms/` | OS-specific adapters (`macos.py`, `windows.py`, `linux.py`, `posix.py`, `locks.py`) |
| `skills/` | External AI Agent skill definition (`skills/moltskin-browser/SKILL.md`) |
| `tests/` | Offline unit/security/contract suites and native Chromium integration suites |
| `docs/` | Architecture ([ARCHITECTURE.md](docs/ARCHITECTURE.md)), API ([API.md](docs/API.md)), CLI ([cli-reference.md](docs/cli-reference.md)), verification & i18n mirrors |

---

## Development Setup

```bash
uv venv .venv --python 3.12
uv pip install --python .venv/bin/python -r requirements-dev.txt
uv run uvicorn moltskin.services.core.main:app --host 127.0.0.1 --port 8765
```

- Desktop panel: <http://127.0.0.1:8765>
- Interactive OpenAPI docs: <http://127.0.0.1:8765/docs>
- **Isolation tip**: Never point experiments or tests at your personal live `data/moltskin.db` or a running `127.0.0.1:8765` instance; use pytest's temporary directories or an isolated `MOLTSKIN_DATA_DIR`.

### Building the Custom Chromium Engine (Optional)

Most Python, Web UI, CLI, MCP, and JS SDK contributions do **not** require compiling Chromium locally. If you are working on C++ patches or native builds, see:

- **macOS / Linux**: [chromium/README.md](chromium/README.md) & [chromium/build_linux.py](chromium/build_linux.py)
- **Windows x64**: [WINDOWS_AGENT_GUIDE.md](WINDOWS_AGENT_GUIDE.md) & [chromium/build_windows.py](chromium/build_windows.py)
- **Upstream security & rebase SLA**: [chromium/UPSTREAM_SLA.md](chromium/UPSTREAM_SLA.md)

---

## Required Checks Before Opening a PR

Run the checks that match `.github/workflows/ci.yml` locally before opening or updating a PR:

```bash
# 1. Python lint (E9 syntax/runtime errors & F pyflakes)
uv tool run ruff check --select E9,F chromium moltskin tests scripts

# 2. Python byte-compile check
uv run python -m compileall -q chromium moltskin tests scripts

# 3. Offline Python test suite (no Chromium binary or OS keychain prompts needed)
MOLTSKIN_CHROMIUM_BINARY=/nonexistent MOLTSKIN_KEY_BACKEND=file uv run pytest -q tests

# 4. Frontend panel JS syntax check (when touching web/)
for f in web/i18n.js web/js/*.js; do node --check "$f"; done

# 5. JS SDK & CLI tests (when touching packages/js/ or kernels_catalog.json)
npm --prefix packages/js test
```

> **Iterating faster**: While developing, run targeted test modules first — e.g. `tests/test_docs_consistency.py`, `tests/test_profile_contract.py`, `tests/test_i18n_english_completeness.py`, `tests/test_panel_assets.py`, `tests/test_kernel_manager.py`, or `tests/test_security_hardening_p0.py` — then run the full offline suite before pushing.

### Optional Native Chromium Verification

If you have a Moltskin Chromium binary installed locally and touched browser launch flags, fingerprint presets, or C++ patches, you can also run:

```bash
MOLTSKIN_TEST_NATIVE_BROWSERS=1 MOLTSKIN_KEY_BACKEND=file uv run pytest -q tests/test_chromium_webdriver.py tests/test_chromium_platform.py
python3 scripts/verify_moltskin.py
```

---

## Project Guardrails & Engineering Red Lines

Please read these invariants carefully — PRs that violate them will be asked for changes:

### 1. Anti-Detection & Fingerprint Coherence
- **Never weaken native TLS/JA3/JA4**: Do not pass `--cipher-suite-blacklist` or strip standard BoringSSL cipher suites/extensions.
- **Never fabricate mismatched Chrome major UAs**: `ua_versions` and profile presets must align with real installed Chromium kernels rather than spoofing an incompatible major version string on an older/newer engine.
- **Preserve cross-surface coherence**: Keep `Window`, `Worker`, Client Hints (`Sec-CH-UA*`), WebGL, screen/DPR, timezone/locale, and fonts consistent. Prefer native C++ patch mechanisms (`chromium/patches/0001`–`0010`) over brittle JS-only monkey-patching.
- **No request-signing reverse engineering or CAPTCHA bypasses**: Do not add platform-signing bypasses (e.g. `a_bogus`, `x-s`) or CAPTCHA solvers (see [SECURITY.md](SECURITY.md)).

### 2. Required Multi-File Parity (Enforced by CI)
Several artifacts are mirrored intentionally across packages/locales and verified by automated tests:

- **SQLite `profiles` schema** (`moltskin/services/core/db.py`): Keep `CREATE TABLE profiles`, `_migrate()`, and `profiles__new` column-identical. Update `PROFILE_FORMAT_VERSION` and `tests/test_profile_contract.py` when profile fields change.
- **Desktop panel i18n** (`web/i18n/*.json`): Keep all 19 locale files in sync when adding or renaming UI copy, and verify with `tests/test_i18n_english_completeness.py` and `tests/test_panel_assets.py`.
- **External Agent `SKILL.md`**: Keep `skills/moltskin-browser/SKILL.md` and `moltskin/_skills/moltskin-browser/SKILL.md` byte-identical (`tests/test_agent_control_upgrades.py`).
- **Kernel catalog**: Keep `chromium/kernels_catalog.json`, `moltskin/_chromium/kernels_catalog.json`, and `packages/js/kernels_catalog.json` byte-identical (`tests/test_kernel_manager.py` and `tests/test_docs_consistency.py`).
- **Docs & metric drift**: Whenever patch stats, capability counts, MCP tools, FastAPI routers, or package versions change, update the mirrored docs and run `tests/test_docs_consistency.py`.

### 3. Threat Model & Security Reports / PRs
- Review [SECURITY.md](SECURITY.md) before filing security reports or hardening PRs.
- Moltskin is a **local single-user desktop workspace** listening on `127.0.0.1` with Host/Origin/Fetch-Metadata/Bearer/RBAC guards.
- Security issues and PRs must demonstrate **concrete, reproducible impact under this threat model**. Avoid automated static-scanner reports or speculative guards that break intentional local workflows (for example, local/LAN webhooks, user-configured upstream proxies, or documented opt-in compatibility fallbacks).
- Report sensitive security vulnerabilities privately to the maintainers before opening a public issue.

### 4. Never Commit
- Build artifacts or release binaries (`dist/`, `out/`, `*.dmg`, `*.exe`, `*.zip`, `*.apk`)
- Local profile state or databases (`data/`)
- Live proxy credentials, cookies, vault secrets, or API keys

---

## Code Style & Pull Request Guidelines

- **Scope**: Keep each PR focused on one logical change so it is easy to review and revert cleanly.
- **Tests**: Add or update unit/regression tests whenever behavior changes.
- **Python**: Python 3.10+ typing with `from __future__ import annotations`; keep runtime dependencies minimal and cross-platform (`platforms/`).
- **Frontend (`web/`)**: Plain HTML/CSS/JS with zero build step.
- **Logging hygiene**: Never log proxy passwords, vault secrets, cookies, or Bearer/API tokens.
- **Accurate docs**: Keep [README.md](README.md), [docs/i18n/README.zh-CN.md](docs/i18n/README.zh-CN.md), and [chromium/fingerprint-coverage.md](chromium/fingerprint-coverage.md) factual — describe verified technical mechanisms and scope rather than making unverified outcome guarantees.
- **PR checklist**: Fill out the [Pull Request template](.github/PULL_REQUEST_TEMPLATE.md) honestly and list the exact commands you ran locally.
