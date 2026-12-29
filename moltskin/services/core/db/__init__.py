"""SQLite 数据层（标准库 sqlite3，单内核 Moltskin Chromium）— 模块化门面。"""

from __future__ import annotations

import json  # noqa: F401
import os  # noqa: F401
from pathlib import Path  # noqa: F401
import sqlite3  # noqa: F401

from .. import config  # noqa: F401
from .connection import (  # noqa: F401
    available_profile_name,
    connect,
    count_launches_since,
    get_setting,
    get_settings,
    local_date,
    log,
    mount_default_extensions,
    now,
    rows_to_dicts,
    session,
    set_setting,
    today_start_utc,
    valid_archived_sessions,
)
from .health import (  # noqa: F401
    _backup_db_before_migration,
    _current_schema_signature,
    _db_migration_lock,
    _expected_schema_columns,
    _external_id_conflicts,
    _external_index_ok,
    _file_sha256,
    _has_prior_data_evidence,
    _inspect_db_state,
    _needs_repair,
    _repair_profiles,
    check_db_integrity,
    db_health_status,
    list_pre_migrate_backups,
)
from .migrations import (  # noqa: F401
    _migrate,
    _migrate_trashed_profiles_to_chromium,
    _migrate_widevine_default_off,
    clear_legacy_starter_totp,
    init_db,
)
from .modules import (  # noqa: F401
    PROFILE_MODULES,
    _MODULE_AI,
    _MODULE_SHOP,
    _MODULE_SOCIAL,
    ensure_profile_modules,
    format_profile_modules,
    infer_profile_module,
    parse_profile_modules,
    valid_profile_modules,
)
from .schema import (  # noqa: F401
    PRE_MIGRATE_BACKUP_KEEP,
    SCHEMA,
    DatabaseBackupError,
    DatabaseCorruptionError,
    _INIT_DB_THREAD_LOCK,
    _MIGRATION_REVISION,
    _SCHEMA_SIGNATURE_KEY,
    _STARTER_TOTP_DIGESTS,
    _log,
)
from .seeding import (  # noqa: F401
    DEFAULT_COLLECT_WINDOW_NAME,
    DEFAULT_EMAIL_WINDOW_NAME,
    DEFAULT_STARTER_AI_PROFILES,
    DEFAULT_STARTER_ECOMMERCE_PROFILES,
    DEFAULT_STARTER_GROUPS,
    DEFAULT_STARTER_SOCIAL_PROFILES,
    _EMAIL_PLATFORM_KEYS,
    _build_starter_fingerprint_bundle,
    _starter_chromium_version_hint,
    backfill_starter_profile_fingerprints,
    ensure_default_collect_window,
    ensure_default_email_window,
    ensure_default_groups,
    ensure_default_module_presets,
    ensure_default_social_profiles,
)
