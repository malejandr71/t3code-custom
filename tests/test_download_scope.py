import asyncio

import httpx
import pytest
from fastapi import HTTPException

from moltskin.browser_cli import MoltskinBrowserSession
from moltskin.client import MoltskinClient, MoltskinError
from moltskin.services.routers import page_control


@pytest.mark.parametrize("server", ["legacy", "bad-ready", "unrecognized", "denied"])
def test_download_handshake_controls_callback_execution(tmp_path, server):
    path = tmp_path / "sample.txt"
    calls = []

    def handler(request):
        if server == "legacy":
            return httpx.Response(200, json={"data": {"behavior": "allow", "download_dir": str(tmp_path)}})
        if server == "bad-ready":
            return httpx.Response(
                200, headers={"content-type": "application/x-moltskin-download-scope"}, content=b"closed\n",
            )
        if server == "unrecognized":
            return httpx.Response(200, json={"data": {"behavior": "allow", "download_dir": "/wrong"}})
        return httpx.Response(403, json={"error": {"code": "PROFILE_ACL_DENIED", "message": "denied"}})

    with MoltskinClient(base_url="http://localhost", token="test") as client:
        client._client.close()
        client._client = httpx.Client(base_url="http://localhost", transport=httpx.MockTransport(handler))
        session = MoltskinBrowserSession(client, profile_id="test")

        def action():
            calls.append("called")
            path.write_bytes(b"sample")

        if server == "legacy":
            result = session.wait_for_download(action, save_dir=tmp_path)
            assert result["name"] == path.name and result["size"] == 6
            assert calls == ["called"]
        else:
            with pytest.raises(MoltskinError) as error:
                session.wait_for_download(action, save_dir=tmp_path)
            assert error.value.code == {
                "bad-ready": "DOWNLOAD_SCOPE_CLOSED",
                "unrecognized": "DOWNLOAD_SCOPE_UNSUPPORTED",
                "denied": "PROFILE_ACL_DENIED",
            }[server]
            assert not calls


@pytest.mark.parametrize("cancel", [False, True])
def test_download_scope_disarms_on_disconnect_and_cancellation(tmp_path, monkeypatch, cancel):
    events = []

    class Browser:
        def __init__(self, directory):
            assert directory == tmp_path

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            events.append("closed")

        async def call(self, method, params):
            assert method == "Browser.setDownloadBehavior"
            assert params == {"behavior": "allow", "downloadPath": str(tmp_path.resolve())}
            events.append("armed")

    monkeypatch.setattr(page_control.cdp_async, "AsyncCDPBrowserSession", Browser)

    async def run():
        ready = asyncio.Event()
        incoming = asyncio.Queue()

        async def send(message):
            if message["type"] == "http.response.body":
                assert events == ["armed"] and message["body"] == b"ready-v1\n"
                ready.set()

        stream = page_control._DownloadScopeResponse("fixture", tmp_path, str(tmp_path))
        task = asyncio.create_task(stream({}, incoming.get, send))
        await asyncio.wait_for(ready.wait(), timeout=1)
        if cancel:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        else:
            with pytest.raises(HTTPException) as busy:
                async with page_control._download_slot("other", str(tmp_path)):
                    pytest.fail("concurrent readers would attribute the same file to two profiles")
            assert busy.value.status_code == 409
            await incoming.put({"type": "http.disconnect"})
            await task
        assert events == ["armed", "closed"]
        async with page_control._download_slot("fixture", str(tmp_path)):
            pass

    asyncio.run(run())


def test_download_directory_key_follows_filesystem_identity(tmp_path):
    physical = tmp_path / "Destination"
    key = page_control._download_directory_key(str(physical))
    alias = tmp_path / "destination"
    if not alias.exists():  # case-sensitive volume
        alias.symlink_to(physical, target_is_directory=True)
    assert alias.samefile(physical)
    assert page_control._download_directory_key(str(alias)) == key
