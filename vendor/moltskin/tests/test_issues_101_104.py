"""Regression tests for GitHub issues #101, #102, #103, and #104."""

from __future__ import annotations

import csv
from datetime import datetime, timedelta, timezone
import io
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import zipfile

from fastapi.testclient import TestClient
import pytest

from moltskin.plugins.scraper import router as scraper_plugin_router
from moltskin.services.core import (
    data_export,
    db,
    ecommerce_ops,
    kernel_manager,
    main,
    scheduler,
    scraper_ops,
    security,
    social_ops,
)

REPO_ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def api(builtin_plugins):
    with TestClient(
        main.app,
        headers={"Authorization": f"Bearer {security.get_token()}"},
        raise_server_exceptions=True,
    ) as client:
        yield client


# ---------------------------------------------------------------------------
# Issue #101: Update polling DOM ID & bounded exponential backoff
# ---------------------------------------------------------------------------


@pytest.mark.skipif(shutil.which("node") is None, reason="node required to run settings.js polling harness")
def test_issue_101_update_polling_reads_updCurVer_and_caps_error_backoff():
    settings_js = (REPO_ROOT / "web" / "js" / "settings-kernels-updates.js").read_text(encoding="utf-8")
    assert "updCurrentVer" not in settings_js
    assert '$("updCurVer")' in settings_js

    # Extract scheduleUpdatePolling() body and run two deterministic simulations in Node.
    start = settings_js.index("function scheduleUpdatePolling()")
    end = settings_js.index('\n$("updCheckBtn")', start)
    fn_src = settings_js[start:end]

    harness = r"""
const fnSrc = process.env.FN_SRC;
const vm = require("vm");

function runScenario(mode) {
  let timers = [];
  let nextTid = 1;
  let reloaded = false;
  let toasts = [];
  let delays = [];
  let apiCalls = 0;

  const sandbox = {
    updatePollTimer: null,
    PAGE_VERSION: "1.0.18",
    $: (id) => (id === "updCurVer" ? { textContent: "v1.0.18" } : null),
    renderUpdateView: () => {},
    toast: (msg, err) => toasts.push({ msg, err: Boolean(err) }),
    window: { location: { reload: () => { reloaded = true; } } },
    setTimeout: (cb, ms) => {
      const id = nextTid++;
      delays.push(ms);
      timers.push({ id, cb, ms });
      return id;
    },
    clearTimeout: (id) => {
      timers = timers.filter((t) => t.id !== id);
    },
    api: async () => {
      apiCalls += 1;
      if (mode === "upgrade") {
        if (apiCalls === 1) return { current_version: "1.0.18", job: { state: "applying" } };
        return { current_version: "1.0.19", job: { state: "idle" } };
      }
      throw new Error("network down");
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(fnSrc, sandbox);

  return (async () => {
    sandbox.scheduleUpdatePolling();
    for (let step = 0; step < 30 && timers.length > 0; step++) {
      const t = timers.shift();
      await t.cb();
    }
    return { reloaded, apiCalls, delays, toasts, pending: timers.length, timerCleared: sandbox.updatePollTimer === null };
  })();
}

(async () => {
  const upgrade = await runScenario("upgrade");
  const failing = await runScenario("fail");
  process.stdout.write(JSON.stringify({ upgrade, failing }));
})();
"""
    proc = subprocess.run(
        ["node", "-e", harness],
        env={**os.environ, "FN_SRC": fn_src},
        capture_output=True,
        text=True,
        check=True,
    )
    out = json.loads(proc.stdout)

    # Upgrade scenario: sees v1.0.18 -> v1.0.19 and triggers reload cleanly
    assert out["upgrade"]["reloaded"] is True
    assert out["upgrade"]["apiCalls"] == 2
    assert out["upgrade"]["timerCleared"] is True

    # Failure scenario: backs off exponentially and terminates at MAX_CONSEC_ERRORS (12)
    assert out["failing"]["reloaded"] is False
    assert out["failing"]["apiCalls"] == 12
    assert out["failing"]["pending"] == 0
    assert out["failing"]["timerCleared"] is True
    # Delays should start at 900ms and grow strictly before hitting 10000ms cap
    fail_delays = out["failing"]["delays"]
    assert fail_delays[0] == 900
    assert fail_delays[-1] == 10000
    assert fail_delays[3] > fail_delays[1]
    assert any(t["err"] for t in out["failing"]["toasts"])


# ---------------------------------------------------------------------------
# Issue #102: Scheduler midnight jitter rollover must NOT wrap to same morning
# ---------------------------------------------------------------------------


def test_issue_102_due_daily_midnight_jitter_rolls_to_next_day():
    tz = timezone(timedelta(hours=8))
    # Find a schedule_id whose jitter on Monday 2026-12-21 is >= 10 minutes (crossing midnight from 23:55)
    chosen_id = None
    chosen_jitter = 0
    for idx in range(500):
        sid = f"sch_midnight_{idx}"
        j = scheduler._daily_jitter_offset_minutes(sid, "2026-12-21", 25)
        if j >= 10:
            chosen_id = sid
            chosen_jitter = j
            break
    assert chosen_id is not None

    sched = {
        "id": chosen_id,
        "time_of_day": "23:55",
        "weekdays": [1],  # Monday only (2026-12-21 is Monday)
        "last_run_at": None,
    }
    cfg = {"jitter_minutes": 25}
    rollover_minute = (23 * 60 + 55 + chosen_jitter) - 1440  # minutes after 00:00 on Tue 2026-12-22
    assert rollover_minute >= 5

    # 1. On Monday morning at the wrapped-around clock time: MUST NOT fire!
    mon_morning = datetime(2026, 12, 21, 0, rollover_minute, 30, tzinfo=tz)
    assert scheduler._due_daily(sched, cfg, now=mon_morning) is False

    # 2. On Monday 23:55 before jitter elapses: MUST NOT fire yet!
    mon_night = datetime(2026, 12, 21, 23, 56, 0, tzinfo=tz)
    assert scheduler._due_daily(sched, cfg, now=mon_night) is False

    # 3. On Tuesday morning right after Monday's 23:55 + jitter lands: MUST fire!
    tue_rollover = datetime(2026, 12, 22, 0, rollover_minute, 30, tzinfo=tz)
    assert scheduler._due_daily(sched, cfg, now=tue_rollover) is True

    # 4. Once executed at Tuesday 00:rollover_minute:30, MUST NOT re-fire 2 minutes later
    sched_ran = {**sched, "last_run_at": tue_rollover.isoformat()}
    assert scheduler._due_daily(sched_ran, cfg, now=tue_rollover + timedelta(minutes=2)) is False

    # 5. If Tuesday is ALSO scheduled (weekdays=[1, 2]), Monday's post-midnight execution
    #    must NOT suppress Tuesday's own scheduled run!
    sched_mon_tue = {**sched_ran, "weekdays": [1, 2]}
    tue_jitter = scheduler._daily_jitter_offset_minutes(chosen_id, "2026-12-22", 25)
    tue_target = datetime(2026, 12, 22, 23, 55, 0, tzinfo=tz) + timedelta(minutes=tue_jitter)
    assert scheduler._due_daily(sched_mon_tue, cfg, now=tue_target + timedelta(seconds=30)) is True


# ---------------------------------------------------------------------------
# Issue #103: Kernel zip extraction defeats spoofed header zip bombs (CWE-409)
# ---------------------------------------------------------------------------


def _patch_zip_declared_uncompressed_size(zip_path: Path, spoofed_size: int) -> None:
    """Forge both local-file-header and central-directory uncompressed size fields in a single-entry zip."""
    raw = bytearray(zip_path.read_bytes())
    # Local file header signature PK\x03\x04 -> uncompressed size at offset +22 (uint32 LE)
    lfh = raw.find(b"PK\x03\x04")
    assert lfh != -1
    struct.pack_into("<I", raw, lfh + 22, spoofed_size)
    # Central directory header signature PK\x01\x02 -> uncompressed size at offset +24 (uint32 LE)
    cdh = raw.find(b"PK\x01\x02")
    assert cdh != -1
    struct.pack_into("<I", raw, cdh + 24, spoofed_size)
    zip_path.write_bytes(bytes(raw))


def test_issue_103_kernel_zip_extract_blocks_spoofed_header_bomb_and_preserves_exec(tmp_path, monkeypatch):
    # 1a. Real on-disk tampered zip where header claims 16 bytes for a 4096-byte payload
    bomb_zip = tmp_path / "bomb.zip"
    with zipfile.ZipFile(bomb_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("Browser/payload.bin", b"A" * 4096)
    _patch_zip_declared_uncompressed_size(bomb_zip, 16)

    with zipfile.ZipFile(bomb_zip, "r") as zf:
        assert zf.infolist()[0].file_size == 16

    monkeypatch.setattr(kernel_manager, "MAX_EXTRACTED_BYTES", 1024)
    out_bomb = tmp_path / "out_bomb"
    out_bomb.mkdir()
    with pytest.raises(kernel_manager.KernelError):
        kernel_manager._safe_extract_zip(bomb_zip, out_bomb)
    assert not (out_bomb / "Browser" / "payload.bin").exists()

    # 1b. Direct streaming byte-counter test (simulates stream yielding > file_size across Python versions)
    class _SpoofedStreamZip:
        def __init__(self, *_a, **_kw):
            self._info = zipfile.ZipInfo("Browser/stream_bomb.bin")
            self._info.file_size = 16

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def infolist(self):
            return [self._info]

        def open(self, _info, _mode="r"):
            return io.BytesIO(b"B" * 4096)

    out_stream = tmp_path / "out_stream"
    out_stream.mkdir()
    monkeypatch.setattr(kernel_manager.zipfile, "ZipFile", _SpoofedStreamZip)
    with pytest.raises(kernel_manager.KernelError, match="uncompressed size"):
        kernel_manager._safe_extract_zip(tmp_path / "virtual.zip", out_stream)
    assert not (out_stream / "Browser" / "stream_bomb.bin").exists()
    monkeypatch.undo()

    # 2. Normal small zip with Unix executable bit extracts cleanly and preserves +x on POSIX
    good_zip = tmp_path / "good.zip"
    with zipfile.ZipFile(good_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        info = zipfile.ZipInfo("Browser/chrome")
        info.external_attr = (0o100755 & 0xFFFF) << 16
        zf.writestr(info, b"#!/bin/sh\necho ok\n")
    out_good = tmp_path / "out_good"
    out_good.mkdir()
    kernel_manager._safe_extract_zip(good_zip, out_good)
    extracted = out_good / "Browser" / "chrome"
    assert extracted.read_bytes() == b"#!/bin/sh\necho ok\n"
    if os.name != "nt":
        assert os.access(extracted, os.X_OK)


# ---------------------------------------------------------------------------
# Issue #104: CSV formula injection (CWE-1236) neutralization across all exports
# ---------------------------------------------------------------------------


def test_issue_104_csv_formula_neutralization_helper_and_data_export():
    assert data_export.sanitize_csv_cell("=CMD|' /C calc'!A0") == "'=CMD|' /C calc'!A0"
    assert data_export.sanitize_csv_cell("+1+1") == "'+1+1"
    assert data_export.sanitize_csv_cell("-1+1") == "'-1+1"
    assert data_export.sanitize_csv_cell("@SUM(1+1)") == "'@SUM(1+1)"
    assert data_export.sanitize_csv_cell("\t=1+1") == "'\t=1+1"
    assert data_export.sanitize_csv_cell("  =HYPERLINK(\"https://evil\")") == "'  =HYPERLINK(\"https://evil\")"
    # Plain numbers (including negative floats/ints) must NOT be corrupted
    assert data_export.sanitize_csv_cell(-12.5) == -12.5
    assert data_export.sanitize_csv_cell("-12.5") == "-12.5"
    assert data_export.sanitize_csv_cell(42) == 42
    assert data_export.sanitize_csv_cell("Normal title") == "Normal title"

    csv_bytes, _mime, _fn = data_export.export_dataset(
        "csv",
        title="scraped",
        rows=[{"=bad_col": "=1+1", "price": -9.99, "note": "+cmd|calc"}],
    )
    rows = list(csv.reader(io.StringIO(csv_bytes.decode("utf-8-sig"))))
    assert rows[0] == ["'=bad_col", "price", "note"]
    assert rows[1] == ["'=1+1", "-9.99", "'+cmd|calc"]


def test_issue_104_scraper_ecommerce_and_social_csv_exports_neutralize_formulas(api):
    # Create one profile so scoped tokens and plugin rows can bind to it
    prof = api.post(
        "/api/v1/profiles",
        json={"name": "=HYPERLINK(\"https://evil\",\"win\")", "engine": "chromium"},
    ).raise_for_status().json()["data"]
    pid = prof["id"]
    scoped = security.create_scoped_token("csv-acl", ["read-only", "browser-control"], profile_ids=[pid])
    scoped_hdrs = {"Authorization": f"Bearer {scoped['token']}"}

    # 1. Scraper plugin filtered export & core export
    filtered_csv = scraper_plugin_router._export_filtered_records_csv([
        {
            "id": "rec_1",
            "job_id": "job_1",
            "source_url": "https://example.com",
            "profile_id": pid,
            "captured_at": "2026-12-24T00:00:00Z",
            "data": {"=evil_key": "=1+1", "author": "@attacker", "delta": "-5"},
        }
    ])
    f_rows = list(csv.reader(io.StringIO(filtered_csv)))
    assert "'=evil_key" in f_rows[0]
    assert "'=1+1" in f_rows[1]
    assert "'@attacker" in f_rows[1]
    assert "-5" in f_rows[1]

    # Seed a scraper record in DB to verify core scraper_ops.export_records_csv()
    with db.session() as conn:
        conn.execute(
            """INSERT INTO scraper_jobs (id, name, template_key, status, created_at, updated_at)
               VALUES ('job_csv_1', '+evil_job', 'custom', 'completed', '2026-12-24T00:00:00Z', '2026-12-24T00:00:00Z')"""
        )
        conn.execute(
            """INSERT INTO scraper_records (id, job_id, profile_id, source_url, data_json, captured_at)
               VALUES ('rec_csv_1', 'job_csv_1', ?, 'https://example.com', ?, '2026-12-24T00:00:00Z')""",
            (pid, json.dumps({"title": "=IMPORTXML(\"http://evil\",\"//a\")"})),
        )
    core_scraper_rows = list(csv.reader(io.StringIO(scraper_ops.export_records_csv())))
    assert core_scraper_rows[1][1] == "'+evil_job"
    assert core_scraper_rows[1][-1] == "'=IMPORTXML(\"http://evil\",\"//a\")"

    # 2. E-commerce core & scoped router CSV exports
    api.post(
        "/api/v1/ecommerce-ops/stores",
        json={"profile_id": pid, "store_name": "=CMD|' /C calc'!A0", "platform": "amazon", "region": "US"},
    ).raise_for_status()
    for resp in (
        api.get("/api/v1/ecommerce-ops/stores/export.csv"),
        api.get("/api/v1/ecommerce-ops/stores/export.csv", headers=scoped_hdrs),
    ):
        resp.raise_for_status()
        e_rows = list(csv.reader(io.StringIO(resp.content.decode("utf-8-sig"))))
        assert any(r[0] == "'=CMD|' /C calc'!A0" and r[3].startswith("'=HYPERLINK") for r in e_rows[1:])
    assert "'=CMD|' /C calc'!A0" in ecommerce_ops.export_stores_csv()

    # 3. Social analytics core & scoped router CSV exports
    api.post(
        f"/api/v1/social-ops/accounts/{pid}/snapshot",
        json={"platform": "x", "handle": "@SUM(1+1)", "followers": 100, "posts_count": 5},
    ).raise_for_status()
    for resp in (
        api.get("/api/v1/social-ops/analytics/export.csv"),
        api.get("/api/v1/social-ops/analytics/export.csv", headers=scoped_hdrs),
    ):
        resp.raise_for_status()
        s_rows = list(csv.reader(io.StringIO(resp.content.decode("utf-8-sig"))))
        assert any(r[0].startswith("'=HYPERLINK") and r[2] == "'@SUM(1+1)" for r in s_rows[1:])
    assert "'@SUM(1+1)" in social_ops.export_analytics_csv()
