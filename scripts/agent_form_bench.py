"""Run a repeatable form benchmark against a named local QA profile.

    python -m scripts.agent_form_bench --profile bench-eval --rounds 25
    python -m scripts.agent_form_bench --profile bench-eval --rounds 5 --paced
"""

from __future__ import annotations

import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from threading import Thread
from time import perf_counter

from moltskin.browser_cli import MoltskinBrowserSession
from moltskin.client import MoltskinClient
from scripts.agent_bench_fixture import _make_handler


def run_form(session: MoltskinBrowserSession, url: str, tab: str, paced: bool) -> dict[str, float]:
    elapsed = {}

    def measure(name, func, *args, **kwargs):
        start = perf_counter()
        result = func(*args, **kwargs)
        elapsed[name] = round((perf_counter() - start) * 1000, 3)
        return result

    start = perf_counter()
    nav = measure("navigate", session.open_or_reuse_tab, url, timeout=5)
    if nav["target_id"] != tab or "Save receipt" not in measure("snapshot", session.snapshot_text):
        raise RuntimeError("Missing benchmark form in the expected tab")
    measure("fill1", session.fill, "@1", "Case")
    measure("fill2", session.fill, "@2", "Oslo")
    measure("select", session.select_option, "@3", "de")
    measure("checkbox", session.click, "@4")
    measure("save", session.click, "@5")
    receipt = measure("verify", session.js, "document.querySelector('#result').innerText")
    if receipt["result"] != "1|Case|Oslo|de|true":
        raise RuntimeError("Incorrect values or duplicate submission")
    saved = perf_counter()
    elapsed["form"] = round((saved - start) * 1000, 3)
    measure("more", session.click, "@6")
    measure("wait", session.wait_for, text="Details loaded", timeout=2.5)
    finish = perf_counter()
    elapsed["delay"] = round((finish - saved) * 1000, 3)
    elapsed["all"] = round((finish - start) * 1000, 3)
    return elapsed


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", required=True, help="Existing QA profile name or ID")
    parser.add_argument("--rounds", type=int, default=25)
    parser.add_argument("--paced", action="store_true", help="Include normal pacing and typing delays")
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error("--rounds must be positive")

    with ThreadingHTTPServer(("127.0.0.1", 0), _make_handler("")) as server, TemporaryDirectory() as tmp:
        url = f"http://127.0.0.1:{server.server_port}/form"
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with MoltskinClient(agent_source="cli") as client:
                session = MoltskinBrowserSession(
                    client,
                    input_mode="human" if args.paced else "fast",
                    refs_store_path=Path(tmp) / "refs.json",
                )
                session.use_profile(args.profile, create=False)
                tab = session.new_tab(url)["target_id"]
                try:
                    session.wait_for("#save", timeout=5)
                    run_form(session, f"{url}?warmup", tab, args.paced)
                    samples = [run_form(session, f"{url}?round={n}", tab, args.paced) for n in range(args.rounds)]
                finally:
                    session.close_tab(tab)
        finally:
            server.shutdown()
            thread.join()
    medians = {key: round(median(row[key] for row in samples), 3) for key in samples[0]}
    print(json.dumps({"paced": args.paced, "median_ms": medians, "samples_ms": samples}, indent=2))


if __name__ == "__main__":
    main()
