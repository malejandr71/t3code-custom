import hmac

import httpx
import pytest

from moltskin import client


@pytest.mark.parametrize(("endpoint", "trust_env"), [
    ("http://127.0.0.1:8123", False),
    ("http://localhost:8123", False),
    ("http://[::1]:8123", False),
    ("https://localhost:8123", True),
    ("http://localhost.example.com", True),
    ("http://127.0.0.1@other.example.com", True),
])
def test_only_plain_loopback_http_skips_proxy_discovery(monkeypatch, endpoint, trust_env):
    real_client = httpx.Client

    def build(**kwargs):
        assert kwargs["trust_env"] is trust_env
        return real_client(transport=httpx.MockTransport(lambda request: httpx.Response(200)), **kwargs)

    monkeypatch.setattr(client.httpx, "Client", build)
    with client.MoltskinClient(base_url=endpoint, token="example"):
        pass


@pytest.mark.parametrize("valid_proof", [True, False])
def test_connection_discovery_reuses_transport_and_isolates_each_probe(tmp_path, monkeypatch, valid_proof):
    for key in ("MOLTSKIN_API", "MOLTSKIN_TOKEN"):
        monkeypatch.delenv(key, raising=False)
    first, second = tmp_path / "first", tmp_path / "second"
    for directory, token, port in ((first, "old-token", "8764"), (second, "new-token", "8765")):
        directory.mkdir()
        (directory / "api.token").write_text(token)
        (directory / "manager-port").write_text(port)
    monkeypatch.setattr(client, "_candidate_data_dirs", lambda: [first, second])

    requests = []
    clients = []
    original_client = httpx.Client

    def health(request):
        requests.append(request)
        if len(requests) == 1:
            raise httpx.ConnectTimeout("not ready")
        challenge = request.url.params["panel_challenge"]
        token = b"new-token" if valid_proof else b"different-token"
        proof = hmac.digest(token, b"moltskin-panel-v1\0" + challenge.encode(), "sha256").hex()
        return httpx.Response(200, json={"panel_proof": proof}, headers={"Set-Cookie": "sample=1; Path=/"})

    def make_client(**kwargs):
        assert kwargs == {"trust_env": False, "timeout": 0.8}
        probe_client = original_client(transport=httpx.MockTransport(health), **kwargs)
        clients.append(probe_client)
        return probe_client

    monkeypatch.setattr(httpx, "Client", make_client)
    result = client._resolve_default_connection()
    if valid_proof:
        assert result == ("http://127.0.0.1:8765", "new-token")
    else:
        assert result == ("http://127.0.0.1:8764", "old-token")
    assert len(clients) == 1 and clients[0].is_closed
    assert [req.url.port for req in requests] == [8764, 8765, 8765]
    assert len({req.url.params["panel_challenge"] for req in requests}) == 3
    assert all("Authorization" not in req.headers and "Cookie" not in req.headers for req in requests)
