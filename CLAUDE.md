# CLAUDE.md — Moltskin Browser AI Routing Guide

First check **which role** the user is asking you to play:

## Role A: Using Moltskin for End-User Tasks (Installing, Multi-Account Profiles/Proxies, Scraping, Drafting/Publishing Posts)

If the user asked you to install/run Moltskin, create isolated browser windows, bind proxies, or automate social media / e-commerce workflows **without manually clicking the GUI panel**:

1. **Read [`docs/AI_QUICKSTART.md`](docs/AI_QUICKSTART.md) first** (Chinese: [`docs/i18n/AI_QUICKSTART.zh-CN.md`](docs/i18n/AI_QUICKSTART.zh-CN.md)).
2. **NEVER compile Chromium from C++ source**: Download the prebuilt, SHA-256-verified `159.0.8154.113` (`v118`, `40/40` native capability probes) kernel in ~20s via `.venv/bin/moltskin install`, start the local daemon in the background via `.venv/bin/moltskin serve`, and register skills/MCP via `.venv/bin/moltskin-browser install-skills --with-mcp`.
3. **Read [`skills/moltskin-browser/SKILL.md`](skills/moltskin-browser/SKILL.md)** for token-efficient `moltskin-browser run` heredoc batch scripting, `@N` persistent snapshot refs (including `[hidden]` `<input type="file">` uploads), `autofill` / `wait_for_human` login handoff, 11-platform `site` adapters, and `--draft-only` publish safety locks.

---

## Role B: Developing or Modifying Moltskin Source Code

If you are editing Python/JS/C++ code inside this repository, read **[`AGENTS.md`](AGENTS.md)** in full before making architectural, database schema, or C++ patch changes (includes SQLite 7-point profile field conservation, Open-Core `extensions/` isolation, and pre-push CI checks).
