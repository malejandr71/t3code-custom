"""Transactional batch table commit, cookie retry backfill, and XLSX/CSV profile export."""

from __future__ import annotations

import json
import shutil
import sqlite3
import uuid
from typing import Any
from urllib.parse import quote

from moltskin._chromium.native import WEBRTC_IP_CAPABILITY, build_catalog

from .. import (
    chromium_presets,
    config,
    db,
    default_browser,
    email_oauth,
    profile_defaults,
    schemas,
    table_cookie_import,
    vault as secret_vault,
)
from ..secret_store import decrypt, encrypt
from .row_analyzer import (
    ParsedImportRow,
    _analyze_rows,
    _proxy_dedup_key,
)
from .schema import TableImportError, _MODULE_LABELS_ZH, max_import_rows
from .source_parsers import (
    _SOURCE_LABELS,
    _parse_input_table_with_source,
    detect_import_source,
    guess_column_mapping,
    sanitize_mapping,
)
from .spreadsheet_io import build_csv_bytes, build_xlsx_bytes


def _can_auto_webrtc_proxy() -> bool:
    try:
        cat_builds, cat_def, _ = build_catalog()
        sel_build = cat_builds.get(cat_def or "")
        if sel_build is not None and WEBRTC_IP_CAPABILITY not in sel_build.capabilities:
            return False
    except Exception:  # noqa: BLE001
        pass
    return True


def _retry_cookie_rows(
    parsed: list[ParsedImportRow], requested: list[dict[str, Any]] | None, excluded: set[int],
) -> dict[str, Any]:
    """This path cannot create a profile, group, proxy, or vault item."""
    if not isinstance(requested, list) or not requested or len(requested) > len(parsed):
        raise TableImportError("请提供本次导入失败的行号、批次和原窗口，禁止整表补写")
    source = {row.row_num: row for row in parsed}
    selected: dict[int, tuple[str, str]] = {}
    for target in requested:
        if not isinstance(target, dict):
            raise TableImportError("无效的补写目标")
        row_num, pid, batch = target.get("row_num"), target.get("profile_id"), target.get("batch_id")
        if (type(row_num) is not int or row_num in selected or row_num in excluded or row_num not in source
                or not isinstance(pid, str) or not pid or not isinstance(batch, str) or not batch):
            raise TableImportError("补写目标与原表格不一致，请核对后重试")
        selected[row_num] = (pid, batch)
    success, failed = [], []
    for number, (pid, batch) in selected.items():
        row = source[number]
        entry = table_cookie_import.apply(batch, row, pid, retry=True)
        (success if entry.get("cookies_applied") else failed).append(entry)
    return {
        "created": 0, "created_profiles": [], "created_proxy_ids": [], "failed_count": len(failed),
        "failed": failed, "cookie_failed_count": len(failed), "cookie_failed_rows": failed,
        "cookies_imported": len(success), "cookies_backfilled": len(success), "cookie_backfilled_rows": success,
    }


def commit_table(
    *,
    filename: str = "",
    file_bytes: bytes | None = None,
    pasted_text: str = "",
    raw_mapping: dict[str, Any] | None = None,
    excluded_rows: list[int] | None = None,
    reuse_proxy: bool = True,
    default_platform: str = "",
    default_modules: list[str] | None = None,
    default_group_id: str | None = None,
    sync_vault: bool = True,
    randomize_fingerprint: bool = True,
    os_family: str = "auto",
    keep_imported_ua: bool = False,
    backfill_missing_cookies: bool = False,
    retry_cookie_rows: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    headers, data_rows, had_header, source_hint = _parse_input_table_with_source(
        filename=filename,
        file_bytes=file_bytes,
        pasted_text=pasted_text,
    )
    detected_source = detect_import_source(headers, source_hint)
    auto_mapping = guess_column_mapping(headers, data_rows, had_header)
    mapping = sanitize_mapping(raw_mapping, len(headers), auto_mapping) if raw_mapping is not None else auto_mapping
    if detected_source["id"] == "generic" and not had_header and mapping.get("email_oauth_refresh_token") is not None:
        detected_source = {"id": "account_oauth_bundle", "label": _SOURCE_LABELS["account_oauth_bundle"]}

    parsed_rows, _ = _analyze_rows(
        data_rows,
        mapping,
        had_header=had_header,
        reuse_proxy=reuse_proxy,
        default_platform=default_platform,
        default_modules=default_modules,
        default_group_id=default_group_id,
        keep_imported_ua=keep_imported_ua,
    )

    excluded = {int(n) for n in (excluded_rows or [])}
    if backfill_missing_cookies or retry_cookie_rows is not None:
        return _retry_cookie_rows(parsed_rows, retry_cookie_rows, excluded)

    batch_id = uuid.uuid4().hex
    created_profiles: list[dict[str, Any]] = []
    created_proxy_ids: list[str] = []
    reused_proxy_count = 0
    created_groups: list[str] = []
    cookie_imported_profiles = 0
    cookie_backfilled_profiles = 0
    cookie_backfilled: list[dict[str, Any]] = []
    cookie_failed: list[dict[str, Any]] = []
    vault_synced = 0
    email_oauth_bound = 0
    failed: list[dict[str, Any]] = []
    skipped_duplicates: list[dict[str, Any]] = []
    skipped_excluded = 0
    batch_hw_sigs: list[str] = []
    hw_existing_collisions = 0
    hw_pool_exhausted = False
    hw_pool_size = 0

    can_auto_webrtc = _can_auto_webrtc_proxy()
    profile_limit = int(db.get_setting("profile_limit", 200) or 0)
    saved_defaults = profile_defaults.get_profile_defaults()

    with db.session() as conn:
        existing_groups_lower = {
            str(r["name"]).strip().lower(): r["id"]
            for r in conn.execute("SELECT id, name FROM groups").fetchall()
        }
        existing_proxies: dict[tuple[str, str, int, str, str], str] = {}
        for pr in conn.execute("SELECT id, protocol, host, port, username, password FROM proxies").fetchall():
            pr_pwd = ""
            if pr["password"]:
                try:
                    pr_pwd = decrypt(pr["password"]) or ""
                except Exception:  # noqa: BLE001
                    pr_pwd = ""
            key = (
                str(pr["protocol"]).lower(),
                str(pr["host"]).strip().lower(),
                int(pr["port"]),
                str(pr["username"] or "").strip(),
                pr_pwd,
            )
            existing_proxies[key] = pr["id"]
        existing_external_ids: dict[str, str] = {}
        ambiguous_external_ids: set[str] = set()
        for r in conn.execute("SELECT id, external_id FROM profiles WHERE external_id != ''"):
            ext = str(r["external_id"]).strip()
            if ext in existing_external_ids:
                ambiguous_external_ids.add(ext)
            else:
                existing_external_ids[ext] = str(r["id"])
        pending_imports = {
            (r["profile_id"], r["row_num"]): r["batch_id"]
            for r in conn.execute("SELECT profile_id, row_num, batch_id FROM pending_cookie_imports")
        }
        used_hw_sigs = chromium_presets.load_existing_hardware_signatures(conn)

    for item in parsed_rows:
        if item.row_num in excluded:
            skipped_excluded += 1
            continue
        if item.errors:
            failed.append(
                {
                    "row_num": item.row_num,
                    "name": item.name,
                    "external_id": item.external_id,
                    "reason": "；".join(item.errors),
                }
            )
            continue

        if item.external_id and item.external_id in existing_external_ids:
            existing_id = existing_external_ids[item.external_id]
            if item.external_id in ambiguous_external_ids:
                failed.append({"row_num": item.row_num, "name": item.name, "external_id": item.external_id,
                               "reason": "外部编号对应多个窗口，未修改任何窗口"})
                continue
            original_batch = pending_imports.get((existing_id, item.row_num))
            if item.cookies and original_batch:
                entry = table_cookie_import.apply(original_batch, item, existing_id, retry=True)
                if entry.get("cookies_applied"):
                    cookie_backfilled_profiles += 1
                    cookie_imported_profiles += 1
                    cookie_backfilled.append(entry)
                else:
                    failed.append(entry)
                    cookie_failed.append(entry)
                continue
            skipped_duplicates.append(
                {
                    "row_num": item.row_num,
                    "name": item.name,
                    "external_id": item.external_id,
                    "existing_profile_id": existing_id,
                    "reason": f"外部编号 {item.external_id} 已存在，已幂等跳过",
                }
            )
            continue

        ts = db.now()
        pkey = _proxy_dedup_key(item.proxy) if item.proxy is not None else None
        profile_id = f"pf_{uuid.uuid4().hex[:12]}"
        user_data_dir = config.PROFILES_DIR / profile_id
        created_dir = False
        row_group_created: tuple[str, str, str] | None = None  # (gkey, group_id, group_name)
        row_proxy_created: tuple[tuple[str, str, int, str], str] | None = None
        row_proxy_reused = False
        row_vault_synced = False
        row_hw_sig = ""
        row_hw_collision = False
        row_hw_exhausted = False
        row_hw_pool_size = 0
        final_name = item.name
        proxy_id: str | None = None
        group_id: str | None = item.group_id

        try:
            with db.session() as conn:
                conn.execute("BEGIN IMMEDIATE")

                if item.external_id:
                    dup_row = conn.execute(
                        "SELECT id FROM profiles WHERE external_id = ?",
                        (item.external_id,),
                    ).fetchone()
                    if dup_row is not None:
                        existing_external_ids[item.external_id] = dup_row["id"]
                        skipped_duplicates.append(
                            {
                                "row_num": item.row_num,
                                "name": item.name,
                                "external_id": item.external_id,
                                "existing_profile_id": dup_row["id"],
                                "reason": f"外部编号 {item.external_id} 已存在，已幂等跳过",
                            }
                        )
                        continue

                current_total = default_browser.count_user_profiles(conn)
                if profile_limit > 0 and current_total >= profile_limit:
                    failed.append(
                        {
                            "row_num": item.row_num,
                            "name": item.name,
                            "external_id": item.external_id,
                            "reason": f"已达环境数量上限（{profile_limit}），可在设置中调高上限后继续导入",
                        }
                    )
                    continue

                # Validate before making groups, proxies or directories. A requested
                # preset must never turn into an empty profile on a generation error.
                proxy_id = existing_proxies.get(pkey) if reuse_proxy and pkey else None
                px_country = px_tz = px_exit_ip = ""
                if proxy_id:
                    p_geo = conn.execute(
                        "SELECT country, timezone, exit_ip FROM proxies WHERE id=?",
                        (proxy_id,),
                    ).fetchone()
                    if p_geo is not None:
                        px_country = p_geo["country"] or ""
                        px_tz = p_geo["timezone"] or ""
                        px_exit_ip = p_geo["exit_ip"] or ""

                template_random_os = profile_defaults.hardware_random_os_family(saved_defaults)
                use_template_random = bool(template_random_os)
                row_cross_os_needs_preset = bool(
                    item.os_family
                    and not item.user_agent
                    and chromium_presets.resolve_os_family(item.os_family) != chromium_presets.host_platform.family
                )
                should_draw_preset = bool(randomize_fingerprint or use_template_random or row_cross_os_needs_preset)
                preset: dict[str, Any] = {}
                if should_draw_preset:
                    effective_os = (
                        item.os_family
                        or (os_family if os_family and os_family != "auto" else "")
                        or template_random_os
                        or os_family
                        or "auto"
                    )
                    try:
                        preset = chromium_presets.generate_chromium_preset(
                            effective_os,
                            proxy_country=px_country,
                            proxy_timezone=px_tz,
                            proxy_exit_ip=px_exit_ip,
                            exclude_signatures=used_hw_sigs or None,
                        )
                    except ValueError as exc:
                        failed.append(
                            {
                                "row_num": item.row_num,
                                "name": item.name,
                                "external_id": item.external_id,
                                "reason": str(exc),
                            }
                        )
                        continue
                    row_hw_pool_size = int(preset.get("hardware_pool_size") or 0)
                    row_hw_exhausted = bool(preset.get("hardware_pool_exhausted"))
                    row_hw_collision = bool(preset.get("hardware_collision"))

                # 1. Resolve or create group
                if not group_id and item.group_name:
                    gkey = item.group_name.strip().lower()
                    if gkey in existing_groups_lower:
                        group_id = existing_groups_lower[gkey]
                    else:
                        group_id = f"gp_{uuid.uuid4().hex[:12]}"
                        conn.execute(
                            "INSERT INTO groups(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
                            (group_id, item.group_name.strip(), ts, ts),
                        )
                        row_group_created = (gkey, group_id, item.group_name.strip())

                # 2. Resolve or create proxy
                if item.proxy is not None:
                    if proxy_id:
                        row_proxy_reused = True
                    else:
                        proxy_id = f"px_{uuid.uuid4().hex[:12]}"
                        enc_px_pass = encrypt(item.proxy["password"]) if item.proxy.get("password") else None
                        conn.execute(
                            "INSERT INTO proxies(id, name, protocol, host, port, username, password, created_at, updated_at) "
                            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            (
                                proxy_id,
                                item.proxy["name"],
                                item.proxy["protocol"],
                                item.proxy["host"],
                                int(item.proxy["port"]),
                                item.proxy.get("username"),
                                enc_px_pass,
                                ts,
                                ts,
                            ),
                        )
                        if pkey is not None:
                            row_proxy_created = (pkey, proxy_id)

                # 3. Merge row values + generated preset + global profile_defaults template
                final_name = db.available_profile_name(conn, item.name)
                enc_acc_pwd = encrypt(item.account_password) or "" if item.account_password else ""
                enc_totp = encrypt(item.totp_secret.strip()) or "" if item.totp_secret else ""
                enc_email_oauth = ""
                if item.has_email_oauth:
                    enc_email_oauth = email_oauth.encrypt_config(
                        {
                            "provider": email_oauth.PROVIDER_MICROSOFT_GRAPH,
                            "tenant": item.email_oauth_tenant or email_oauth.default_tenant_for_email(item.email_otp_address),
                            "email": item.email_otp_address,
                            "email_password": item.email_password,
                            "refresh_token": item.email_oauth_refresh_token,
                            "client_id": item.email_oauth_client_id,
                            "recovery_email": item.email_recovery_address,
                        }
                    )

                explicit_kwargs: dict[str, Any] = {"name": final_name}
                if item.startup_urls:
                    explicit_kwargs["startup_page"] = "custom"
                    explicit_kwargs["startup_urls"] = list(item.startup_urls)
                if should_draw_preset and preset:
                    # A separately imported screen must not inherit another template's
                    # unrelated window dimensions. Empty means the browser's default.
                    window_size = item.browser_window_size or (
                        "" if item.chromium_screen else preset.get("browser_window_size", "")
                    )
                    explicit_kwargs.update(
                        {
                            "chromium_platform": preset.get("chromium_platform") or "",
                            "chromium_webgl": preset.get("chromium_webgl") or "",
                            "chromium_hardware_concurrency": int(preset.get("chromium_hardware_concurrency") or 0),
                            "chromium_device_memory": int(preset.get("chromium_device_memory") or 0),
                            "chromium_screen": item.chromium_screen or preset.get("chromium_screen") or "",
                            "browser_window_size": window_size,
                        }
                    )
                    cross_os_preset_ua = (
                        (preset.get("chromium_user_agent") or "")
                        if preset.get("cross_os_simulated")
                        else ""
                    )
                    if use_template_random:
                        # Global template random mode: leave chromium_user_agent empty on same-OS
                        # so profiles track the live Chromium kernel, but populate preset UA when
                        # cross-OS simulated (e.g. Windows profile on macOS host — Issue #114).
                        if item.user_agent:
                            explicit_kwargs["chromium_user_agent"] = item.user_agent
                        elif cross_os_preset_ua:
                            explicit_kwargs["chromium_user_agent"] = cross_os_preset_ua
                    else:
                        if item.user_agent:
                            explicit_kwargs["chromium_user_agent"] = item.user_agent
                        elif cross_os_preset_ua:
                            explicit_kwargs["chromium_user_agent"] = cross_os_preset_ua
                        if randomize_fingerprint:
                            explicit_kwargs["chromium_canvas_noise"] = bool(preset.get("chromium_canvas_noise", False))
                            explicit_kwargs["chromium_audio_noise"] = bool(preset.get("chromium_audio_noise", False))
                        # Let preset auto-enable geo/webrtc ONLY when global template left them at standard
                        # (and never force WebRTC proxy-only mode on direct-connect profiles without a proxy).
                        if saved_defaults.get("geolocation", "standard") == "standard" and preset.get("geolocation"):
                            explicit_kwargs["geolocation"] = preset["geolocation"]
                        if (
                            proxy_id
                            and can_auto_webrtc
                            and saved_defaults.get("webrtc_policy", "standard") == "standard"
                            and preset.get("webrtc_policy")
                        ):
                            explicit_kwargs["webrtc_policy"] = preset["webrtc_policy"]
                else:
                    if item.chromium_screen:
                        explicit_kwargs["chromium_screen"] = item.chromium_screen
                    if item.browser_window_size:
                        explicit_kwargs["browser_window_size"] = item.browser_window_size
                    if item.user_agent:
                        explicit_kwargs["chromium_user_agent"] = item.user_agent

                draft_profile = schemas.ProfileCreate(**explicit_kwargs)
                effective, global_defs = profile_defaults.apply_defaults_to_new_profile(draft_profile, saved_defaults)

                effective_webrtc = profile_defaults.normalize_new_profile_policies(
                    has_proxy=bool(proxy_id),
                    defaults=global_defs,
                    webrtc_policy=effective.webrtc_policy,
                    explicit_webrtc=(global_defs.get("webrtc_policy", "standard") != "standard"),
                    can_auto_webrtc=can_auto_webrtc,
                )["webrtc_policy"]
                has_manual_locale = bool(
                    (effective.browser_timezone or "").strip() or (effective.browser_language or "").strip()
                )
                locale_auto_val = 0 if (has_manual_locale or global_defs.get("language_mode", "auto_ip") != "auto_ip") else 1
                eff_lang = effective.browser_language
                eff_tz = effective.browser_timezone
                if proxy_id and (px_country or px_tz or px_exit_ip):
                    px_lang, px_resolved_tz = profile_defaults.resolve_ip_locale(
                        proxy_country=px_country,
                        proxy_timezone=px_tz,
                        proxy_exit_ip=px_exit_ip,
                        allow_cached_direct_ip=False,
                    )
                    if locale_auto_val == 1:
                        eff_lang = eff_lang or px_lang
                        eff_tz = eff_tz or px_resolved_tz

                row_hw_sig = chromium_presets.hardware_signature(
                    {
                        "chromium_platform": effective.chromium_platform,
                        "chromium_webgl": effective.chromium_webgl,
                        "chromium_hardware_concurrency": effective.chromium_hardware_concurrency,
                        "chromium_device_memory": effective.chromium_device_memory,
                        "chromium_screen": effective.chromium_screen,
                        "browser_window_size": effective.browser_window_size,
                    }
                )

                user_data_dir.mkdir(mode=0o700, parents=True, exist_ok=False)
                created_dir = True

                conn.execute(
                    "INSERT INTO profiles(id, name, group_id, proxy_id, tags, remark, os, "
                    "fingerprint, user_data_dir, headless, status, created_at, updated_at, "
                    "engine, local_fonts, media_capture, geolocation, webrtc_policy, "
                    "startup_page, startup_urls, block_images, chromium_mute_audio, "
                    "social_platform, account_username, account_password, totp_secret, "
                    "email_otp_address, email_oauth_enc, sms_phone, "
                    "chromium_hardware_concurrency, chromium_device_memory, "
                    "browser_language, browser_timezone, locale_auto, browser_window_size, chromium_screen, "
                    "chromium_platform, chromium_webgl, chromium_canvas_noise, chromium_audio_noise, "
                    "chromium_user_agent, external_id) "
                    "VALUES (?, ?, ?, ?, ?, ?, 'native', '{}', ?, 0, 'ready', ?, ?, 'chromium', "
                    "?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        profile_id,
                        final_name,
                        group_id,
                        proxy_id,
                        json.dumps(item.tags, ensure_ascii=False),
                        item.remark,
                        str(user_data_dir),
                        ts,
                        ts,
                        effective.local_fonts,
                        effective.media_capture,
                        effective.geolocation,
                        effective_webrtc,
                        effective.startup_page,
                        json.dumps(effective.startup_urls, ensure_ascii=False),
                        int(bool(effective.block_images)),
                        int(bool(effective.chromium_mute_audio)),
                        item.social_platform,
                        item.account_username,
                        enc_acc_pwd,
                        enc_totp,
                        item.email_otp_address,
                        enc_email_oauth,
                        item.sms_phone,
                        int(effective.chromium_hardware_concurrency or 0),
                        int(effective.chromium_device_memory or 0),
                        eff_lang,
                        eff_tz,
                        locale_auto_val,
                        effective.browser_window_size,
                        effective.chromium_screen,
                        effective.chromium_platform,
                        effective.chromium_webgl,
                        int(bool(effective.chromium_canvas_noise)),
                        int(bool(effective.chromium_audio_noise)),
                        effective.chromium_user_agent,
                        item.external_id,
                    ),
                )
                if item.modules:
                    conn.execute(
                        "INSERT INTO profile_modules(profile_id, module) VALUES (?, ?) "
                        "ON CONFLICT(profile_id) DO UPDATE SET module=excluded.module",
                        (profile_id, item.modules),
                    )
                db.mount_default_extensions(conn, profile_id)

                if item.cookies:
                    table_cookie_import.remember(conn, batch_id, item, profile_id)

                # 4. Optional Vault sync inside the same per-row transaction (deduplicated by profile+platform+username)
                if sync_vault and (item.account_username or enc_acc_pwd or enc_totp):
                    site_url = effective.startup_urls[0] if effective.startup_urls else ""
                    secret_vault.upsert_vault_item(
                        conn,
                        profile_id=profile_id,
                        platform=item.social_platform,
                        username=item.account_username,
                        title=final_name,
                        site_url=site_url,
                        password_enc=enc_acc_pwd,
                        totp_secret_enc=enc_totp,
                        notes=item.remark,
                        ts=ts,
                    )
                    row_vault_synced = True
                if sync_vault and item.email_otp_address and item.email_password:
                    mail_plat, mail_url = email_oauth.infer_email_vault_meta(item.email_otp_address)
                    mail_notes = f"备用邮箱：{item.email_recovery_address}" if item.email_recovery_address else ""
                    secret_vault.upsert_vault_item(
                        conn,
                        profile_id=profile_id,
                        platform=mail_plat,
                        username=item.email_otp_address,
                        title=f"{mail_plat.capitalize()} · {item.email_otp_address}"[:120],
                        site_url=mail_url,
                        password_enc=encrypt(item.email_password) or "",
                        totp_secret_enc="",
                        notes=mail_notes,
                        ts=ts,
                    )
                    row_vault_synced = True
        except sqlite3.IntegrityError as exc:
            if created_dir:
                shutil.rmtree(user_data_dir, ignore_errors=True)
            if item.external_id and "external_id" in str(exc).lower():
                existing_id = ""
                try:
                    with db.session() as chk:
                        r = chk.execute("SELECT id FROM profiles WHERE external_id=?", (item.external_id,)).fetchone()
                        if r is not None:
                            existing_id = r["id"]
                except Exception:  # noqa: BLE001
                    pass
                if existing_id:
                    existing_external_ids[item.external_id] = existing_id
                skipped_duplicates.append(
                    {
                        "row_num": item.row_num,
                        "name": item.name,
                        "external_id": item.external_id,
                        "existing_profile_id": existing_id,
                        "reason": f"外部编号 {item.external_id} 已存在，已幂等跳过",
                    }
                )
                continue
            failed.append(
                {
                    "row_num": item.row_num,
                    "name": item.name,
                    "external_id": item.external_id,
                    "reason": f"写入失败：{exc}",
                }
            )
            continue
        except Exception as exc:  # noqa: BLE001
            if created_dir:
                shutil.rmtree(user_data_dir, ignore_errors=True)
            failed.append(
                {
                    "row_num": item.row_num,
                    "name": item.name,
                    "external_id": item.external_id,
                    "reason": f"写入失败：{exc}",
                }
            )
            continue

        # Row transaction committed cleanly — update in-memory trackers
        if row_group_created is not None:
            gkey, gid_new, gname_new = row_group_created
            existing_groups_lower[gkey] = gid_new
            created_groups.append(gname_new)
        if row_proxy_created is not None:
            pkey_new, pid_new = row_proxy_created
            existing_proxies[pkey_new] = pid_new
            created_proxy_ids.append(pid_new)
        elif row_proxy_reused:
            reused_proxy_count += 1
        if row_vault_synced:
            vault_synced += 1
        if item.has_email_oauth:
            email_oauth_bound += 1
        if item.external_id:
            existing_external_ids[item.external_id] = profile_id
        if row_hw_sig:
            used_hw_sigs[row_hw_sig] = used_hw_sigs.get(row_hw_sig, 0) + 1
            batch_hw_sigs.append(row_hw_sig)
        if row_hw_pool_size > hw_pool_size:
            hw_pool_size = row_hw_pool_size
        if row_hw_exhausted:
            hw_pool_exhausted = True
        if row_hw_collision:
            hw_existing_collisions += 1

        # 5. Optional Cookie write (disk artifact after committed DB row)
        cookie_written = 0
        if item.cookies:
            entry = table_cookie_import.apply(batch_id, item, profile_id, retry=False)
            cookie_written = int(entry.get("cookies_applied", 0))
            if cookie_written:
                cookie_imported_profiles += 1
            else:
                failed.append(entry)
                cookie_failed.append(entry)

        created_profiles.append(
            {
                "id": profile_id,
                "name": final_name,
                "external_id": item.external_id,
                "proxy_id": proxy_id,
                "group_id": group_id,
                "cookies_applied": cookie_written,
                "has_email_oauth": item.has_email_oauth,
                "hardware_signature": row_hw_sig,
            }
        )

    hw_collision_pairs = chromium_presets.count_collision_pairs(batch_hw_sigs)

    db.log(
        "profile.table_import",
        None,
        {
            "source": detected_source["id"],
            "created": len(created_profiles),
            "failed": len(failed),
            "skipped": skipped_excluded,
            "skipped_duplicates": len(skipped_duplicates),
            "proxies_created": len(created_proxy_ids),
            "proxies_reused": reused_proxy_count,
            "groups_created": len(created_groups),
            "vault_synced": vault_synced,
            "email_oauth_bound": email_oauth_bound,
            "cookies_imported": cookie_imported_profiles,
            "hardware_collision_pairs": hw_collision_pairs,
            "hardware_existing_collisions": hw_existing_collisions,
            "hardware_pool_exhausted": hw_pool_exhausted,
        },
    )

    return {
        "detected_source": detected_source,
        "created": len(created_profiles),
        "failed_count": len(failed),
        "skipped": skipped_excluded,
        "skipped_duplicates": len(skipped_duplicates),
        "skipped_duplicate_rows": skipped_duplicates,
        "proxies_created": len(created_proxy_ids),
        "proxies_reused": reused_proxy_count,
        "groups_created": len(created_groups),
        "vault_synced": vault_synced,
        "email_oauth_bound": email_oauth_bound,
        "cookies_imported": cookie_imported_profiles,
        "cookies_backfilled": cookie_backfilled_profiles,
        "cookie_backfilled_rows": cookie_backfilled,
        "cookie_failed_count": len(cookie_failed),
        "cookie_failed_rows": cookie_failed,
        "hardware_collision_pairs": hw_collision_pairs,
        "hardware_existing_collisions": hw_existing_collisions,
        "hardware_pool_exhausted": hw_pool_exhausted,
        "hardware_pool_size": hw_pool_size,
        "max_rows": max_import_rows(),
        "created_profiles": created_profiles,
        "created_proxy_ids": created_proxy_ids,
        "failed": failed,
    }


# ---------------------------------------------------------------------------
# Export active profiles & bound proxies to Excel (.xlsx) or CSV
# ---------------------------------------------------------------------------


def export_profiles_table(
    *,
    fmt: str = "xlsx",
    profile_ids: list[str] | None = None,
    include_secrets: bool = False,
) -> tuple[bytes, str, str]:
    """Export active browser profiles with bound proxies & accounts as .xlsx or .csv."""
    with db.session() as conn:
        if profile_ids:
            rows = []
            for start in range(0, len(profile_ids), 400):
                chunk = profile_ids[start : start + 400]
                placeholders = ",".join("?" for _ in chunk)
                rows.extend(
                    conn.execute(
                        f"""
                        SELECT p.*, g.name AS group_name, pm.module AS module_str,
                               px.protocol AS px_protocol, px.host AS px_host, px.port AS px_port,
                               px.username AS px_username, px.password AS px_password,
                               px.exit_ip AS px_exit_ip, px.country AS px_country
                        FROM profiles p
                        LEFT JOIN groups g ON g.id = p.group_id
                        LEFT JOIN profile_modules pm ON pm.profile_id = p.id
                        LEFT JOIN proxies px ON px.id = p.proxy_id
                        WHERE p.id IN ({placeholders})
                        """,
                        chunk,
                    ).fetchall()
                )
            rows.sort(key=lambda r: str(r["id"]))
            rows.sort(key=lambda r: str(r["created_at"] or ""), reverse=True)
        else:
            rows = conn.execute(
                """
                SELECT p.*, g.name AS group_name, pm.module AS module_str,
                       px.protocol AS px_protocol, px.host AS px_host, px.port AS px_port,
                       px.username AS px_username, px.password AS px_password,
                       px.exit_ip AS px_exit_ip, px.country AS px_country
                FROM profiles p
                LEFT JOIN groups g ON g.id = p.group_id
                LEFT JOIN profile_modules pm ON pm.profile_id = p.id
                LEFT JOIN proxies px ON px.id = p.proxy_id
                ORDER BY p.created_at DESC, p.id
                """
            ).fetchall()

    headers = [
        "窗口名称",
        "平台",
        "账号/邮箱",
        "账号密码" if include_secrets else "密码状态",
        "2FA/TOTP密钥" if include_secrets else "2FA状态",
        "绑定手机号",
        "代理IP",
        "出口地区",
        "所属分组",
        "所属模块",
        "起始页网址",
        "标签",
        "备注",
    ]
    grid: list[list[str]] = [headers]
    for r in rows:
        # Format proxy string
        px_str = ""
        if r["px_host"] and r["px_port"]:
            proto = r["px_protocol"] or "http"
            px_user = r["px_username"] or ""
            px_pwd = ""
            if include_secrets and r["px_password"]:
                try:
                    px_pwd = decrypt(r["px_password"]) or ""
                except Exception:  # noqa: BLE001
                    px_pwd = ""
            host_raw = str(r["px_host"])
            host_fmt = f"[{host_raw}]" if ":" in host_raw and not host_raw.startswith("[") else host_raw
            _ui_safe = "!$*+,-._~"
            if px_user and px_pwd:
                px_str = f"{proto}://{quote(px_user, safe=_ui_safe)}:{quote(px_pwd, safe=_ui_safe)}@{host_fmt}:{r['px_port']}"
            elif px_user:
                px_str = f"{proto}://{quote(px_user, safe=_ui_safe)}@{host_fmt}:{r['px_port']}"
            elif px_pwd:
                px_str = f"{proto}://:{quote(px_pwd, safe=_ui_safe)}@{host_fmt}:{r['px_port']}"
            else:
                px_str = f"{proto}://{host_fmt}:{r['px_port']}"

        acc_pwd = ""
        if r["account_password"]:
            if include_secrets:
                try:
                    acc_pwd = decrypt(r["account_password"]) or ""
                except Exception:  # noqa: BLE001
                    acc_pwd = ""
            else:
                acc_pwd = "已加密保存"

        totp_val = ""
        if r["totp_secret"]:
            if include_secrets:
                try:
                    totp_val = decrypt(r["totp_secret"]) or ""
                except Exception:  # noqa: BLE001
                    totp_val = ""
            else:
                totp_val = "已配置"

        try:
            urls_list = json.loads(r["startup_urls"] or "[]")
            urls_str = ", ".join(str(u) for u in urls_list if u)
        except (TypeError, ValueError):
            urls_str = ""
        try:
            tags_list = json.loads(r["tags"] or "[]")
            tags_str = ", ".join(str(t) for t in tags_list if t)
        except (TypeError, ValueError):
            tags_str = ""

        mods_raw = [m for m in str(r["module_str"] or "").split(",") if m]
        mods_str = ", ".join(_MODULE_LABELS_ZH.get(m, m) for m in mods_raw)

        grid.append(
            [
                str(r["name"] or ""),
                str(r["social_platform"] or ""),
                str(r["account_username"] or ""),
                acc_pwd,
                totp_val,
                str(r["sms_phone"] or ""),
                px_str,
                str(r["px_country"] or ""),
                str(r["group_name"] or ""),
                mods_str,
                urls_str,
                tags_str,
                str(r["remark"] or ""),
            ]
        )

    db.log(
        "profile.table_export",
        None,
        {"format": fmt, "count": len(rows), "include_secrets": bool(include_secrets)},
    )
    kind = (fmt or "xlsx").strip().lower()
    if kind == "csv":
        return build_csv_bytes(grid, neutralize_formulas=True), "text/csv; charset=utf-8", "moltskin-profiles.csv"
    return (
        build_xlsx_bytes([("浏览器窗口列表", grid)], neutralize_formulas=True),
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "moltskin-profiles.xlsx",
    )
