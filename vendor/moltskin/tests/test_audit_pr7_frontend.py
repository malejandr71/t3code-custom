"""Regression tests for PR 7 Frontend Security, Resource Leaks, WCO, Dark Mode, and i18n."""

from __future__ import annotations

import glob
import json
from pathlib import Path
import re
import subprocess


ROOT = Path(__file__).resolve().parent.parent


def test_safe_http_url_helper_behavior():
    js = (
        "globalThis.window = globalThis;\n"
        + re.search(
            r"function safeHttpUrl\(raw\)\s*\{[\s\S]*?\n\}",
            (ROOT / "web/js/core.js").read_text(encoding="utf-8"),
        ).group(0)
        + "\nconsole.log(JSON.stringify({\n"
        "  https: safeHttpUrl('https://example.com/a?b=1'),\n"
        "  http: safeHttpUrl('http://example.com'),\n"
        "  js: safeHttpUrl('javascript:alert(1)'),\n"
        "  data: safeHttpUrl('data:text/html,<script>1</script>'),\n"
        "  protoRel: safeHttpUrl('//evil.example/x'),\n"
        "  empty: safeHttpUrl('')\n"
        "}));\n"
    )
    out = subprocess.check_output(["node", "-e", js], text=True)
    res = json.loads(out)
    assert res["https"] == "https://example.com/a?b=1"
    assert res["http"] == "http://example.com/"
    assert res["js"] == ""
    assert res["data"] == ""
    assert res["protoRel"] == ""
    assert res["empty"] == ""


def test_frontend_xss_and_url_sinks_escaped_and_validated():
    proxies_js = (ROOT / "web/js/proxies.js").read_text(encoding="utf-8")
    assert "${esc(countryTxt)}" in proxies_js
    assert '<span class="proxy-detail">${countryTxt}</span>' not in proxies_js

    scraper_js = (ROOT / "moltskin/plugins/scraper/web/js/ws-scraper.js").read_text(encoding="utf-8")
    assert "safeHttpUrl(rawUrl)" in scraper_js
    assert "safeHttpUrl(url)" in scraper_js

    agent_cards_js = (ROOT / "web/js/agent-cards.js").read_text(encoding="utf-8")
    assert "safeHttpUrl(card.url)" in agent_cards_js

    social_js = (ROOT / "moltskin/plugins/social/web/js/ws-social.js").read_text(encoding="utf-8")
    assert "safeHttpUrl(c.profile_url)" in social_js

    updates_js = (ROOT / "web/js/settings-kernels-updates.js").read_text(encoding="utf-8")
    assert "safeHttpUrl(info.html_url || info.release_url)" in updates_js
    assert '$("updatePanelCard")?.scrollIntoView' in updates_js
    assert '$("updCard")' not in updates_js


def test_frontend_resource_leaks_and_agent_takeover_state_fixed():
    live_js = (ROOT / "web/js/live-view.js").read_text(encoding="utf-8")
    assert "connectSeq" in live_js
    assert '$("liveViewMask").addEventListener("close"' in live_js

    dashboard_js = (ROOT / "web/js/dashboard-runtime.js").read_text(encoding="utf-8")
    assert '$("jobMask").addEventListener("close"' in dashboard_js
    assert "const done = await tick();" in dashboard_js

    social_suite_js = (ROOT / "web/js/social-suite.js").read_text(encoding="utf-8")
    assert "const done = await tick();" in social_suite_js

    monitor_js = (ROOT / "web/js/agent-monitor.js").read_text(encoding="utf-8")
    assert "(!opts.keepMeta || activeFrame !== st.objUrl)" in monitor_js

    history_js = (ROOT / "web/js/agent-history.js").read_text(encoding="utf-8")
    assert "teardownMonitorStream(pid, { keepMeta: true })" in history_js

    agent_js = (ROOT / "web/js/agent.js").read_text(encoding="utf-8")
    m = re.search(r'if \(ev\.confirm_kind === "takeover"\)\s*\{([\s\S]*?)\}\s*else\s*\{', agent_js)
    assert m is not None
    assert 'pausedForTakeoverPid = ""' not in m.group(1)

    ecom_js = (ROOT / "moltskin/plugins/ecommerce/web/js/ws-ecommerce.js").read_text(encoding="utf-8")
    assert "stopEcomTotpTicker" in ecom_js
    assert "ecomTotpBusy" in ecom_js


def test_wco_dark_mode_and_css_variables_clean():
    agent_css = (ROOT / "web/styles/agent.css").read_text(encoding="utf-8")
    assert ':root[data-win-wco="1"] .aia-top' in agent_css
    assert ':root[dir="rtl"][data-win-wco="1"]' in agent_css

    for rel in (
        "web/styles/modals.css",
        "web/styles/tokens.css",
        "web/styles/layout.css",
        "moltskin/plugins/ai_web/web/js/ws-ai-web.js",
        "moltskin/plugins/scraper/web/js/ws-scraper.js",
        "moltskin/plugins/scraper/web/partials/page-cli.html",
    ):
        text = (ROOT / rel).read_text(encoding="utf-8")
        assert "--border-strong" not in text, rel
        assert "--danger" not in text, rel
        assert "--surface-2" not in text, rel
        assert "var(--fg)" not in text, rel


def test_i18n_merges_exact_dict_and_zero_literal_x_in_tpl_targets():
    i18n_js = (ROOT / "web/i18n.js").read_text(encoding="utf-8")
    assert "payload.exact" in i18n_js

    files = sorted(glob.glob(str(ROOT / "web/i18n/*.json")))
    assert len(files) >= 19
    for fp in files:
        data = json.loads(Path(fp).read_text(encoding="utf-8"))
        for pair in data.get("tpl") or []:
            assert "${X}" not in pair[1], f"{Path(fp).name}: broken placeholder in {pair}"
