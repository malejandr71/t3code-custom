"""Check the assembled control panel, static routes and desktop staging tree."""

from collections import Counter
from html.parser import HTMLParser
from pathlib import Path
import re
import shutil
from urllib.parse import urlsplit

from fastapi.testclient import TestClient

from moltskin.services.core.main import app
from moltskin.services.routers.static_web import I18N_LANGS, JS_FILES, STYLE_FILES
from scripts.verify_panel_assets import WEB, check_assets

REPO_ROOT = Path(__file__).resolve().parents[1]


class _Panel(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids = Counter()
        self.assets = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if attrs.get("id"):
            self.ids[attrs["id"]] += 1
        if tag == "script" and attrs.get("src"):
            self.assets.append(attrs["src"])
        elif tag == "link" and attrs.get("href"):
            self.assets.append(attrs["href"])


def test_panel_serves_all_declared_assets(data_dir):
    with TestClient(app) as client:
        html = client.get("/").text
        assert "@include" not in html
        panel = _Panel()
        panel.feed(html)
        panel.close()
        assert not {key: count for key, count in panel.ids.items() if count > 1}
        paths = [urlsplit(url).path for url in panel.assets]
        assert len(paths) == len(set(paths))
        for folder, ext, allowed in (("js", ".js", JS_FILES), ("styles", ".css", STYLE_FILES)):
            files = {p.stem for p in (WEB / folder).glob("*" + ext)}
            assert {Path(p).stem for p in paths if p.startswith(f"/{folder}/")} == allowed == files
        assert paths.index("/js/core.js") < paths.index("/js/workspaces.js")
        assert "/styles/layout.css" in paths and "/i18n.js" in paths
        assert I18N_LANGS == {p.stem for p in (WEB / "i18n").glob("*.json")}
        types = {".js": "javascript", ".css": "text/css", ".json": "application/json"}
        for url in panel.assets + [f"/i18n/{lang}.json" for lang in I18N_LANGS]:
            response = client.get(url)
            assert response.status_code == 200, url
            path = urlsplit(url).path
            expected = types.get(Path(path).suffix)
            if expected:
                assert expected in response.headers["content-type"], url
                assert response.content == (WEB / path.lstrip("/")).read_bytes(), url


def test_staged_panel_detects_missing_and_stale_files(tmp_path):
    staged = shutil.copytree(WEB, tmp_path / "web")
    assert not check_assets(staged)
    (staged / "js" / "workspaces.js").unlink()
    (staged / "styles" / "layout.css").write_text("/* stale */", encoding="utf-8")
    assert check_assets(staged) == [
        f"Missing web asset {Path('js/workspaces.js')}",
        f"Outdated web asset {Path('styles/layout.css')}",
    ]


def test_frontend_js_form_payloads_and_unguarded_dom_refs_match_html(data_dir):
    """Defense 3: prevent Issue #158-style bugs where JS reads a deleted DOM ID into a payload or dereferences null."""
    with TestClient(app) as client:
        html = client.get("/").text
    panel = _Panel()
    panel.feed(html)
    panel.close()
    known_ids = set(panel.ids.keys())

    # Include all standalone HTML templates & built-in plugin HTML partials.
    for extra_html in list(WEB.rglob("*.html")) + list((REPO_ROOT / "moltskin" / "plugins").glob("*/web/**/*.html")):
        sub = _Panel()
        sub.feed(extra_html.read_text(encoding="utf-8"))
        sub.close()
        known_ids.update(sub.ids.keys())

    all_js = sorted((WEB / "js").glob("*.js")) + sorted((REPO_ROOT / "moltskin" / "plugins").glob("*/web/js/*.js"))
    for js_file in all_js:
        txt = js_file.read_text(encoding="utf-8")
        for m in re.finditer(r'id\s*=\s*["\']([A-Za-z0-9_-]+)["\']', txt):
            known_ids.add(m.group(1))
        for m in re.finditer(r'\.id\s*=\s*["\']([A-Za-z0-9_-]+)["\']', txt):
            known_ids.add(m.group(1))

    # 1) Never read a nonexistent DOM ID directly into an object payload property (e.g. `tags: ($("fTags")?.value || "")`).
    payload_read_re = re.compile(
        r'^\s*[A-Za-z_][A-Za-z0-9_]*\s*:\s*.*(?:\$|document\.getElementById)\(\s*["\']([A-Za-z0-9_-]+)["\']\s*\)\??\.(?:value|checked)'
    )
    # 2) Never dereference a nonexistent DOM ID without an explicit `?.` or `if ($("id"))` guard on the same/preceding lines.
    direct_deref_re = re.compile(
        r'(?<![A-Za-z0-9_])(?:\$|document\.getElementById)\(\s*["\']([A-Za-z0-9_-]+)["\']\s*\)\.'
    )

    stale_payload_reads: list[tuple[str, int, str, str]] = []
    unguarded_derefs: list[tuple[str, int, str, str]] = []

    for js_file in all_js:
        rel = str(js_file.relative_to(REPO_ROOT))
        lines = js_file.read_text(encoding="utf-8").splitlines()
        for idx, line in enumerate(lines):
            lineno = idx + 1
            m_pay = payload_read_re.search(line)
            if m_pay:
                dom_id = m_pay.group(1)
                if dom_id not in known_ids:
                    stale_payload_reads.append((rel, lineno, dom_id, line.strip()))
            for m_ref in direct_deref_re.finditer(line):
                dom_id = m_ref.group(1)
                if dom_id in known_ids:
                    continue
                # Allow if explicitly guarded by `if (...$("dom_id")...)` on the current or enclosing lines
                window = "\n".join(lines[max(0, idx - 14) : idx + 1])
                if re.search(rf'\bif\s*\([^\n]*\$\(\s*["\']{re.escape(dom_id)}["\']\s*\)', window):
                    continue
                unguarded_derefs.append((rel, lineno, dom_id, line.strip()))

    assert not stale_payload_reads, f"JS form payload reads missing DOM IDs (Issue #158 risk): {stale_payload_reads}"
    assert not unguarded_derefs, f"JS unguarded dereferences of missing DOM IDs: {unguarded_derefs}"
