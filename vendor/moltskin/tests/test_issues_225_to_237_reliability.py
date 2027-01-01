"""Regression tests for reliability & data-safety fixes (#225, #226, #227, #228, #229, #231, #232, #236, #237)."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time

import httpx
import pytest
from fastapi.testclient import TestClient

from moltskin._platforms import current as host_platform
from moltskin.plugins.ai_accounts import store as ai_accounts_store
from moltskin.services.core import (
    ai_web_ops,
    cdp,
    config,
    cookies as cookie_store,
    db,
    launcher,
    main,
    secret_store,
    state_sync,
    updater,
)
from moltskin.services.core.security import get_token


def _sample_cookie(name: str = "sid", value: str = "tok_1", domain: str = ".example.test") -> dict:
    return {
        "name": name,
        "value": value,
        "domain": domain,
        "path": "/",
        "expires": int(time.time()) + 7200,
        "secure": True,
        "httpOnly": True,
        "sameSite": "lax",
    }


# ---------------------------------------------------------------------------
# Issue #225: SingletonLock PID/cmdline/hostname validation & stale lock cleanup
# ---------------------------------------------------------------------------


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX SingletonLock tests")
def test_issue225_singleton_lock_distinguishes_live_browser_from_stale_pid_reuse_and_host_drift(tmp_path):
    adapter = host_platform
    pdir = tmp_path / "pf_lock_test"
    pdir.mkdir()
    lock = pdir / "SingletonLock"
    sock = pdir / "SingletonSocket"
    cookie = pdir / "SingletonCookie"

    # 1. PID reuse: current pytest process is alive, but its cmdline does NOT use --user-data-dir=pdir.
    lock.symlink_to(f"{socket.gethostname()}-{os.getpid()}")
    sock.symlink_to("/tmp/nonexistent-moltskin-singleton-sock")
    cookie.symlink_to("1234567890")
    assert adapter.chromium_owns_directory(pdir) is False
    assert adapter.cleanup_stale_chromium_lock(pdir) is True
    assert not lock.is_symlink() and not sock.is_symlink() and not cookie.is_symlink()

    # 2. Hostname drift after DHCP/VPN with a dead PID: must NOT permanently block launch.
    lock.symlink_to("old-drifted-hostname.local-999999")
    assert adapter.chromium_owns_directory(pdir) is False
    assert adapter.cleanup_stale_chromium_lock(pdir) is True
    assert not lock.is_symlink()

    # 3. Genuine live process bound to --user-data-dir=pdir MUST be detected as busy and NOT cleaned.
    holder = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(30)", f"--user-data-dir={pdir}"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        # Even if hostname drifted while the real browser is still alive, PID cmdline match blocks double-launch!
        lock.symlink_to(f"old-drifted-hostname.local-{holder.pid}")
        assert adapter.chromium_owns_directory(pdir) is True
        assert adapter.cleanup_stale_chromium_lock(pdir) is False
        assert lock.is_symlink()

        # Prefix collision guard: a sibling directory pf_lock_test_2 must NOT match pf_lock_test.
        sibling = tmp_path / "pf_lock_test_2"
        sibling.mkdir()
        (sibling / "SingletonLock").symlink_to(f"{socket.gethostname()}-{holder.pid}")
        assert adapter.chromium_owns_directory(sibling) is False
    finally:
        holder.terminate()
        holder.wait(timeout=5)

    # Once the real holder exits, lock becomes stale and is cleaned cleanly.
    assert adapter.chromium_owns_directory(pdir) is False
    assert adapter.cleanup_stale_chromium_lock(pdir) is True
    assert not lock.is_symlink()


# ---------------------------------------------------------------------------
# Issue #226: Keychain/OS keyring rotation write failure fails closed + encrypt lock
# ---------------------------------------------------------------------------


def test_issue226_keychain_write_failure_during_rotation_never_falls_back_to_plaintext_file(
    data_dir, monkeypatch
):
    db.init_db()
    monkeypatch.setenv("MOLTSKIN_KEY_BACKEND", "os")
    monkeypatch.setattr(sys, "platform", "darwin")

    keychain_store: dict[str, bytes] = {}
    fail_writes = {"phase": ""}

    def fake_write(account: str, key: bytes) -> bool:
        if fail_writes["phase"] == "pending" and account.endswith(":pending"):
            return False
        if fail_writes["phase"] == "promote" and not account.endswith(":pending"):
            return False
        keychain_store[account] = key
        return True

    monkeypatch.setattr(secret_store, "_macos_keychain_write", fake_write)
    monkeypatch.setattr(secret_store, "_macos_keychain_read", lambda acc: keychain_store.get(acc))

    ct = secret_store.encrypt("keep-me-decryptable")
    with db.session() as conn:
        conn.execute(
            "INSERT INTO proxies(id,name,protocol,host,port,username,password,status,created_at,updated_at) "
            "VALUES ('px_k1','p1','http','1.2.3.4',8080,'u',?,'unchecked',?,?)",
            (ct, db.now(), db.now()),
        )
    assert secret_store.key_storage_mode() == "macos-keychain"
    assert not secret_store.key_path().exists()

    # Case A: Keychain write fails at Phase 1 (pending staging) -> abort BEFORE mutating DB; old key still decrypts.
    fail_writes["phase"] = "pending"
    with pytest.raises(secret_store.MasterKeyUnavailableError) as exc_a:
        secret_store.rotate_master_key()
    assert exc_a.value.reason == "keychain_write_failed"
    assert not secret_store.key_path().exists()
    with db.session() as conn:
        stored = conn.execute("SELECT password FROM proxies WHERE id='px_k1'").fetchone()[0]
    assert secret_store.decrypt(stored) == "keep-me-decryptable"

    # Case B: Keychain write fails at Phase 3 (active promotion) -> fail closed (NEVER write plain proxy.key),
    # keep pending key intact so decrypt/recovery can promote once keychain unlocks!
    fail_writes["phase"] = "promote"
    with pytest.raises(secret_store.MasterKeyUnavailableError) as exc_b:
        secret_store.rotate_master_key()
    assert exc_b.value.reason == "keychain_write_failed"
    assert not secret_store.key_path().exists()
    assert secret_store._read_pending_key() is not None

    # Once keychain unlocks, automatic recovery completes promotion and data remains 100% decryptable.
    fail_writes["phase"] = ""
    with db.session() as conn:
        rotated_pw = conn.execute("SELECT password FROM proxies WHERE id='px_k1'").fetchone()[0]
    assert secret_store.decrypt(rotated_pw) == "keep-me-decryptable"
    assert not secret_store.key_path().exists()


def test_issue226_encrypt_waits_for_rotation_lock(data_dir):
    secret_store.encrypt("seed")
    acquired_event = threading.Event()
    encrypted_out: list[str] = []

    def worker():
        acquired_event.set()
        encrypted_out.append(secret_store.encrypt("concurrent-secret") or "")

    with secret_store._ROTATION_LOCK:
        t = threading.Thread(target=worker)
        t.start()
        acquired_event.wait(timeout=2.0)
        time.sleep(0.05)
        assert encrypted_out == []
    t.join(timeout=2.0)
    assert len(encrypted_out) == 1
    assert secret_store.decrypt(encrypted_out[0]) == "concurrent-secret"


# ---------------------------------------------------------------------------
# Issue #227: Cookie write persists encrypted snapshots BEFORE scrubbing SQLite
# ---------------------------------------------------------------------------


def test_issue227_cookie_write_persists_encrypted_snapshot_before_scrubbing_sqlite(data_dir, monkeypatch):
    monkeypatch.setenv("MOLTSKIN_KEY_BACKEND", "file")
    pdir = config.profile_directory("pf_ck227")
    pdir.mkdir(mode=0o700, parents=True)

    # Seed an initial cookie and SQLite DB.
    cookie_store.write_chromium_cookies(pdir, [_sample_cookie("old_tok", "v1")], mode="replace")
    db_path = pdir / "Default" / "Network" / "Cookies"
    assert db_path.is_file()

    # Simulate disk-full / write failure when writing the new encrypted snapshot: SQLite scrub must NOT have run.
    scrub_called = {"count": 0}
    real_scrub = cookie_store._scrub_sqlite_file

    def spy_scrub(*args, **kwargs):
        scrub_called["count"] += 1
        return real_scrub(*args, **kwargs)

    monkeypatch.setattr(cookie_store, "_scrub_sqlite_file", spy_scrub)
    monkeypatch.setattr(
        secret_store,
        "_write_atomic_bytes",
        lambda *_a, **_kw: (_ for _ in ()).throw(OSError("No space left on device")),
    )

    with pytest.raises(OSError, match="No space left"):
        cookie_store.write_chromium_cookies(pdir, [_sample_cookie("new_tok", "v2")], mode="replace")

    assert scrub_called["count"] == 0
    # Existing portable snapshot remains intact!
    assert [c["name"] for c in cookie_store._read_portable_chromium_cookies(pdir, strict=True)] == ["old_tok"]


# ---------------------------------------------------------------------------
# Issue #228: AI import blocks running profiles; clear_session aborts on stop failure
# ---------------------------------------------------------------------------


def test_issue228_ai_import_blocks_running_profile_and_clear_session_aborts_on_stop_failure(
    data_dir, monkeypatch
):
    db.init_db()
    headers = {"Authorization": f"Bearer {get_token()}"}
    with TestClient(main.app, headers=headers) as client:
        prof = client.post("/api/v1/profiles", json={"name": "Muse-Live-228"}).raise_for_status().json()["data"]
        pid = prof["id"]
        pdir = Path(prof["user_data_dir"])
        cookie_store.write_chromium_cookies(pdir, [_sample_cookie("auth", "keep")], mode="replace")

        with db.session() as conn:
            conn.execute("UPDATE profiles SET status='running', social_platform='claude' WHERE id=?", (pid,))
            conn.execute(
                "INSERT INTO sessions(id, profile_id, pid, state, started_at) VALUES ('ses_228', ?, 99999, 'running', ?)",
                (pid, db.now()),
            )

        # 1. AI import targeting the running profile (via overwrite_existing or target_profile_id)
        #    must fail without overwriting DB or cookies.
        for extra_opts in ({"overwrite_existing": True}, {"target_profile_id": pid}):
            with pytest.raises(ValueError, match="正在运行"):
                ai_web_ops.import_ai_environments(
                    {
                        **extra_opts,
                        "environments": [
                            {
                                "name": "Muse-Live-228",
                                "platform": "claude",
                                "remark": "SHOULD_NOT_OVERWRITE",
                                "cookies": [_sample_cookie("auth", "overwritten")],
                            }
                        ],
                    }
                )
        with db.session() as conn:
            remark = conn.execute("SELECT remark FROM profiles WHERE id=?", (pid,)).fetchone()[0]
        assert remark != "SHOULD_NOT_OVERWRITE"
        assert [c["value"] for c in cookie_store._read_portable_chromium_cookies(pdir, strict=True)] == ["keep"]

        # 2. clear_session_and_relogin must NOT swallow launcher.stop failure and must NOT wipe cookies!
        acc = ai_accounts_store.create_account(
            {
                "provider_id": "muse",
                "name": "Muse-Acc-228",
                "profile_id": pid,
            }
        )
        monkeypatch.setattr(
            launcher,
            "stop",
            lambda _sid: (_ for _ in ()).throw(RuntimeError("stop refused")),
        )
        with pytest.raises(RuntimeError, match="无法停止正在运行的窗口"):
            ai_accounts_store.clear_session_and_relogin(acc["id"], relaunch=False)
        assert [c["value"] for c in cookie_store._read_portable_chromium_cookies(pdir, strict=True)] == ["keep"]


# ---------------------------------------------------------------------------
# Issue #229: Read-only GET /cookies & export helper never unlink portable snapshot
# ---------------------------------------------------------------------------


def test_issue229_read_cookies_and_export_helper_never_delete_portable_snapshot_when_live_empty(
    data_dir, monkeypatch
):
    db.init_db()
    headers = {"Authorization": f"Bearer {get_token()}"}
    with TestClient(main.app, headers=headers) as client:
        prof = client.post("/api/v1/profiles", json={"name": "ReadOnly229"}).raise_for_status().json()["data"]
        pid = prof["id"]
        pdir = Path(prof["user_data_dir"])
        cookie_store.save_portable_chromium_cookies(pdir, [_sample_cookie("precious", "v1")])
        assert (pdir / cookie_store.CHROMIUM_PORTABLE_FILENAME).is_file()

        with db.session() as conn:
            conn.execute("UPDATE profiles SET status='running' WHERE id=?", (pid,))
        monkeypatch.setattr(cdp, "export_live_cookies", lambda _d: [])

        resp = client.get(f"/api/v1/profiles/{pid}/cookies")
        assert resp.status_code == 200
        # Portable snapshot MUST still exist and be readable!
        assert (pdir / cookie_store.CHROMIUM_PORTABLE_FILENAME).is_file()
        assert [c["name"] for c in cookie_store._read_portable_chromium_cookies(pdir, strict=True)] == ["precious"]

        # Export helper must also preserve portable snapshot and fall back cleanly to reading it!
        with db.session() as conn:
            row = conn.execute("SELECT * FROM profiles WHERE id=?", (pid,)).fetchone()
        exported = ai_web_ops._exportable_profile_cookies(row)
        assert [c["name"] for c in exported] == ["precious"]
        assert (pdir / cookie_store.CHROMIUM_PORTABLE_FILENAME).is_file()


# ---------------------------------------------------------------------------
# Issue #231: state_sync._copy_tree stages atomically and rolls back on failure
# ---------------------------------------------------------------------------


def test_issue231_state_sync_copy_tree_preserves_target_on_copy_or_swap_failure(tmp_path, monkeypatch):
    src = tmp_path / "src_storage"
    dst = tmp_path / "dst_storage"
    (src / "sub").mkdir(parents=True)
    (src / "sub" / "new.dat").write_text("new-data", encoding="utf-8")
    (dst / "keep").mkdir(parents=True)
    (dst / "keep" / "session.dat").write_text("precious-existing-session", encoding="utf-8")

    # 1. Mid-copy failure while staging must leave dst completely untouched and leave no stage dirs.
    monkeypatch.setattr(
        state_sync.shutil,
        "copy2",
        lambda *_a, **_kw: (_ for _ in ()).throw(OSError("I/O error mid copy")),
    )
    with pytest.raises(OSError, match="I/O error"):
        state_sync._copy_tree(src, dst)
    assert (dst / "keep" / "session.dat").read_text(encoding="utf-8") == "precious-existing-session"
    assert not list(tmp_path.glob("*.sync-stage-*"))
    assert not list(tmp_path.glob("*.sync-bak-*"))

    # 2. Failure on final stage->dst rename must roll back backup->dst!
    monkeypatch.undo()
    real_rename = Path.rename

    def fail_stage_rename(self: Path, target: Path):
        if ".sync-stage-" in self.name:
            raise OSError("rename cross-device / permission failure")
        return real_rename(self, target)

    monkeypatch.setattr(Path, "rename", fail_stage_rename)
    with pytest.raises(OSError, match="rename"):
        state_sync._copy_tree(src, dst)
    assert (dst / "keep" / "session.dat").read_text(encoding="utf-8") == "precious-existing-session"
    assert not list(tmp_path.glob("*.sync-stage-*"))

    # 3. Happy path replaces dst cleanly and removes backup.
    monkeypatch.undo()
    copied = state_sync._copy_tree(src, dst)
    assert copied == len("new-data")
    assert (dst / "sub" / "new.dat").read_text(encoding="utf-8") == "new-data"
    assert not (dst / "keep" / "session.dat").exists()
    assert not list(tmp_path.glob("*.sync-bak-*"))


# ---------------------------------------------------------------------------
# Issue #232: Direct preset-draft WebRTC downgrade & proxy-unbind WebRTC revert
# ---------------------------------------------------------------------------


def test_issue232_direct_preset_draft_downgrades_webrtc_and_unbind_proxy_reverts(data_dir):
    db.init_db()
    headers = {"Authorization": f"Bearer {get_token()}"}
    with TestClient(main.app, headers=headers) as client:
        # Global default template has webrtc_policy="standard"
        client.put("/api/v1/settings", json={"profile_defaults": {"webrtc_policy": "standard"}}).raise_for_status()

        # 1. Preset preview draft carries webrtc_policy="proxy", but creating a DIRECT profile (no proxy_id)
        #    without explicit webrtc_policy must downgrade to "standard".
        draft_id = "22222222-2222-4222-8222-222222222222"
        prev = client.post(
            "/api/v1/profile-preset-preview",
            json={"draft_id": draft_id, "os": "macos"},
        ).raise_for_status().json()["data"]["preset"]
        assert prev["webrtc_policy"] == "proxy"

        direct = client.post(
            "/api/v1/profiles",
            json={
                "name": "Direct-From-Draft-232",
                "preset_draft_id": draft_id,
                "preset_selection_id": prev["preset_selection_id"],
            },
        ).raise_for_status().json()["data"]
        assert direct["proxy"] is None
        assert direct["webrtc_policy"] == "standard"

        # 2. Binding a proxy upgrades standard -> proxy; unbinding proxy reverts proxy -> standard!
        px = client.post(
            "/api/v1/proxies",
            json={"name": "Px-232", "protocol": "http", "host": "198.51.100.2", "port": 8080},
        ).raise_for_status().json()["data"]
        bound = client.patch(
            f"/api/v1/profiles/{direct['id']}",
            json={"proxy_id": px["id"]},
        ).raise_for_status().json()["data"]
        assert bound["webrtc_policy"] == "proxy"

        unbound = client.patch(
            f"/api/v1/profiles/{direct['id']}",
            json={"proxy_id": ""},
        ).raise_for_status().json()["data"]
        assert unbound["proxy"] is None
        assert unbound["webrtc_policy"] == "standard"


# ---------------------------------------------------------------------------
# Issue #236: Updater prerelease filter, download size cap, rollback relaunch
# ---------------------------------------------------------------------------


def test_issue236_updater_filters_prereleases_and_enforces_download_size_limit(data_dir, monkeypatch):
    db.init_db()
    monkeypatch.setattr(updater, "__version__", "1.0.20")
    monkeypatch.setattr(updater.sys, "platform", "darwin")
    monkeypatch.setattr(updater.platform, "machine", lambda: "arm64")

    # 1. Stable version must ignore GitHub prerelease and -beta/-rc tags.
    releases = [
        {
            "tag_name": "v1.0.22-rc.1",
            "name": "Moltskin 1.0.22-rc.1",
            "draft": False,
            "prerelease": True,
            "assets": [
                {"name": "Moltskin-1.0.22-rc.1-macOS-arm64.dmg", "browser_download_url": "https://ex/rc.dmg", "size": 100}
            ],
        },
        {
            "tag_name": "v1.0.21-beta.2",
            "name": "Moltskin 1.0.21-beta.2",
            "draft": False,
            "prerelease": False,
            "assets": [
                {"name": "Moltskin-1.0.21-beta.2-macOS-arm64.dmg", "browser_download_url": "https://ex/beta.dmg", "size": 100}
            ],
        },
        {
            "tag_name": "v1.0.21",
            "name": "Moltskin 1.0.21",
            "draft": False,
            "prerelease": False,
            "assets": [
                {"name": "Moltskin-1.0.21-macOS-arm64.dmg", "browser_download_url": "https://ex/stable.dmg", "size": 100}
            ],
        },
    ]
    orig_client = httpx.Client
    monkeypatch.setattr(
        updater.httpx,
        "Client",
        lambda *a, **kw: orig_client(transport=httpx.MockTransport(lambda _r: httpx.Response(200, json=releases))),
    )
    mgr = updater.UpdateManager()
    chk = mgr.check_for_updates()
    assert chk["has_update"] is True
    assert chk["latest_version"] == "1.0.21"

    # 2. Oversized download stream must be rejected before filling disk.
    monkeypatch.setattr(updater, "MAX_DOWNLOAD_BYTES", 1024)
    big_payload = b"A" * 2048
    big_sha = hashlib.sha256(big_payload).hexdigest()

    def oversize_handler(request: httpx.Request) -> httpx.Response:
        if str(request.url).endswith(".sha256"):
            return httpx.Response(200, text=f"{big_sha}  Moltskin-1.0.21-macOS-arm64.dmg\n")
        return httpx.Response(200, content=big_payload)

    monkeypatch.setattr(
        updater.httpx,
        "Client",
        lambda *a, **kw: orig_client(transport=httpx.MockTransport(oversize_handler)),
    )
    mgr._run_download_and_apply(
        {
            "latest_version": "1.0.21",
            "asset_name": "Moltskin-1.0.21-macOS-arm64.dmg",
            "asset_size": 0,
            "download_url": "https://ex/stable.dmg",
            "sha256_url": "https://ex/stable.dmg.sha256",
        }
    )
    assert mgr._job["state"] == "error"
    assert "超过安全上限" in mgr._job["error"]
    assert not (config.DATA_DIR / "updates" / "Moltskin-1.0.21-macOS-arm64.dmg").exists()


# ---------------------------------------------------------------------------
# Issue #237: JSON profile import preserves locale_auto=0 when locale is explicit
# ---------------------------------------------------------------------------


def test_issue237_json_profile_import_sets_locale_auto_from_imported_locale(data_dir):
    db.init_db()
    headers = {"Authorization": f"Bearer {get_token()}"}
    with TestClient(main.app, headers=headers) as client:
        res = client.post(
            "/api/v1/import/profiles",
            json={
                "profiles": [
                    {
                        "name": "ExplicitLocale237",
                        "engine": "chromium",
                        "browser_language": "ja-JP",
                        "browser_timezone": "Asia/Tokyo",
                    },
                    {
                        "name": "AutoLocale237",
                        "engine": "chromium",
                    },
                ]
            },
        )
        assert res.status_code == 200, res.text
        assert res.json()["data"]["created"] == 2

        with db.session() as conn:
            rows = {
                r["name"]: (r["browser_language"], r["browser_timezone"], int(r["locale_auto"]))
                for r in conn.execute(
                    "SELECT name, browser_language, browser_timezone, locale_auto FROM profiles"
                ).fetchall()
            }
        assert rows["ExplicitLocale237"] == ("ja-JP", "Asia/Tokyo", 0)
        assert rows["AutoLocale237"] == ("", "", 1)
