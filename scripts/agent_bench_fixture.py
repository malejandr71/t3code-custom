#!/usr/bin/env python3
"""Zero-dependency local benchmark fixture server for head-to-head AI Agent browser testing.

Starts two loopback origins simultaneously so evaluators (GPT/Codex, Claude Code, Antigravity)
can test Moltskin (`moltskin-browser`) and ego-lite (`ego-browser`) on the EXACT same
adversarial web controls without network variance:

  Origin A (main):  http://127.0.0.1:<PORT_A>
  Origin B (xorig): http://localhost:<PORT_B>   (different host + port = real cross-origin iframe)

Usage:
  python3 scripts/agent_bench_fixture.py            # prints JSON with URLs, Ctrl-C to stop
  python3 scripts/agent_bench_fixture.py --port-a 18901 --port-b 18902
"""

from __future__ import annotations

import argparse
import base64
import http.server
import json
import signal
import threading
import time
from urllib.parse import parse_qs, urlparse


FORM_HTML = b"""<!doctype html><meta charset="utf-8"><title>Local Agent QA</title>
<style>
body{font:18px system-ui;max-width:720px;margin:20px auto}
button,input,select{font:inherit;margin:6px;padding:6px}
</style>
<h1>QA Receipts</h1>
<label>Name <input id="name" name="name"></label><label>City <input id="city" name="city"></label><br>
<label>Country <select id="country"><option value="sg">Singapore</option><option value="de">Germany</option></select></label>
<label><input type="checkbox" id="notify">Notify</label><br>
<button id="save">Save receipt</button><button id="more">Show details</button>
<div id="result" role="status">Ready</div>
<script>
const el = id => document.getElementById(id);
let clicks = 0;
el('save').onclick = () => {
  el('result').innerText = [++clicks, el('name').value, el('city').value, el('country').value, el('notify').checked].join('|');
};
el('more').onclick = () => setTimeout(() => el('result').innerText = 'Details loaded', 140);
</script>"""


def _build_main_html(origin_b: str) -> bytes:
    dl_b64 = base64.b64encode(b"BENCH_BLOB_DOWNLOAD_OK_2026\n").decode("ascii")
    html = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Agent Browser Control Benchmark Fixture</title>
  <style>
    body {{ font-family: -apple-system, sans-serif; margin: 24px; max-width: 920px; line-height: 1.5; }}
    section {{ border: 1px solid #d0d7de; border-radius: 8px; padding: 14px 16px; margin-bottom: 16px; }}
    h2 {{ margin: 0 0 10px; font-size: 16px; }}
    .row {{ display: flex; gap: 12px; align-items: center; flex-wrap: wrap; margin: 8px 0; }}
    .box {{ width: 160px; height: 70px; border: 2px dashed #666; display: flex; align-items: center; justify-content: center; border-radius: 6px; user-select: none; }}
    #drag-item {{ padding: 8px 12px; background: #0969da; color: #fff; border-radius: 4px; cursor: grab; display: inline-block; }}
    #editor {{ border: 1px solid #888; padding: 8px; min-height: 44px; border-radius: 4px; background: #fffef5; }}
    #pad {{ border: 1px solid #333; background: #f6f8fa; cursor: crosshair; }}
    .hidden-input {{ position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }}
    iframe {{ border: 2px solid #999; width: 320px; height: 95px; }}
  </style>
</head>
<body>
  <h1>Agent Browser Control Benchmark Fixture</h1>
  <p id="status-banner">Ready.</p>

  <!-- T4: Shadow DOM (2-level nested) + Same-Origin iframe + Cross-Origin iframe + Delayed DOM -->
  <section id="sec-dom">
    <h2>T4: Shadow DOM, Same-Origin iframe, Cross-Origin iframe, Delayed Element</h2>
    <div id="shadow-outer"></div>
    <div class="row">
      <div>
        <div>Same-origin iframe:</div>
        <iframe id="same-origin-frame" src="/same-origin-frame"></iframe>
      </div>
      <div>
        <div>Cross-origin iframe ({origin_b}):</div>
        <iframe id="cross-origin-frame" src="{origin_b}/cross-origin-frame"></iframe>
      </div>
    </div>
    <div class="row">
      <button id="btn-delay" onclick="triggerDelay()">Spawn Delayed Button (1.2s)</button>
      <span id="delay-slot"></span>
    </div>
  </section>

  <!-- T5: Native Controls, Hidden File Input, Dialogs, Popup, Downloads -->
  <section id="sec-native">
    <h2>T5: Select, Visible & Hidden File Upload, Dialogs, Popup, Downloads</h2>
    <div class="row">
      <label>Country:
        <select id="country-select" name="country">
          <option value="us">United States</option>
          <option value="de">Germany</option>
          <option value="jp">Japan</option>
          <option value="sg">Singapore</option>
        </select>
      </label>
      <label>Visible Resume:
        <input id="file-visible" type="file" />
      </label>
      <button id="btn-hidden-upload" type="button" onclick="document.getElementById('file-hidden').click()">
        Upload Avatar (Hidden Input)
      </button>
      <input id="file-hidden" class="hidden-input" type="file" onchange="document.getElementById('hidden-upload-status').textContent = this.files[0]?.name || ''" />
      <span id="hidden-upload-status">none</span>
    </div>
    <div class="row">
      <button id="btn-alert" onclick="alert('Benchmark Alert!'); window.__alertDone = true; this.textContent='ALERT_OK'">Trigger Alert</button>
      <button id="btn-confirm" onclick="window.__confirmResult = confirm('Confirm Delete?'); this.textContent='CONFIRM_' + window.__confirmResult">Trigger Confirm</button>
      <button id="btn-prompt" onclick="window.__promptResult = prompt('Enter secret code:', 'default'); this.textContent='PROMPT_' + window.__promptResult">Trigger Prompt</button>
    </div>
    <div class="row">
      <a id="link-popup" href="/popup-target" target="_blank">Open Popup Tab</a>
      <a id="link-blob-dl" download="bench-blob.txt" href="data:text/plain;base64,{dl_b64}">Download Blob File</a>
      <a id="link-http-dl" href="/download-attachment">Download HTTP Attachment</a>
    </div>
  </section>

  <!-- T6: Rich Text (contenteditable), Drag & Drop, Canvas Coordinates -->
  <section id="sec-rich">
    <h2>T6: contenteditable, Drag & Drop, Canvas Coordinate Click</h2>
    <div>Editable compose box (initial text should be replaced):</div>
    <div id="editor" contenteditable="true" role="textbox" aria-label="Compose message">Old draft text to replace</div>
    <div class="row" style="margin-top:12px;">
      <div id="zone-a" class="box">
        <div id="drag-item">DragMe</div>
      </div>
      <div id="zone-b" class="box">Drop Zone B</div>
      <span id="drag-status">not-dropped</span>
    </div>
    <div class="row">
      <canvas id="pad" width="240" height="120"></canvas>
      <span id="canvas-status">no-click</span>
    </div>
  </section>

  <!-- T7: Stale DOM Mutation & Slow/Hung Endpoint -->
  <section id="sec-recovery">
    <h2>T7: Stale Ref & Slow Navigation</h2>
    <div class="row">
      <button id="btn-remove-target" onclick="const t=document.getElementById('ephemeral-btn'); if(t) t.remove(); document.getElementById('stale-status').textContent='removed'">Remove Ephemeral Button</button>
      <button id="ephemeral-btn" onclick="document.getElementById('stale-status').textContent='clicked'">Ephemeral Button</button>
      <span id="stale-status">present</span>
      <a id="link-slow" href="/slow?sec=12">Slow Page (12s)</a>
    </div>
  </section>

  <!-- Long spacer to test viewport fold hints & scrolling -->
  <section style="margin-top: 900px;" id="sec-bottom">
    <h2>Below-The-Fold Target</h2>
    <button id="btn-bottom" onclick="window.__bottomClicked = true; this.textContent='BOTTOM_OK'">Reach Bottom Button</button>
  </section>

  <script>
    // 2-level nested open Shadow DOM
    const outer = document.getElementById('shadow-outer').attachShadow({{ mode: 'open' }});
    outer.innerHTML = '<div style="padding:6px;border:1px solid #bbb;"><span>Outer Shadow: </span><button id="shadow-btn-1">Shadow L1 Btn</button><div id="shadow-inner"></div></div>';
    outer.getElementById('shadow-btn-1').addEventListener('click', (e) => {{
      window.__shadowL1Clicked = true;
      e.target.textContent = 'SHADOW_L1_OK';
    }});
    const inner = outer.getElementById('shadow-inner').attachShadow({{ mode: 'open' }});
    inner.innerHTML = '<div style="margin-top:6px;"><input id="shadow-input" placeholder="Nested shadow input" /> <button id="shadow-btn-2">Shadow L2 Submit</button></div>';
    inner.getElementById('shadow-btn-2').addEventListener('click', (e) => {{
      window.__shadowL2Value = inner.getElementById('shadow-input').value;
      e.target.textContent = 'SHADOW_L2_OK:' + window.__shadowL2Value;
    }});

    // Cross-origin postMessage listener so main page can verify cross-origin iframe interaction
    window.addEventListener('message', (ev) => {{
      if (ev.data && ev.data.type === 'CROSS_ORIGIN_OK') {{
        window.__crossOriginValue = ev.data.value;
        document.getElementById('status-banner').textContent = 'CROSS_ORIGIN_OK:' + ev.data.value;
      }}
    }});

    function triggerDelay() {{
      setTimeout(() => {{
        const slot = document.getElementById('delay-slot');
        slot.innerHTML = '<button id="btn-delayed-ready" onclick="window.__delayedClicked=true; this.textContent=\\'DELAYED_OK\\'">Delayed Action Ready</button>';
      }}, 1200);
    }}

    // Pointer-based drag & drop (works reliably with mousePressed -> mouseMoved -> mouseReleased)
    const dragItem = document.getElementById('drag-item');
    const zoneB = document.getElementById('zone-b');
    let dragging = false;
    dragItem.addEventListener('mousedown', () => {{ dragging = true; }});
    document.addEventListener('mouseup', (e) => {{
      if (!dragging) return;
      dragging = false;
      const r = zoneB.getBoundingClientRect();
      if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {{
        zoneB.textContent = '';
        zoneB.appendChild(dragItem);
        window.__dropped = true;
        document.getElementById('drag-status').textContent = 'dropped-in-zone-b';
      }}
    }});

    // Canvas target zone at center (x: 100..180, y: 40..80)
    const pad = document.getElementById('pad');
    const ctx = pad.getContext('2d');
    ctx.fillStyle = '#ddf4ff';
    ctx.fillRect(100, 40, 80, 40);
    ctx.strokeStyle = '#0969da';
    ctx.strokeRect(100, 40, 80, 40);
    ctx.fillStyle = '#0969da';
    ctx.font = '12px sans-serif';
    ctx.fillText('TARGET', 116, 64);
    pad.addEventListener('click', (e) => {{
      const r = pad.getBoundingClientRect();
      const x = Math.round(e.clientX - r.left);
      const y = Math.round(e.clientY - r.top);
      const hit = x >= 100 && x <= 180 && y >= 40 && y <= 80;
      window.__canvasClick = {{ x, y, hit }};
      document.getElementById('canvas-status').textContent = hit ? `HIT(${{x}},${{y}})` : `MISS(${{x}},${{y}})`;
    }});
  </script>
</body>
</html>
"""
    return html.encode("utf-8")


SAME_ORIGIN_FRAME_HTML = b"""<!doctype html>
<html><body style="font-family:sans-serif;margin:6px;">
  <label>Frame Note: <input id="frame-input" placeholder="Type inside iframe" /></label>
  <button id="frame-btn" onclick="parent.__sameOriginValue = document.getElementById('frame-input').value; this.textContent='FRAME_OK'">Save Frame</button>
</body></html>
"""

CROSS_ORIGIN_FRAME_HTML = b"""<!doctype html>
<html><body style="font-family:sans-serif;margin:6px;background:#fff8e1;">
  <label>Cross-Origin Code: <input id="x-input" placeholder="Cross-origin input" /></label>
  <button id="x-btn" onclick="const v=document.getElementById('x-input').value; parent.postMessage({type:'CROSS_ORIGIN_OK', value:v}, '*'); this.textContent='X_OK'">Submit Cross-Origin</button>
</body></html>
"""

POPUP_HTML = b"""<!doctype html>
<html><head><title>Benchmark Popup Page</title></head>
<body style="font-family:sans-serif;margin:20px;">
  <h1 id="popup-heading">Popup Verification Token: POPUP-9472</h1>
</body></html>
"""

ATTACHMENT_BYTES = b"BENCH_HTTP_ATTACHMENT_OK_2026\nline2=verified\n"


def _make_handler(origin_b: str, is_origin_b: bool = False):
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            if is_origin_b:
                if path == "/cross-origin-frame":
                    self._send(200, "text/html; charset=utf-8", CROSS_ORIGIN_FRAME_HTML)
                    return
                self._send(404, "text/plain", b"not found")
                return

            if path == "/" or path == "/index.html":
                self._send(200, "text/html; charset=utf-8", _build_main_html(origin_b))
            elif path == "/form":
                self._send(200, "text/html; charset=utf-8", FORM_HTML)
            elif path == "/same-origin-frame":
                self._send(200, "text/html; charset=utf-8", SAME_ORIGIN_FRAME_HTML)
            elif path == "/popup-target":
                self._send(200, "text/html; charset=utf-8", POPUP_HTML)
            elif path == "/download-attachment":
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Disposition", 'attachment; filename="bench-attachment.txt"')
                self.send_header("Content-Length", str(len(ATTACHMENT_BYTES)))
                self.end_headers()
                self.wfile.write(ATTACHMENT_BYTES)
            elif path == "/slow":
                qs = parse_qs(parsed.query)
                sec = min(30.0, max(1.0, float((qs.get("sec") or ["12"])[0])))
                time.sleep(sec)
                self._send(200, "text/html; charset=utf-8", f"<html><body>Slow done ({sec}s)</body></html>".encode())
            else:
                self._send(404, "text/plain", b"not found")

        def _send(self, code: int, ctype: str, body: bytes) -> None:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args) -> None:  # noqa: A002
            return

    return Handler


def main() -> int:
    parser = argparse.ArgumentParser(description="Run local dual-origin fixture for agent browser benchmarking.")
    parser.add_argument("--port-a", type=int, default=0, help="Port for main origin (127.0.0.1)")
    parser.add_argument("--port-b", type=int, default=0, help="Port for cross-origin iframe (localhost)")
    args = parser.parse_args()

    srv_b = http.server.ThreadingHTTPServer(("127.0.0.1", args.port_b), _make_handler("", is_origin_b=True))
    port_b = srv_b.server_address[1]
    origin_b = f"http://localhost:{port_b}"

    srv_a = http.server.ThreadingHTTPServer(("127.0.0.1", args.port_a), _make_handler(origin_b, is_origin_b=False))
    port_a = srv_a.server_address[1]
    origin_a = f"http://127.0.0.1:{port_a}"

    threading.Thread(target=srv_b.serve_forever, daemon=True).start()
    threading.Thread(target=srv_a.serve_forever, daemon=True).start()

    print(
        json.dumps(
            {
                "main_url": f"{origin_a}/",
                "cross_origin_url": f"{origin_b}/cross-origin-frame",
                "port_a": port_a,
                "port_b": port_b,
            },
            indent=2,
        ),
        flush=True,
    )

    stop_event = threading.Event()
    signal.signal(signal.SIGINT, lambda *_: stop_event.set())
    signal.signal(signal.SIGTERM, lambda *_: stop_event.set())
    while not stop_event.is_set():
        stop_event.wait(0.5)
    srv_a.shutdown()
    srv_b.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
