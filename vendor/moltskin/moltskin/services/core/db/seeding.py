"""Default starter groups, social/AI/ecommerce/collect/email preset windows, and fingerprint backfill."""

from __future__ import annotations

import json
import os
import sqlite3
from typing import Any

from .. import config
from .connection import get_setting, now
from .modules import PROFILE_MODULES, format_profile_modules, parse_profile_modules


DEFAULT_STARTER_GROUPS: tuple[tuple[str, str, int], ...] = (
    ("grp_preset_social_main", "社媒 · 矩阵主号", 10),
    ("grp_preset_social_warmup", "社媒 · 冷启动养号", 20),
    ("grp_preset_social_community", "社媒 · 社群私域", 25),
    ("grp_preset_ecom_stores", "电商 · 独立防关联店铺", 30),
    ("grp_preset_scraper_pool", "采集 · 轮转号池", 40),
)

DEFAULT_STARTER_SOCIAL_PROFILES: tuple[dict[str, Any], ...] = (
    {
        "id": "pf_starter_soc_01",
        "name": "TikTok · 短视频主号",
        "social_platform": "tiktok",
        "group_id": "grp_preset_social_main",
        "group_name": "社媒 · 矩阵主号",
        "tags": ["短视频", "主号"],
        "startup_url": "https://www.tiktok.com/",
        "remark": "TikTok 短视频发布与日常运营环境",
    },
    {
        "id": "pf_starter_soc_02",
        "name": "X · 推文运营号",
        "social_platform": "x",
        "group_id": "grp_preset_social_main",
        "group_name": "社媒 · 矩阵主号",
        "tags": ["推文", "资讯"],
        "startup_url": "https://x.com/home",
        "remark": "X (Twitter) 推文发布与互动环境",
    },
    {
        "id": "pf_starter_soc_03",
        "name": "Instagram · 视觉种草号",
        "social_platform": "instagram",
        "group_id": "grp_preset_social_main",
        "group_name": "社媒 · 矩阵主号",
        "tags": ["Reels", "图文"],
        "startup_url": "https://www.instagram.com/",
        "remark": "Instagram 图文轮播与 Reels 运营环境",
    },
    {
        "id": "pf_starter_soc_04",
        "name": "YouTube · 频道主号",
        "social_platform": "youtube",
        "group_id": "grp_preset_social_main",
        "group_name": "社媒 · 矩阵主号",
        "tags": ["长视频", "Shorts"],
        "startup_url": "https://www.youtube.com/",
        "remark": "YouTube 频道与 Shorts 创作环境",
    },
    {
        "id": "pf_starter_soc_05",
        "name": "Facebook · 公共主页号",
        "social_platform": "facebook",
        "group_id": "grp_preset_social_main",
        "group_name": "社媒 · 矩阵主号",
        "tags": ["公共主页", "品牌"],
        "startup_url": "https://www.facebook.com/",
        "remark": "Facebook 公共主页与内容运营环境",
    },
    {
        "id": "pf_starter_soc_06",
        "name": "LinkedIn · B2B 品牌号",
        "social_platform": "linkedin",
        "group_id": "grp_preset_social_main",
        "group_name": "社媒 · 矩阵主号",
        "tags": ["B2B", "职场"],
        "startup_url": "https://www.linkedin.com/feed/",
        "remark": "LinkedIn 职场洞察与海外客户建联环境",
    },
    {
        "id": "pf_starter_soc_07",
        "name": "Reddit · 社区口碑号",
        "social_platform": "reddit",
        "group_id": "grp_preset_social_warmup",
        "group_name": "社媒 · 冷启动养号",
        "tags": ["社区", "Karma"],
        "startup_url": "https://www.reddit.com/",
        "remark": "Reddit 垂直 Subreddit 讨论与养号环境",
    },
    {
        "id": "pf_starter_soc_08",
        "name": "Pinterest · 灵感图钉号",
        "social_platform": "pinterest",
        "group_id": "grp_preset_social_warmup",
        "group_name": "社媒 · 冷启动养号",
        "tags": ["图钉", "视觉引流"],
        "startup_url": "https://www.pinterest.com/",
        "remark": "Pinterest 视觉灵感与长尾搜索引流环境",
    },
    {
        "id": "pf_starter_soc_09",
        "name": "Discord · 社群管理号",
        "social_platform": "discord",
        "group_id": "grp_preset_social_community",
        "group_name": "社媒 · 社群私域",
        "tags": ["社群", "服务器"],
        "startup_url": "https://discord.com/app",
        "remark": "Discord 官方服务器与粉丝社群管理环境",
    },
    {
        "id": "pf_starter_soc_10",
        "name": "Telegram · 频道运营号",
        "social_platform": "telegram",
        "group_id": "grp_preset_social_community",
        "group_name": "社媒 · 社群私域",
        "tags": ["频道", "私域"],
        "startup_url": "https://web.telegram.org/",
        "remark": "Telegram 订阅频道与群组广播环境",
    },
)

DEFAULT_STARTER_AI_PROFILES: tuple[dict[str, Any], ...] = (
    {
        "id": "pf_starter_ai_01",
        "name": "ChatGPT",
        "social_platform": "chatgpt",
        "tags": ["AI 网页", "防封稳定"],
        "startup_url": "https://chatgpt.com/",
        "remark": "ChatGPT 独立指纹与会话稳定环境",
    },
    {
        "id": "pf_starter_ai_02",
        "name": "Claude",
        "social_platform": "claude",
        "tags": ["AI 网页", "防封稳定"],
        "startup_url": "https://claude.ai/new",
        "remark": "Claude 独立指纹与防降智稳定环境",
    },
    {
        "id": "pf_starter_ai_03",
        "name": "Gemini",
        "social_platform": "gemini",
        "tags": ["AI 网页", "防封稳定"],
        "startup_url": "https://gemini.google.com/app",
        "remark": "Google Gemini 独立登录与工作环境",
    },
    {
        "id": "pf_starter_ai_04",
        "name": "DeepSeek",
        "social_platform": "deepseek",
        "tags": ["AI 网页"],
        "startup_url": "https://chat.deepseek.com/",
        "remark": "DeepSeek 网页版独立会话环境",
    },
    {
        "id": "pf_starter_ai_05",
        "name": "Perplexity",
        "social_platform": "perplexity",
        "tags": ["AI 网页", "检索"],
        "startup_url": "https://www.perplexity.ai/",
        "remark": "Perplexity AI 调研与资料检索环境",
    },
    {
        "id": "pf_starter_ai_06",
        "name": "Grok",
        "social_platform": "grok",
        "tags": ["AI 网页"],
        "startup_url": "https://grok.com/",
        "remark": "Grok 实时热点与对话环境",
    },
)

DEFAULT_STARTER_ECOMMERCE_PROFILES: tuple[dict[str, Any], ...] = (
    {
        "id": "pf_starter_ecom_01",
        "name": "Amazon · 卖家中心模版",
        "social_platform": "amazon",
        "tags": ["跨境电商", "店铺模版"],
        "startup_url": "https://sellercentral.amazon.com/",
        "remark": "Amazon 独立店铺防关联环境模版（建议绑定固定住宅 IP）",
    },
    {
        "id": "pf_starter_ecom_02",
        "name": "TikTok Shop · 卖家中心模版",
        "social_platform": "tiktok_shop",
        "tags": ["跨境电商", "店铺模版"],
        "startup_url": "https://seller-us.tiktok.com/",
        "remark": "TikTok Shop 独立店铺运营环境模版",
    },
    {
        "id": "pf_starter_ecom_03",
        "name": "Shopify · 独立站后台模版",
        "social_platform": "shopify",
        "tags": ["跨境电商", "独立站"],
        "startup_url": "https://admin.shopify.com/",
        "remark": "Shopify 独立站后台管理与投放环境模版",
    },
    {
        "id": "pf_starter_ecom_04",
        "name": "Shopee · 店铺运营模版",
        "social_platform": "shopee",
        "tags": ["跨境电商", "店铺模版"],
        "startup_url": "https://seller.shopee.com/",
        "remark": "Shopee 跨境店铺独立登录环境模版",
    },
)



DEFAULT_COLLECT_WINDOW_NAME = "数据采集"
DEFAULT_EMAIL_WINDOW_NAME = "Gmail · 接码邮箱窗"
_EMAIL_PLATFORM_KEYS = {"gmail", "outlook", "protonmail", "yahoo", "email", "mail", "webmail", "hotmail"}


def _starter_chromium_version_hint() -> str:
    """Resolve installed Chromium version once per seeding pass to avoid repeated disk probes."""
    try:
        from moltskin._chromium import native as chromium_native
        _, default_ver, _ = chromium_native.build_catalog()
        if default_ver:
            return default_ver
    except Exception:  # noqa: BLE001
        pass
    return "159.0.0.0"


def _build_starter_fingerprint_bundle(
    mod_key: str,
    *,
    ver_hint: str,
    platform_key: str = "",
    exclude_signatures: dict[str, int] | None = None,
    conn: sqlite3.Connection | None = None,
) -> dict[str, Any]:
    """Generate a host-OS-matched, randomized coherent hardware fingerprint bundle for a starter window."""
    from .. import chromium_presets

    preset = chromium_presets.generate_chromium_preset(
        "auto",
        chromium_version=ver_hint,
        exclude_signatures=exclude_signatures or None,
    )
    if exclude_signatures is not None and (sig := preset.get("hardware_signature")):
        exclude_signatures[sig] = exclude_signatures.get(sig, 0) + 1
    raw_defs: Any = None
    if conn is not None:
        row = conn.execute("SELECT value FROM settings WHERE key='profile_defaults'").fetchone()
        if row:
            try:
                raw_defs = json.loads(row["value"])
            except Exception:
                raw_defs = None
    else:
        raw_defs = get_setting("profile_defaults", config.DEFAULTS["profile_defaults"])
    defs = raw_defs if isinstance(raw_defs, dict) else config.DEFAULTS["profile_defaults"]
    # AI Web windows always use Zero-Noise Pure Native mode; other starter windows follow global profile_defaults
    if mod_key == "ai_web":
        canvas_noise = 0
        audio_noise = 0
    else:
        canvas_noise = int(bool(defs.get("chromium_canvas_noise", False)))
        audio_noise = int(bool(defs.get("chromium_audio_noise", False)))
    lang = preset["browser_language"]
    tz = preset["browser_timezone"]
    if mod_key == "ai_web":
        if platform_key == "deepseek":
            lang = "zh-CN"
            tz = "Asia/Shanghai"
        else:
            lang = "en-US"
            tz = "America/Los_Angeles"
    eff_local_fonts = str(defs.get("local_fonts") or "restricted")
    if eff_local_fonts not in ("standard", "restricted"):
        eff_local_fonts = "restricted"
    eff_webrtc = str(defs.get("webrtc_policy") or "standard")
    if eff_webrtc not in ("standard", "proxy", "disabled"):
        eff_webrtc = "standard"
    eff_ua = str(preset.get("chromium_user_agent") or "") if preset.get("cross_os_simulated") else ""
    return {
        "chromium_platform": preset["chromium_platform"],
        "chromium_user_agent": eff_ua,
        "chromium_webgl": preset["chromium_webgl"],
        "chromium_screen": preset["chromium_screen"],
        "browser_window_size": preset["browser_window_size"],
        "browser_language": lang,
        "browser_timezone": tz,
        "locale_auto": 1,
        "local_fonts": eff_local_fonts,
        "chromium_hardware_concurrency": int(preset["chromium_hardware_concurrency"]),
        "chromium_device_memory": int(preset["chromium_device_memory"]),
        "chromium_canvas_noise": canvas_noise,
        "chromium_audio_noise": audio_noise,
        "webrtc_policy": eff_webrtc,
        "geolocation": "auto",
    }


def ensure_default_collect_window(conn: sqlite3.Connection, *, force: bool = False) -> str | None:
    """Seed one clean, no-account default collection window ('数据采集') with policy='allow' once."""
    if not force and (
        os.getenv("MOLTSKIN_DISABLE_STARTER_GROUPS") == "1"
        or "PYTEST_CURRENT_TEST" in os.environ
    ):
        return None
    seeded = conn.execute("SELECT value FROM settings WHERE key='default_collect_window_v2'").fetchone()
    if seeded and not force:
        return None

    existing = conn.execute("SELECT id FROM profiles WHERE name=?", (DEFAULT_COLLECT_WINDOW_NAME,)).fetchone()
    if existing is not None:
        pid = str(existing["id"])
        cur_mod = conn.execute("SELECT module FROM profile_modules WHERE profile_id=?", (pid,)).fetchone()
        merged = format_profile_modules([*parse_profile_modules(cur_mod["module"] if cur_mod else ""), "scraper"])
        conn.execute(
            "INSERT INTO profile_modules(profile_id, module) VALUES (?, ?) "
            "ON CONFLICT(profile_id) DO UPDATE SET module=excluded.module",
            (pid, merged),
        )
    else:
        pid = "pf_default_scraper"
        if conn.execute("SELECT 1 FROM profiles WHERE id=?", (pid,)).fetchone():
            pid = f"pf_{os.urandom(6).hex()}"
        udd = config.PROFILES_DIR / pid
        udd.mkdir(mode=0o700, parents=True, exist_ok=True)
        ts = now()
        from .. import chromium_presets

        used_hw = chromium_presets.load_existing_hardware_signatures(conn)
        fp = _build_starter_fingerprint_bundle(
            "scraper",
            ver_hint=_starter_chromium_version_hint(),
            exclude_signatures=used_hw,
            conn=conn,
        )
        conn.execute(
            """
            INSERT INTO profiles (
              id, name, group_id, proxy_id, tags, remark, os, engine,
              startup_page, startup_urls, social_platform,
              chromium_platform, chromium_user_agent, chromium_webgl,
              chromium_screen, browser_window_size, browser_language, browser_timezone, locale_auto,
              local_fonts, chromium_hardware_concurrency, chromium_device_memory,
              chromium_canvas_noise, chromium_audio_noise, webrtc_policy, geolocation,
              user_data_dir, status, created_at, updated_at
            ) VALUES (?, ?, NULL, NULL, ?, ?, 'native', 'chromium', 'blank', '[]', '', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)
            """,
            (
                pid,
                DEFAULT_COLLECT_WINDOW_NAME,
                json.dumps(["默认采集", "免登录"], ensure_ascii=False),
                "默认免登录采集窗口，无需账号密码，可直接用于公开网页与接口数据采集",
                fp["chromium_platform"],
                fp["chromium_user_agent"],
                fp["chromium_webgl"],
                fp["chromium_screen"],
                fp["browser_window_size"],
                fp["browser_language"],
                fp["browser_timezone"],
                fp["local_fonts"],
                fp["chromium_hardware_concurrency"],
                fp["chromium_device_memory"],
                fp["chromium_canvas_noise"],
                fp["chromium_audio_noise"],
                fp["webrtc_policy"],
                fp["geolocation"],
                str(udd),
                ts,
                ts,
            ),
        )
        conn.execute(
            "INSERT OR REPLACE INTO profile_modules(profile_id, module) VALUES (?, 'scraper')",
            (pid,),
        )

    # Set policy to 'allow' (允许完全使用) if not explicitly configured yet
    pol_row = conn.execute("SELECT value FROM settings WHERE key='scrape_window_policies'").fetchone()
    try:
        policies = json.loads(pol_row["value"]) if pol_row else {}
    except Exception:
        policies = {}
    if not isinstance(policies, dict):
        policies = {}
    if pid not in policies:
        policies[pid] = "allow"
        conn.execute(
            "INSERT OR REPLACE INTO settings(key, value) VALUES ('scrape_window_policies', ?)",
            (json.dumps(policies, ensure_ascii=False),),
        )
    win_row = conn.execute("SELECT value FROM settings WHERE key='agent_scrape_window'").fetchone()
    cur_win = ""
    if win_row:
        try:
            cur_win = str(json.loads(win_row["value"]) or "").strip()
        except Exception:
            cur_win = ""
    if not cur_win:
        conn.execute(
            "INSERT OR REPLACE INTO settings(key, value) VALUES ('agent_scrape_window', ?)",
            (json.dumps(DEFAULT_COLLECT_WINDOW_NAME, ensure_ascii=False),),
        )
    conn.execute(
        "INSERT OR REPLACE INTO settings(key, value) VALUES ('default_collect_window_v2', ?)",
        (json.dumps(True),),
    )
    return pid


def ensure_default_email_window(conn: sqlite3.Connection, *, force: bool = False) -> str | None:
    """Seed one clean, credential-free Gmail window ('Gmail · 接码邮箱窗') once so users discover bound email OTP."""
    if not force and (
        os.getenv("MOLTSKIN_DISABLE_STARTER_GROUPS") == "1"
        or "PYTEST_CURRENT_TEST" in os.environ
    ):
        return None
    seeded = conn.execute("SELECT value FROM settings WHERE key='default_email_window_v1'").fetchone()
    if seeded and not force:
        return None

    existing_email_id: str | None = None
    for r in conn.execute("SELECT id, name, social_platform, startup_urls FROM profiles").fetchall():
        plats = {x.strip().lower() for x in str(r["social_platform"] or "").split(",") if x.strip()}
        urls = str(r["startup_urls"] or "").lower()
        if (
            str(r["name"] or "").strip() == DEFAULT_EMAIL_WINDOW_NAME
            or bool(plats & _EMAIL_PLATFORM_KEYS)
            or any(dom in urls for dom in ("mail.google.com", "outlook.live.com", "outlook.office.com", "mail.proton.me", "mail.yahoo.com"))
        ):
            existing_email_id = str(r["id"])
            break

    if existing_email_id is not None:
        pid = existing_email_id
    else:
        pid = "pf_default_gmail"
        if conn.execute("SELECT 1 FROM profiles WHERE id=?", (pid,)).fetchone():
            pid = f"pf_{os.urandom(6).hex()}"
        udd = config.PROFILES_DIR / pid
        udd.mkdir(mode=0o700, parents=True, exist_ok=True)
        ts = now()
        next_ord = int(conn.execute("SELECT COALESCE(MAX(sort_order), 0) + 1 FROM profiles").fetchone()[0])
        # Use Zero-Noise Pure Native fingerprint preset ("ai_web") so Google Account login stays friction-free
        from .. import chromium_presets

        used_hw = chromium_presets.load_existing_hardware_signatures(conn)
        fp = _build_starter_fingerprint_bundle(
            "ai_web",
            ver_hint=_starter_chromium_version_hint(),
            exclude_signatures=used_hw,
            conn=conn,
        )
        conn.execute(
            """
            INSERT INTO profiles (
              id, name, group_id, proxy_id, tags, remark, os, engine,
              startup_page, startup_urls, social_platform,
              account_username, account_password, totp_secret,
              chromium_platform, chromium_user_agent, chromium_webgl,
              chromium_screen, browser_window_size, browser_language, browser_timezone, locale_auto,
              local_fonts, chromium_hardware_concurrency, chromium_device_memory,
              chromium_canvas_noise, chromium_audio_noise, webrtc_policy, geolocation,
              sort_order, user_data_dir, status, created_at, updated_at
            ) VALUES (
              ?, ?, NULL, NULL, ?, ?, 'native', 'chromium',
              'custom', ?, 'gmail',
              '', '', '',
              ?, ?, ?,
              ?, ?, ?, ?, 1,
              ?, ?, ?,
              ?, ?, ?, ?,
              ?, ?, 'ready', ?, ?
            )
            """,
            (
                pid,
                DEFAULT_EMAIL_WINDOW_NAME,
                json.dumps(["接码邮箱", "自动验证码"], ensure_ascii=False),
                "默认接码邮箱窗口（未填账号密码），登录您自己的 Gmail 后可被其他窗口绑定并自动读取邮件验证码",
                json.dumps(["https://mail.google.com/"], ensure_ascii=False),
                fp["chromium_platform"],
                fp["chromium_user_agent"],
                fp["chromium_webgl"],
                fp["chromium_screen"],
                fp["browser_window_size"],
                fp["browser_language"],
                fp["browser_timezone"],
                fp["local_fonts"],
                fp["chromium_hardware_concurrency"],
                fp["chromium_device_memory"],
                fp["chromium_canvas_noise"],
                fp["chromium_audio_noise"],
                fp["webrtc_policy"],
                fp["geolocation"],
                next_ord,
                str(udd),
                ts,
                ts,
            ),
        )
        conn.execute(
            "INSERT OR REPLACE INTO profile_modules(profile_id, module) VALUES (?, 'social')",
            (pid,),
        )

    conn.execute(
        "INSERT OR REPLACE INTO settings(key, value) VALUES ('default_email_window_v1', ?)",
        (json.dumps(True),),
    )
    return pid


def ensure_default_module_presets(conn: sqlite3.Connection, *, force: bool = False) -> int:
    """One-time seed of ready-to-use window templates per module (social / ai_web / ecommerce).

    Skips any platform already present in the user's DB for that module so existing windows are
    never duplicated, and records a one-time flag so user deletions are respected.
    """
    if not force and (
        os.getenv("MOLTSKIN_DISABLE_STARTER_GROUPS") == "1"
        or "PYTEST_CURRENT_TEST" in os.environ
    ):
        return 0
    seeded = conn.execute("SELECT value FROM settings WHERE key='default_module_presets_v1'").fetchone()
    if seeded and not force:
        return 0

    existing_names = {
        str(r["name"]).strip()
        for r in conn.execute("SELECT name FROM profiles").fetchall()
    }
    existing_by_mod: dict[str, set[str]] = {m: set() for m in PROFILE_MODULES}
    for r in conn.execute(
        "SELECT p.social_platform, COALESCE(pm.module, '') AS mod "
        "FROM profiles p LEFT JOIN profile_modules pm ON pm.profile_id = p.id"
    ).fetchall():
        plats = {x.strip().lower() for x in str(r["social_platform"] or "").split(",") if x.strip()}
        for m in parse_profile_modules(r["mod"]):
            existing_by_mod[m].update(plats)

    max_ord = int(conn.execute("SELECT COALESCE(MAX(sort_order), 0) FROM profiles").fetchone()[0])
    ts = now()
    inserted = 0
    ver_hint = _starter_chromium_version_hint()

    plan: list[tuple[str, tuple[dict[str, Any], ...]]] = [
        ("social", DEFAULT_STARTER_SOCIAL_PROFILES),
        ("ai_web", DEFAULT_STARTER_AI_PROFILES),
        ("ecommerce", DEFAULT_STARTER_ECOMMERCE_PROFILES),
    ]
    from .. import chromium_presets

    used_hw = chromium_presets.load_existing_hardware_signatures(conn)
    for mod_key, items in plan:
        for item in items:
            plat = str(item["social_platform"]).strip().lower()
            name = str(item["name"]).strip()
            if name in existing_names or plat in existing_by_mod[mod_key]:
                continue
            pid = str(item["id"])
            if conn.execute("SELECT 1 FROM profiles WHERE id=?", (pid,)).fetchone():
                pid = f"pf_{os.urandom(6).hex()}"
            udd = config.PROFILES_DIR / pid
            udd.mkdir(mode=0o700, parents=True, exist_ok=True)
            max_ord += 1
            fp = _build_starter_fingerprint_bundle(
                mod_key,
                ver_hint=ver_hint,
                platform_key=plat,
                exclude_signatures=used_hw,
                conn=conn,
            )
            conn.execute(
                """
                INSERT INTO profiles (
                  id, name, group_id, proxy_id, tags, remark, os, engine,
                  startup_page, startup_urls, social_platform,
                  chromium_platform, chromium_user_agent, chromium_webgl,
                  chromium_screen, browser_window_size, browser_language, browser_timezone, locale_auto,
                  local_fonts, chromium_hardware_concurrency, chromium_device_memory,
                  chromium_canvas_noise, chromium_audio_noise, webrtc_policy, geolocation,
                  store_guard_enabled, sort_order,
                  user_data_dir, status, created_at, updated_at
                ) VALUES (?, ?, NULL, NULL, ?, ?, 'native', 'chromium', 'custom', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)
                """,
                (
                    pid,
                    name,
                    json.dumps(item.get("tags") or [], ensure_ascii=False),
                    item.get("remark") or "",
                    json.dumps([item["startup_url"]], ensure_ascii=False),
                    plat,
                    fp["chromium_platform"],
                    fp["chromium_user_agent"],
                    fp["chromium_webgl"],
                    fp["chromium_screen"],
                    fp["browser_window_size"],
                    fp["browser_language"],
                    fp["browser_timezone"],
                    fp["local_fonts"],
                    fp["chromium_hardware_concurrency"],
                    fp["chromium_device_memory"],
                    fp["chromium_canvas_noise"],
                    fp["chromium_audio_noise"],
                    fp["webrtc_policy"],
                    fp["geolocation"],
                    1 if mod_key == "ecommerce" else 0,
                    max_ord,
                    str(udd),
                    ts,
                    ts,
                ),
            )
            conn.execute(
                "INSERT OR REPLACE INTO profile_modules(profile_id, module) VALUES (?, ?)",
                (pid, mod_key),
            )
            existing_names.add(name)
            existing_by_mod[mod_key].add(plat)
            inserted += 1

    conn.execute(
        "INSERT OR REPLACE INTO settings(key, value) VALUES ('default_module_presets_v1', ?)",
        (json.dumps(True),),
    )
    return inserted


def ensure_default_groups(conn: sqlite3.Connection, *, force: bool = False) -> int:
    """Idempotently seed starter business groups once (skipped in unit tests unless force=True)."""
    if not force and (
        os.getenv("MOLTSKIN_DISABLE_STARTER_GROUPS") == "1"
        or "PYTEST_CURRENT_TEST" in os.environ
    ):
        return 0
    seeded = conn.execute("SELECT value FROM settings WHERE key='starter_groups_v1'").fetchone()
    if seeded and not force:
        return 0
    existing_names = {
        str(r["name"]).strip()
        for r in conn.execute("SELECT name FROM groups").fetchall()
    }
    ts = now()
    inserted = 0
    for gid, gname, sort_order in DEFAULT_STARTER_GROUPS:
        if gname in existing_names:
            continue
        conn.execute(
            "INSERT OR IGNORE INTO groups(id, name, parent_id, sort_order, created_at, updated_at) "
            "VALUES (?, ?, NULL, ?, ?, ?)",
            (gid, gname, sort_order, ts, ts),
        )
        inserted += 1
    conn.execute(
        "INSERT OR REPLACE INTO settings(key, value) VALUES ('starter_groups_v1', ?)",
        (json.dumps(True),),
    )
    return inserted


def ensure_default_social_profiles(conn: sqlite3.Connection, *, force: bool = False) -> int:
    """Seed one pre-named, pre-grouped browser window per social platform on fresh install."""
    if not force and (
        os.getenv("MOLTSKIN_DISABLE_STARTER_GROUPS") == "1"
        or "PYTEST_CURRENT_TEST" in os.environ
    ):
        return 0
    seeded = conn.execute("SELECT value FROM settings WHERE key='starter_social_profiles_v1'").fetchone()
    if seeded and not force:
        return 0
    if not force:
        prof_cnt = conn.execute(
            "SELECT COUNT(*) FROM profiles WHERE id != 'pf_default_personal'"
        ).fetchone()[0]
        trash_cnt = conn.execute("SELECT COUNT(*) FROM trashed_profiles").fetchone()[0]
        if prof_cnt > 0 or trash_cnt > 0:
            conn.execute(
                "INSERT OR REPLACE INTO settings(key, value) VALUES ('starter_social_profiles_v1', ?)",
                (json.dumps(True),),
            )
            return 0

    ts = now()
    # Ensure required starter social groups exist and resolve group IDs by name/id
    group_by_name = {
        str(r["name"]).strip(): str(r["id"])
        for r in conn.execute("SELECT id, name FROM groups").fetchall()
    }
    for gid, gname, sort_order in DEFAULT_STARTER_GROUPS:
        if gname not in group_by_name:
            conn.execute(
                "INSERT OR IGNORE INTO groups(id, name, parent_id, sort_order, created_at, updated_at) "
                "VALUES (?, ?, NULL, ?, ?, ?)",
                (gid, gname, sort_order, ts, ts),
            )
            row = conn.execute("SELECT id FROM groups WHERE name=?", (gname,)).fetchone()
            if row:
                group_by_name[gname] = str(row["id"])

    existing_platforms = {
        str(r["social_platform"]).split(",")[0].strip().lower()
        for r in conn.execute("SELECT social_platform FROM profiles WHERE social_platform != ''").fetchall()
    }
    existing_names = {
        str(r["name"]).strip()
        for r in conn.execute("SELECT name FROM profiles").fetchall()
    }

    from .. import chromium_presets

    inserted = 0
    ver_hint = _starter_chromium_version_hint()
    used_hw = chromium_presets.load_existing_hardware_signatures(conn)
    for item in DEFAULT_STARTER_SOCIAL_PROFILES:
        plat = item["social_platform"]
        if plat in existing_platforms or item["name"] in existing_names:
            continue
        pid = item["id"]
        if conn.execute("SELECT 1 FROM profiles WHERE id=?", (pid,)).fetchone():
            pid = f"pf_{os.urandom(6).hex()}"
        gid = group_by_name.get(item["group_name"])
        udd = config.PROFILES_DIR / pid
        udd.mkdir(mode=0o700, parents=True, exist_ok=True)
        fp = _build_starter_fingerprint_bundle("social", ver_hint=ver_hint, exclude_signatures=used_hw, conn=conn)
        conn.execute(
            """
            INSERT INTO profiles (
              id, name, group_id, proxy_id, tags, remark, os, engine,
              startup_page, startup_urls, social_platform,
              chromium_platform, chromium_user_agent, chromium_webgl,
              chromium_screen, browser_window_size, browser_language, browser_timezone, locale_auto,
              local_fonts, chromium_hardware_concurrency, chromium_device_memory,
              chromium_canvas_noise, chromium_audio_noise, webrtc_policy, geolocation,
              user_data_dir, status, created_at, updated_at
            ) VALUES (?, ?, ?, NULL, ?, ?, 'native', 'chromium', 'custom', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)
            """,
            (
                pid,
                item["name"],
                gid,
                json.dumps(item["tags"], ensure_ascii=False),
                item["remark"],
                json.dumps([item["startup_url"]], ensure_ascii=False),
                plat,
                fp["chromium_platform"],
                fp["chromium_user_agent"],
                fp["chromium_webgl"],
                fp["chromium_screen"],
                fp["browser_window_size"],
                fp["browser_language"],
                fp["browser_timezone"],
                fp["local_fonts"],
                fp["chromium_hardware_concurrency"],
                fp["chromium_device_memory"],
                fp["chromium_canvas_noise"],
                fp["chromium_audio_noise"],
                fp["webrtc_policy"],
                fp["geolocation"],
                str(udd),
                ts,
                ts,
            ),
        )
        inserted += 1

    conn.execute(
        "INSERT OR REPLACE INTO settings(key, value) VALUES ('starter_social_profiles_v1', ?)",
        (json.dumps(True),),
    )
    return inserted


def backfill_starter_profile_fingerprints(conn: sqlite3.Connection, *, force: bool = False) -> int:
    """One-time upgrade for pre-existing blank starter profiles (`pf_starter_*`, `pf_default_scraper`).

    Only touches starter windows whose hardware fingerprint fields are still completely empty,
    preserving any bound proxy's language/timezone and never altering user-customized profiles.
    """
    if not force and (
        os.getenv("MOLTSKIN_DISABLE_STARTER_GROUPS") == "1"
        or "PYTEST_CURRENT_TEST" in os.environ
    ):
        return 0
    done = conn.execute("SELECT value FROM settings WHERE key='starter_fingerprints_backfill_v1'").fetchone()
    if done and not force:
        return 0

    rows = conn.execute(
        """
        SELECT p.id, p.proxy_id, p.social_platform, p.browser_language, p.browser_timezone,
               COALESCE(pm.module, '') AS mod
        FROM profiles p
        LEFT JOIN profile_modules pm ON pm.profile_id = p.id
        WHERE (p.id LIKE 'pf_starter_%' OR p.id = 'pf_default_scraper')
          AND p.engine = 'chromium'
          AND COALESCE(p.chromium_platform, '') = ''
          AND COALESCE(p.chromium_webgl, '') = ''
          AND COALESCE(p.chromium_screen, '') = ''
        """
    ).fetchall()

    updated = 0
    if rows:
        from .. import chromium_presets

        ver_hint = _starter_chromium_version_hint()
        ts = now()
        used_hw = chromium_presets.load_existing_hardware_signatures(conn)
        for r in rows:
            mods = parse_profile_modules(r["mod"])
            mod_key = "ai_web" if ("ai_web" in mods or str(r["id"]).startswith("pf_starter_ai_")) else (
                "ecommerce" if "ecommerce" in mods else ("scraper" if "scraper" in mods else "social")
            )
            plat_hint = str(r["social_platform"] or "").split(",")[0].strip().lower()
            fp = _build_starter_fingerprint_bundle(
                mod_key,
                ver_hint=ver_hint,
                platform_key=plat_hint,
                exclude_signatures=used_hw,
                conn=conn,
            )
            lang = r["browser_language"] if (r["proxy_id"] and r["browser_language"]) else fp["browser_language"]
            tz = r["browser_timezone"] if (r["proxy_id"] and r["browser_timezone"]) else fp["browser_timezone"]
            conn.execute(
                """
                UPDATE profiles
                   SET chromium_platform = ?,
                       chromium_user_agent = ?,
                       chromium_webgl = ?,
                       chromium_screen = ?,
                       browser_window_size = ?,
                       browser_language = ?,
                       browser_timezone = ?,
                       chromium_hardware_concurrency = ?,
                       chromium_device_memory = ?,
                       chromium_canvas_noise = ?,
                       chromium_audio_noise = ?,
                       webrtc_policy = CASE WHEN webrtc_policy = 'standard' THEN 'proxy' ELSE webrtc_policy END,
                       geolocation = CASE WHEN geolocation = 'standard' THEN 'auto' ELSE geolocation END,
                       updated_at = ?
                 WHERE id = ?
                """,
                (
                    fp["chromium_platform"],
                    fp["chromium_user_agent"],
                    fp["chromium_webgl"],
                    fp["chromium_screen"],
                    fp["browser_window_size"],
                    lang,
                    tz,
                    fp["chromium_hardware_concurrency"],
                    fp["chromium_device_memory"],
                    fp["chromium_canvas_noise"],
                    fp["chromium_audio_noise"],
                    ts,
                    r["id"],
                ),
            )
            updated += 1

    conn.execute(
        "INSERT OR REPLACE INTO settings(key, value) VALUES ('starter_fingerprints_backfill_v1', ?)",
        (json.dumps(True),),
    )
    return updated

