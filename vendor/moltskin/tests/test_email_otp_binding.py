"""Tests for Bound Email Window (`email_profile_id`) & Cross-Window Email OTP Extraction/Autofill."""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import threading
import time

from fastapi.testclient import TestClient
import pytest

from moltskin.services.core import cdp, db, email_otp, main
from moltskin.services.core.security import get_token


@pytest.fixture
def api(data_dir):
    db.init_db()
    with TestClient(
        main.app,
        headers={"Authorization": f"Bearer {get_token()}"},
        raise_server_exceptions=True,
    ) as client:
        yield client


def test_extract_otp_scoring_prioritizes_domain_and_rejects_noise():
    items = [
        {
            "subject": "Amazon Security Notice 2026 — Your security code is 112233",
            "snippet": "Do not share 112233 with anyone.",
            "unread": True,
        },
        {
            "subject": "TikTok 登录安全验证",
            "snippet": "2026年12月08日 您正在登录 TikTok，本次邮箱验证码：739184，5分钟内有效。",
            "unread": True,
        },
        {
            "subject": "Weekly Newsletter — 500000 creators joined in 2026!",
            "snippet": "Read our latest creator tips.",
            "unread": False,
        },
    ]
    # When target window is on tiktok.com, TikTok's 739184 wins over newer Amazon 112233 and ignores year 2026!
    picked = email_otp.extract_otp_from_mail_items(items, domain_hints=("tiktok",), expected_len=6)
    assert picked is not None
    assert picked["code"] == "739184"
    assert picked["matched_domain"] is True

    # Hyphenated 6-digit code e.g. "482-910" normalizes to "482910"
    hyp = email_otp.extract_otp_from_mail_items(
        [{"subject": "OpenAI — Your ChatGPT code is 482-910", "snippet": "", "unread": True}],
        domain_hints=("chatgpt", "openai"),
        expected_len=6,
    )
    assert hyp is not None
    assert hyp["code"] == "482910"


def test_profile_email_window_binding_crud_and_validation(api):
    mail_win = api.post(
        "/api/v1/profiles",
        json={"name": "Gmail · 独立接码窗", "social_platform": "gmail", "account_username": "ops@gmail.com"},
    ).json()["data"]

    soc_win = api.post(
        "/api/v1/profiles",
        json={
            "name": "TikTok · 美区主号",
            "social_platform": "tiktok",
            "email_profile_id": mail_win["id"],
        },
    ).json()["data"]
    assert soc_win["email_profile_id"] == mail_win["id"]
    assert soc_win["email_profile_name"] == "Gmail · 独立接码窗"

    # Self-binding must be rejected with 422
    self_bind = api.patch(f"/api/v1/profiles/{soc_win['id']}", json={"email_profile_id": soc_win["id"]})
    assert self_bind.status_code == 422

    # Non-existent target must be rejected with 422
    bad_bind = api.patch(f"/api/v1/profiles/{soc_win['id']}", json={"email_profile_id": "pf_nonexistent"})
    assert bad_bind.status_code == 422

    # Non-email window (e.g. Reddit/Shopee) must be rejected with 422
    non_mail_win = api.post(
        "/api/v1/profiles",
        json={"name": "Reddit · 社区号", "social_platform": "reddit"},
    ).json()["data"]
    non_mail_bind = api.patch(f"/api/v1/profiles/{soc_win['id']}", json={"email_profile_id": non_mail_win["id"]})
    assert non_mail_bind.status_code == 422

    # Unbinding works cleanly
    unbound = api.patch(f"/api/v1/profiles/{soc_win['id']}", json={"email_profile_id": ""}).json()["data"]
    assert unbound["email_profile_id"] is None
    assert unbound["email_profile_name"] == ""


@pytest.mark.skipif(
    __import__("os").getenv("MOLTSKIN_TEST_NATIVE_BROWSERS") != "1",
    reason="Native Moltskin Chromium 159 binary required for dual-window live CDP test",
)
def test_live_dual_window_chromium159_email_drilldown_and_segmented_otp_fill(tmp_path: Path):
    """Launch TWO real Chromium 159 windows:
    - Window 1 (Webmail): inbox list hides the 6 digits until the unread verification row is clicked!
    - Window 2 (Social Login): 6 separate `<input maxlength="1">` segmented digit cells!
    Verify cross-window reading (with automatic row click drill-down) + 6-cell segmented typing.
    """
    webmail_html = """<!doctype html>
<html><body style="font-family:sans-serif;padding:20px">
  <h2>Webmail Inbox</h2>
  <table style="width:520px;border-collapse:collapse">
    <tbody>
      <tr class="zA zE" id="row1" style="height:38px;cursor:pointer;border-bottom:1px solid #ddd">
        <td><strong>TikTok</strong> — Your login verification code (click to open)</td>
      </tr>
      <tr class="zA" style="height:38px;border-bottom:1px solid #ddd">
        <td>Welcome to Webmail 2026</td>
      </tr>
    </tbody>
  </table>
  <div class="a3s aiL" id="mailBody" style="display:none;width:480px;height:80px;padding:12px;margin-top:14px;border:1px solid #ccc">
    Hello creator, your TikTok verification code is 864209. Expires in 10 minutes.
  </div>
  <script>
    document.getElementById('row1').addEventListener('click', () => {
      document.getElementById('mailBody').style.display = 'block';
    });
  </script>
</body></html>"""

    login_otp_html = """<!doctype html>
<html><body style="font-family:sans-serif;padding:24px">
  <h3>Enter the 6-digit code we sent to your email</h3>
  <div id="otpRow" style="display:flex;gap:8px">
    <input maxlength="1" inputmode="numeric" style="width:38px;height:44px;text-align:center;font-size:18px" />
    <input maxlength="1" inputmode="numeric" style="width:38px;height:44px;text-align:center;font-size:18px" />
    <input maxlength="1" inputmode="numeric" style="width:38px;height:44px;text-align:center;font-size:18px" />
    <input maxlength="1" inputmode="numeric" style="width:38px;height:44px;text-align:center;font-size:18px" />
    <input maxlength="1" inputmode="numeric" style="width:38px;height:44px;text-align:center;font-size:18px" />
    <input maxlength="1" inputmode="numeric" style="width:38px;height:44px;text-align:center;font-size:18px" />
  </div>
</body></html>"""

    class _H(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            body = (webmail_html if self.path == "/mail" else login_otp_html).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_a):
            pass

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), _H)
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    from chromium.native import default_binary

    chrome_bin = str(default_binary())
    mail_dir = tmp_path / "mail_prof"
    target_dir = tmp_path / "target_prof"
    mail_dir.mkdir()
    target_dir.mkdir()

    procs = []
    try:
        for pdir, start_url in ((mail_dir, f"http://127.0.0.1:{port}/mail"), (target_dir, f"http://127.0.0.1:{port}/tiktok-login")):
            p = subprocess.Popen(
                [
                    chrome_bin,
                    f"--user-data-dir={pdir}",
                    "--remote-debugging-port=0",
                    "--headless=new",
                    "--no-first-run",
                    "--no-default-browser-check",
                    start_url,
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            procs.append(p)

        deadline = time.time() + 10
        while time.time() < deadline:
            if (mail_dir / "DevToolsActivePort").is_file() and (target_dir / "DevToolsActivePort").is_file():
                break
            time.sleep(0.1)
        time.sleep(1.2)

        # 1. Detect 6-box segmented OTP inputs in target window
        det = email_otp.detect_target_otp_field(target_dir)
        assert det["found"] is True
        assert det["mode"] == "segmented"
        assert det["expected_len"] == 6
        assert det["is_empty"] is True
        assert det["email_hint"] is True

        # 2. Read OTP from mail window (requires auto-clicking #row1 because snippet has no digits!)
        fake_mail_prof = {"startup_urls": f'["http://127.0.0.1:{port}/mail"]', "social_platform": "gmail"}
        found = email_otp._read_otp_once_from_running_email_dir(
            mail_dir, fake_mail_prof, domain_hints=("tiktok",), expected_len=6
        )
        assert found is not None
        assert found["code"] == "864209"

        # 3. Fill 864209 into the 6 segmented boxes in target window
        ok = email_otp.fill_otp_into_target(target_dir, det, found["code"])
        assert ok is True

        joined_val = cdp.evaluate(
            target_dir,
            "Array.from(document.querySelectorAll('#otpRow input')).map(i => i.value).join('')",
        )["result"]
        assert joined_val == "864209"
    finally:
        for p in procs:
            p.terminate()
            try:
                p.wait(timeout=4)
            except Exception:
                p.kill()
        httpd.shutdown()
