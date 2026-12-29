"""Unit and live Chromium 159 tests for Enterprise Own-Number SMS OTP Gateway (`sms_otp.py`)."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import threading

from fastapi.testclient import TestClient
import pytest

from moltskin.services.core import cdp, db, launcher, main, sms_otp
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


def test_phone_normalization_and_webhook_formats(api):
    # 1. Phone normalization & country-code suffix matching
    assert sms_otp.phones_match("+1 (415) 555-0199", "14155550199")
    assert sms_otp.phones_match("+86 138-0013-8000", "13800138000")
    assert not sms_otp.phones_match("+14155550199", "+14155550198")

    # 2. Fetch auto-generated webhook secret
    cfg = api.get("/api/v1/sms-inbox/config").json()["data"]
    assert cfg["mode"] == "webhook"
    secret = cfg["webhook_secret"]
    assert secret.startswith("smsk_")

    # 3. Unauthenticated webhook POST without valid key is rejected (401)
    bad = api.post(
        "/api/v1/sms-inbox/webhook?key=wrong_key",
        headers={"Authorization": ""},
        json={"phone": "+14155550199", "content": "验证码 123456"},
    )
    assert bad.status_code == 401

    # 4. SmsForwarder JSON payload with sim_info (no master Bearer token needed, only ?key=)
    r1 = api.post(
        f"/api/v1/sms-inbox/webhook?key={secret}",
        headers={"Authorization": ""},
        json={
            "from": "10698000",
            "content": "【TikTok】739204，5分钟内有效，请勿泄露。",
            "sim_info": "SIM1_+14155550199",
        },
    )
    assert r1.status_code == 200
    assert r1.json()["data"]["code"] == "739204"
    assert r1.json()["data"]["phone_norm"] == "14155550199"

    # 5. Twilio / GoIP x-www-form-urlencoded payload via X-Webhook-Key header
    r2 = api.post(
        "/api/v1/sms-inbox/webhook",
        headers={
            "Authorization": "",
            "X-Webhook-Key": secret,
            "Content-Type": "application/x-www-form-urlencoded",
        },
        content="To=%2B14155550199&From=%2B12025550100&Body=Your+X.com+confirmation+code+is+582-914",
    )
    assert r2.status_code == 200
    assert r2.json()["data"]["code"] == "582914"

    # 6. Domain-aware selection picks X.com code (582914) over TikTok code (739204)
    best_x = sms_otp.find_best_sms_otp("+1 (415) 555-0199", domain_hints=("x.com", "twitter"), expected_len=6)
    assert best_x is not None and best_x["code"] == "582914"

    best_tt = sms_otp.find_best_sms_otp("4155550199", domain_hints=("tiktok",), expected_len=6)
    assert best_tt is not None and best_tt["code"] == "739204"

    # 7. Rotating secret immediately revokes old webhook key
    rotated = api.post("/api/v1/sms-inbox/rotate-secret").json()["data"]
    assert rotated["webhook_secret"] != secret
    revoked = api.post(
        f"/api/v1/sms-inbox/webhook?key={secret}",
        headers={"Authorization": ""},
        json={"phone": "+14155550199", "content": "验证码 999888"},
    )
    assert revoked.status_code == 401


def test_profile_sms_phone_validation_and_custom_enterprise_api_pull(api):
    # Invalid phone rejected with 422
    bad_prof = api.post(
        "/api/v1/profiles",
        json={"name": "坏手机号窗", "modules": ["social"], "sms_phone": "abc"},
    )
    assert bad_prof.status_code == 422
    assert bad_prof.json()["error"]["code"] == "INVALID_SMS_PHONE"

    # Valid phone saved and updatable
    ok_prof = api.post(
        "/api/v1/profiles",
        json={"name": "美区短信窗", "modules": ["social"], "social_platform": "shopify", "sms_phone": "+14155550999"},
    )
    assert ok_prof.status_code == 201
    pid = ok_prof.json()["data"]["id"]
    assert ok_prof.json()["data"]["sms_phone"] == "+14155550999"

    # Stand up a local mock Enterprise Modem Pool HTTP API verifying auth header & {phone} template
    seen_reqs: list[tuple[str, str]] = []

    class MockSmsPoolHandler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            seen_reqs.append((self.path, self.headers.get("Authorization", "")))
            body = json.dumps(
                {
                    "data": [
                        {
                            "receiver": "+14155550999",
                            "sender": "Shopify",
                            "sms": "Your Shopify security code is 840317. Do not share it.",
                        }
                    ]
                }
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):  # noqa: A002
            return

    srv = HTTPServer(("127.0.0.1", 0), MockSmsPoolHandler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        r_cfg = api.put(
            "/api/v1/sms-inbox/config",
            json={
                "mode": "custom_api",
                "api_url": f"http://127.0.0.1:{port}/api/messages?phone={{phone_digits}}",
                "api_header": "Authorization",
                "api_token": "ent_pool_secret_123",
            },
        )
        assert r_cfg.status_code == 200
        assert r_cfg.json()["data"]["has_api_token"] is True

        # Autofill endpoint pulls from custom_api even when window is closed (returns code, filled=False)
        r_fill = api.post(f"/api/v1/profiles/{pid}/autofill-sms-otp", json={"timeout_sec": 3})
        assert r_fill.status_code == 200
        data = r_fill.json()["data"]
        assert data["code"] == "840317"
        assert data["filled"] is False
        assert seen_reqs and "phone=14155550999" in seen_reqs[0][0]
        assert seen_reqs[0][1] == "Bearer ent_pool_secret_123"
    finally:
        srv.shutdown()
        srv.server_close()


def test_live_chromium159_sms_otp_segmented_autofill(api, monkeypatch):
    import os
    from chromium.native import default_binary

    if os.getenv("MOLTSKIN_TEST_NATIVE_BROWSERS") != "1":
        pytest.skip("Set MOLTSKIN_TEST_NATIVE_BROWSERS=1 to run native Chromium 159 OTP test")
    binary = default_binary()
    if not binary.is_file():
        pytest.skip(f"Real Moltskin Chromium 159 binary not present at {binary}")
    monkeypatch.setenv("MOLTSKIN_CHROMIUM_BINARY", str(binary))

    class OtpPageHandler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            html_bytes = (
                "<!doctype html><html><body>"
                "<h2>请输入手机短信收到的 6 位验证码</h2>"
                "<div style='display:flex;gap:8px'>"
                + "".join(
                    f"<input id='c{i}' type='text' inputmode='numeric' maxlength='1' style='width:38px;height:42px'>"
                    for i in range(6)
                )
                + "</div></body></html>"
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(html_bytes)

        def log_message(self, format, *args):  # noqa: A002
            return

    srv = HTTPServer(("127.0.0.1", 0), OtpPageHandler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()

    prof = api.post(
        "/api/v1/profiles",
        json={
            "name": "Live SMS OTP Win",
            "modules": ["social"],
            "headless": True,
            "sms_phone": "+14155550777",
            "startup_page": "custom",
            "startup_urls": [f"http://127.0.0.1:{port}/verify"],
        },
    ).json()["data"]
    pid = prof["id"]

    cfg = api.get("/api/v1/sms-inbox/config").json()["data"]
    api.post(
        f"/api/v1/sms-inbox/webhook?key={cfg['webhook_secret']}",
        headers={"Authorization": ""},
        json={"phone": "+14155550777", "content": "您的手机短信登录验证码为 904618，5分钟内有效。"},
    )

    session = None
    try:
        session = launcher.launch(pid, background=True)
        pdir = str(launcher._chromium_directory(main.get_profile_row(pid)))
        cdp.wait_for(pdir, selector="#c5", timeout=10.0)

        res = api.post(f"/api/v1/profiles/{pid}/autofill-sms-otp", json={"timeout_sec": 5}).json()["data"]
        assert res["code"] == "904618"
        assert res["filled"] is True

        joined = cdp.evaluate(
            pdir,
            "Array.from({length:6}, (_,i)=>document.getElementById('c'+i).value).join('')",
        )["result"]
        assert joined == "904618"
    finally:
        try:
            if session is not None:
                launcher.stop(session["session_id"])
        finally:
            srv.shutdown()
            srv.server_close()
