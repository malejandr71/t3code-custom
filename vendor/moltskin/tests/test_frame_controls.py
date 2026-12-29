import asyncio
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
import subprocess
from threading import Thread

import pytest

from chromium.native import default_binary
from moltskin._platforms import current
from moltskin.services.core import cdp, cdp_async, frame_controls


@contextmanager
def serve_html(body):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            payload = body.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server.server_port
        finally:
            server.shutdown()
            thread.join()


@pytest.mark.parametrize("wrong", ["frame-ref:not-valid", "frame-ref:" + ":".join(["1" * 32] * 3) + ":1"])
def test_wrong_frame_ref_never_attaches(wrong):
    with pytest.raises(cdp.CDPError) as error:
        next(frame_controls.locate("page", "2" * 32, wrong))
    assert error.value.code == "STALE_FRAME_REF"


@pytest.mark.skipif(os.getenv("MOLTSKIN_TEST_NATIVE_BROWSERS") != "1", reason="requires native Chromium")
@pytest.mark.parametrize("use_async", [False, True], ids=["sync", "async"])
def test_visible_oopif_controls_and_stale_refs(tmp_path, use_async):
    child = """
    <label>Embedded note <input value="original"></label>
    <button onclick="parent.postMessage(document.querySelector('input').value, '*')"><span>Send note</span></button>
    <button hidden>Hidden control</button>
    """
    from pathlib import Path

    binary = current.resolve_chromium_binary(Path(os.getenv("MOLTSKIN_CHROMIUM_BINARY") or default_binary()))
    with serve_html(child) as child_port:
        child_origin = f"http://localhost:{child_port}"
        parent = f"""
        <output>empty</output><div style="height:1000px"></div>
        <iframe src="{child_origin}/" style="width:400px;height:130px;transform:scale(.8)"></iframe>
        <script>addEventListener('message', e => {{
          if(e.origin === '{child_origin}') document.querySelector('output').textContent = e.data;
        }})</script>"""
        with serve_html(parent) as parent_port:
            browser = subprocess.Popen(
                [
                    str(binary),
                    f"--user-data-dir={tmp_path}",
                    "--remote-debugging-port=0",
                    "--headless",
                    "--no-first-run",
                    "--no-default-browser-check",
                    *current.disposable_keychain_args(),
                    "about:blank",
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            try:

                def invoke(name, *args, **kwargs):
                    if use_async:
                        return asyncio.run(getattr(cdp_async, name)(tmp_path, *args, **kwargs))
                    return getattr(cdp, name)(tmp_path, *args, **kwargs)

                tab = invoke("navigate", f"http://127.0.0.1:{parent_port}/")["target_id"]
                assert invoke("snapshot", target_id=tab, scope="viewport")["elements"] == []
                data = invoke("snapshot", target_id=tab)
                widgets = {e["label"]: e for e in data["elements"]}
                assert set(widgets) == {"Embedded note", "Send note"}
                assert all(e["frame_origin"] == child_origin and "value" not in e for e in widgets.values())
                field = widgets["Embedded note"]["selector"]
                button = widgets["Send note"]["selector"]
                assert invoke("fill", field, "T4 worked", target_id=tab, humanize_input=False)["verified"]
                visible = invoke("snapshot", target_id=tab, scope="viewport")
                assert {el["label"] for el in visible["elements"]} == set(widgets)
                assert invoke("click", button, target_id=tab, humanize_input=False)["clicked"]
                assert (
                    invoke("evaluate", "document.querySelector('output').textContent", target_id=tab)["result"]
                    == "T4 worked"
                )

                # A covering element blocks the hit; no input is dispatched through it.
                invoke(
                    "evaluate",
                    """const cover = document.body.appendChild(document.createElement('div'));
                       cover.id = 'cover'; cover.style = 'position:fixed;inset:0;z-index:999'""",
                    target_id=tab,
                )
                with pytest.raises(cdp.CDPError) as covered:
                    invoke("click", button, target_id=tab, humanize_input=False)
                assert covered.value.code == "ELEMENT_OBSCURED"

                second = invoke("new_page", f"http://127.0.0.1:{parent_port}/")["target_id"]
                with pytest.raises(cdp.CDPError) as wrong_tab:
                    invoke("click", button, target_id=second, humanize_input=False)
                assert wrong_tab.value.code == "STALE_FRAME_REF"

                invoke(
                    "evaluate",
                    """new Promise(done => {
                       const f = document.querySelector('iframe');
                       f.addEventListener('load', () => done(true), {once:true});
                       f.src += '?second';
                       })""",
                    target_id=tab,
                )
                with pytest.raises(cdp.CDPError) as stale:
                    invoke("fill", field, "no", target_id=tab, humanize_input=False)
                assert stale.value.code == "STALE_FRAME_REF"
            finally:
                browser.terminate()
                browser.wait(timeout=10)
