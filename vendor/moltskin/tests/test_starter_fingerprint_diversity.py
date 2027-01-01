"""Tests for per-install cryptographic noise salt and host-OS-adaptive starter profile fingerprints."""
from __future__ import annotations

from moltskin.services.core import chromium, config, db
from platforms import current as host_platform


def test_per_device_noise_salt_isolates_identical_profile_ids_across_installs(tmp_path, monkeypatch):
    install_a = tmp_path / "device_a"
    install_b = tmp_path / "device_b"

    monkeypatch.setattr(config, "DATA_DIR", install_a)
    chromium._DEVICE_NOISE_SALT_CACHE = None
    salt_a = chromium.device_noise_salt()
    seeds_a = (
        chromium.canvas_noise_seed("pf_starter_soc_01"),
        chromium.client_rects_noise_seed("pf_starter_soc_01"),
        chromium.audio_noise_seed("pf_starter_soc_01"),
        chromium.hardware_seed("pf_starter_soc_01"),
    )

    # Simulate app restart on Device A: clearing in-memory cache must reload the exact same salt & seeds
    chromium._DEVICE_NOISE_SALT_CACHE = None
    assert chromium.device_noise_salt() == salt_a
    assert (
        chromium.canvas_noise_seed("pf_starter_soc_01"),
        chromium.client_rects_noise_seed("pf_starter_soc_01"),
        chromium.audio_noise_seed("pf_starter_soc_01"),
        chromium.hardware_seed("pf_starter_soc_01"),
    ) == seeds_a

    # Simulate separate user installation on Device B with the exact same starter profile_id
    monkeypatch.setattr(config, "DATA_DIR", install_b)
    chromium._DEVICE_NOISE_SALT_CACHE = None
    salt_b = chromium.device_noise_salt()
    seeds_b = (
        chromium.canvas_noise_seed("pf_starter_soc_01"),
        chromium.client_rects_noise_seed("pf_starter_soc_01"),
        chromium.audio_noise_seed("pf_starter_soc_01"),
        chromium.hardware_seed("pf_starter_soc_01"),
    )

    assert salt_a != salt_b
    assert len(salt_a) == 32 and len(salt_b) == 32
    assert seeds_a != seeds_b
    assert all(a != b for a, b in zip(seeds_a, seeds_b))


def test_fresh_install_seeds_host_os_coherent_fingerprints_for_all_22_starter_profiles(data_dir, monkeypatch):
    monkeypatch.delenv("MOLTSKIN_DISABLE_STARTER_GROUPS", raising=False)
    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    db.init_db()

    expected_os_prefix = (
        "macos:"
        if host_platform.family == "macos"
        else "linux:"
        if host_platform.family == "linux"
        else "windows:"
    )

    with db.session() as conn:
        rows = conn.execute(
            """
            SELECT p.*, COALESCE(pm.module, '') AS mod
            FROM profiles p
            LEFT JOIN profile_modules pm ON pm.profile_id = p.id
            ORDER BY p.id ASC
            """
        ).fetchall()

    assert len(rows) == 22
    hw_signatures = set()
    for r in rows:
        assert r["chromium_platform"].startswith(expected_os_prefix)
        # Issue #144: same-OS starter profiles leave UA blank for native kernel UA and follow profile_defaults
        assert r["chromium_user_agent"] == ""
        assert r["chromium_screen"] != ""
        assert r["browser_window_size"] != ""
        assert int(r["chromium_hardware_concurrency"]) >= 4
        assert int(r["chromium_device_memory"]) >= 4
        assert r["local_fonts"] == "restricted"
        assert r["webrtc_policy"] == "standard"
        assert r["geolocation"] == "auto"
        assert int(r["locale_auto"]) == 1
        if host_platform.family in ("macos", "windows"):
            assert r["chromium_webgl"] != ""

        # Issue #120: fresh install defaults to the stealth tier (Zero-Noise Pure Native) across all starter windows.
        assert int(r["chromium_canvas_noise"]) == 0
        assert int(r["chromium_audio_noise"]) == 0

        hw_signatures.add((r["chromium_webgl"], r["chromium_screen"], r["chromium_hardware_concurrency"]))

    # Across 21 starter profiles, randomized template draws produce multiple distinct hardware specs
    assert len(hw_signatures) >= 2


def test_backfill_upgrades_blank_legacy_starter_profiles_once(data_dir):
    db.init_db()
    with db.session() as conn:
        conn.execute(
            """
            INSERT INTO profiles (
              id, name, os, engine, startup_page, startup_urls, social_platform,
              chromium_canvas_noise, chromium_audio_noise, user_data_dir, status, created_at, updated_at
            ) VALUES (
              'pf_starter_soc_01', 'TikTok · 短视频主号', 'native', 'chromium', 'custom',
              '["https://www.tiktok.com/"]', 'tiktok', 1, 1, ?, 'ready', ?, ?
            )
            """,
            (str(data_dir / "pf_starter_soc_01"), db.now(), db.now()),
        )
        conn.execute("INSERT INTO profile_modules(profile_id, module) VALUES ('pf_starter_soc_01', 'social')")
        updated = db.backfill_starter_profile_fingerprints(conn, force=True)
        assert updated == 1
        # Idempotent without force=True
        assert db.backfill_starter_profile_fingerprints(conn) == 0
        row = conn.execute("SELECT * FROM profiles WHERE id='pf_starter_soc_01'").fetchone()

    assert row["chromium_platform"] != ""
    assert row["chromium_screen"] != ""
    assert row["chromium_user_agent"] == ""
    assert int(row["chromium_hardware_concurrency"]) >= 4
    assert row["webrtc_policy"] == "proxy"
    assert row["geolocation"] == "auto"
