import asyncio

from fastapi.testclient import TestClient
import pytest

from moltskin.services.core import db, main, security, social_ops, team_sync, translator


@pytest.mark.parametrize(
    "path",
    [
        "/api/v1/native-translate/batch",
        "/api/v1/social-ops/media",
        "/api/v1/sync/import-bundle",
    ],
)
def test_oversized_stream_rejected(data_dir, monkeypatch, path):
    db.init_db()
    api = TestClient(main.app, headers={"Authorization": f"Bearer {security.get_token()}"})
    monkeypatch.setattr(translator, "_MAX_GATEWAY_BODY_BYTES", 8)
    monkeypatch.setattr(social_ops, "_MAX_MEDIA_BYTES", 8)
    monkeypatch.setattr(team_sync, "MAX_BUNDLE_BYTES", 8)
    response = api.post(
        path, content=iter([b'{"data":"', b"x" * 70000, b'"}']), headers={"Content-Type": "application/json"}
    )
    assert response.status_code == 413


@pytest.mark.parametrize(
    "path",
    [
        "/api/v1/backup/restore",
        "/api/v1/sync/import-bundle",
        "/api/v1/social-ops/media",
        "/api/v1/sms-inbox/webhook",
    ],
)
def test_oversized_upload_rejected(data_dir, monkeypatch, path):
    db.init_db()
    monkeypatch.setattr(team_sync, "MAX_BUNDLE_BYTES", 8)
    monkeypatch.setattr(social_ops, "_MAX_MEDIA_BYTES", 8)
    api = TestClient(main.app, headers={"Authorization": f"Bearer {security.get_token()}"})
    if path.endswith("restore"):
        response = api.post(path, content=b"x", headers={"Content-Length": str(3 * 1024**3)})
    elif path.endswith("bundle"):
        response = api.post(path, files={"file": ("test.mskin", b"x" * 70000)})
    else:
        response = api.post(path, content=b"x" * 131073)
    assert response.status_code == 413


def test_stream_stops_at_limit(monkeypatch):

    monkeypatch.setattr(translator, "_MAX_GATEWAY_BODY_BYTES", 8)
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/v1/native-translate/batch",
        "headers": [],
    }
    chunks = iter([b"12345678", b"9", b"unread"])

    async def receive():
        return {"type": "http.request", "body": next(chunks), "more_body": True}

    async def handler(scope, receive, send):
        assert (await receive())["body"] == b"12345678"
        await receive()

    async def send(message):
        pytest.fail("Unexpected response")

    with pytest.raises(main.HTTPException) as exc:
        asyncio.run(main.RequestBodyLimit(handler)(scope, receive, send))
    assert exc.value.status_code == 413
    assert next(chunks) == b"unread"
