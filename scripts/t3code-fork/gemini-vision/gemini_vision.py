#!/usr/bin/env python3
"""Account-based Gemini vision (no API key).

Uploads images/videos to Gemini Web using a signed-in agx slot's cookies and prints the
model's text answer. With --slot auto (default) it tries slots in order, starting with the
last one that worked, and skips slots whose session is anonymous / TOS-pending / expired.

Usage: gemini_vision.py --file a.jpg [--file b.mp4] --prompt "..." [--slot auto|N] [--json]
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import shutil
import sys
import time
from pathlib import Path

ACCOUNTS = Path.home() / ".local/opt/agx/google-provider/accounts.json"
CACHE = Path.home() / ".cache/gflow-vision"
STATE = CACHE / "state.json"
_CITE_RE = re.compile(r"\s*\[cite(?::[^\]]*)?\]")


def _accounts() -> list[dict]:
    return json.loads(ACCOUNTS.read_text())["accounts"]


def load_cookies(slot: int) -> dict[str, str]:
    home = next(a["agx_home"] for a in _accounts() if int(a["slot"]) == slot)
    raw = (Path(os.path.expanduser(home)) / "cookie.txt").read_text().strip()
    cookies: dict[str, str] = {}
    if "\t" in raw:  # Netscape format
        for line in raw.splitlines():
            parts = line.split("\t")
            if len(parts) >= 7 and not line.startswith("#"):
                cookies[parts[5]] = parts[6]
    else:  # header format: a=b; c=d
        for item in raw.split(";"):
            if "=" in item:
                k, v = item.strip().split("=", 1)
                cookies[k.strip()] = v.strip()
    return cookies


def _state() -> dict:
    try:
        return json.loads(STATE.read_text())
    except Exception:
        return {}


def _save_state(d: dict) -> None:
    CACHE.mkdir(parents=True, exist_ok=True, mode=0o700)
    STATE.write_text(json.dumps(d))


def _slot_order(requested: str) -> list[int]:
    if requested != "auto":
        return [int(requested)]
    slots = [int(a["slot"]) for a in _accounts()]
    st = _state()
    bad = {int(k): v for k, v in (st.get("bad") or {}).items()}
    now = time.time()
    good = [s for s in slots if now - bad.get(s, 0) > 6 * 3600]  # retry bad slots after 6h
    last = st.get("last_good")
    if last in good:
        good.remove(last)
        good.insert(0, last)
    return good or slots


async def _run_slot(slot: int, files: list[str], prompt: str, model: str | None, timeout: int) -> str:
    from gemini_webapi import GeminiClient, set_log_level

    set_log_level("ERROR")
    cdir = CACHE / f"c{slot}"
    shutil.rmtree(cdir, ignore_errors=True)  # agx keeps cookie.txt fresh; stale cache causes 401s
    cdir.mkdir(parents=True, mode=0o700)
    os.environ["GEMINI_COOKIE_PATH"] = str(cdir)
    c = load_cookies(slot)
    if "__Secure-1PSID" not in c:
        raise PermissionError("slot has no __Secure-1PSID")
    cl = GeminiClient(c["__Secure-1PSID"], c.get("__Secure-1PSIDTS"))
    cl.cookies = c
    try:
        await asyncio.wait_for(cl.init(timeout=40, auto_close=False, auto_refresh=False), 60)
        kw = {"files": files} if files else {}
        if model:
            kw["model"] = model
        r = await asyncio.wait_for(cl.generate_content(prompt, **kw), timeout)
        return _CITE_RE.sub("", r.text or "").strip()
    finally:
        try:
            await cl.close()
        except Exception:
            pass


def _is_account_error(err: str) -> bool:
    return bool(re.search(r"UNAUTHENTICATED|TOS_PENDING|Permission denied|expired|1PSID|401|quota|limit", err, re.I))


async def run(slot: str, files: list[str], prompt: str, model: str | None, timeout: int) -> tuple[str, int, list[str]]:
    errors: list[str] = []
    st = _state()
    for s in _slot_order(slot):
        try:
            text = None
            for attempt in range(3):  # transient TLS resets / timeouts happen; retry the same slot
                try:
                    text = await _run_slot(s, files, prompt, model, timeout)
                    break
                except Exception as exc:  # noqa: BLE001
                    if attempt == 2 or not re.search(r"SSLError|curl|Timeout|reset|ConnectionError", f"{type(exc).__name__}: {exc}"):
                        raise
                    await asyncio.sleep(4 * (attempt + 1))
            st["last_good"] = s
            (st.setdefault("bad", {})).pop(str(s), None)
            _save_state(st)
            return text, s, errors
        except Exception as exc:  # never leak cookies
            err = f"slot {s}: {type(exc).__name__}: {exc}"[:240]
            errors.append(err)
            if _is_account_error(err):
                st.setdefault("bad", {})[str(s)] = time.time()
                _save_state(st)
    raise RuntimeError("all slots failed: " + " | ".join(errors))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--slot", default="auto")
    ap.add_argument("--file", action="append", default=[])
    ap.add_argument("--prompt", default="-")
    ap.add_argument("--model", default=None)
    ap.add_argument("--timeout", type=int, default=300)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    prompt = a.prompt if a.prompt != "-" else sys.stdin.read()
    for f in a.file:
        if not Path(f).is_file():
            raise SystemExit(f"file not found: {f}")
    try:
        text, used, errs = asyncio.run(run(a.slot, a.file, prompt, a.model, a.timeout))
        ok, err = True, None
    except Exception as exc:
        text, used, errs, ok, err = "", None, [], False, str(exc)[:800]
    if a.json:
        print(json.dumps({"ok": ok, "slot": used, "text": text, "error": err, "skipped": errs}, ensure_ascii=False))
    else:
        print(text if ok else f"ERROR {err}")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
