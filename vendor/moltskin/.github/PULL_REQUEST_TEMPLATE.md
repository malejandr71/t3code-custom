## Summary

<!-- Briefly describe what this PR changes and why. Link related Issues or Discussions (e.g., Fixes #123 / Refs #456). -->

## Changes

- 

## Verification

<!-- Paste the exact commands you ran locally and their results (or note what was skipped and why). -->

```bash
# Example:
# uv tool run ruff check --select E9,F chromium moltskin tests scripts
# MOLTSKIN_CHROMIUM_BINARY=/nonexistent MOLTSKIN_KEY_BACKEND=file uv run pytest -q tests
```

## Checklist

- [ ] Scoped to a single logical change and follows [CONTRIBUTING.md](https://github.com/yushui2022/Moltskin-Browser/blob/main/CONTRIBUTING.md) ([中文](https://github.com/yushui2022/Moltskin-Browser/blob/main/docs/i18n/CONTRIBUTING.zh-CN.md))
- [ ] Python lint (`ruff check --select E9,F`) and byte-compile (`compileall`) pass
- [ ] Relevant offline tests pass (`MOLTSKIN_CHROMIUM_BINARY=/nonexistent MOLTSKIN_KEY_BACKEND=file uv run pytest -q ...`)
- [ ] Frontend JS syntax check (`node --check`) and/or JS SDK tests (`npm --prefix packages/js test`) pass *(if `web/` or `packages/js/` was modified)*
- [ ] Multi-file parity verified *(if applicable: DB `profiles`/`profiles__new`, 19 `web/i18n/*.json`, dual `SKILL.md`, 3-copy `kernels_catalog.json`, `tests/test_docs_consistency.py`)*
- [ ] Anti-detection coherence & security boundaries preserved (no TLS downgrade, no mismatched major UA, no leaked secrets/cookies/build artifacts)
