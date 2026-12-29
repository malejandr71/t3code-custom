"""Schema constants, field specs, header aliases, and row limits for table import/export."""

from __future__ import annotations

import os
import re
import sys
from typing import Any

from .. import db


def _ti_attr(name: str, fallback: Any) -> Any:
    """Resolve an attribute via the ``table_import`` package facade so monkeypatches apply."""
    mod = sys.modules.get("moltskin.services.core.table_import")
    return getattr(mod, name, fallback) if mod is not None else fallback


MAX_FILE_BYTES = 20 * 1024 * 1024  # 20 MiB (supports bulk multi-profile exports with large Cookie JSON)
MAX_CSV_FIELD_BYTES = 4 * 1024 * 1024  # 4 MiB per CSV cell (exceeds Python default 128 KiB limit)
MAX_XLSX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024  # 50 MiB zip-bomb guard
MAX_XLSX_ENTRIES = 200
MAX_ROWS = 2000
_MIN_CONFIGURABLE_ROWS = 100
_MAX_CONFIGURABLE_ROWS = 10000
MAX_COLS = 64


def max_import_rows() -> int:
    """Return effective single-batch table import row limit (default 2000, configurable via env or settings)."""
    raw = os.getenv("MOLTSKIN_TABLE_IMPORT_MAX_ROWS", "").strip()
    if not raw:
        try:
            setting_val = db.get_setting("table_import_max_rows", None)
            if setting_val is not None:
                raw = str(setting_val).strip()
        except Exception:  # noqa: BLE001
            raw = ""
    if raw:
        try:
            val = int(raw)
            return max(_MIN_CONFIGURABLE_ROWS, min(_MAX_CONFIGURABLE_ROWS, val))
        except ValueError:
            pass
    return MAX_ROWS

_XML_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")
_CELL_REF_RE = re.compile(r"^([A-Za-z]+)(\d+)$")
_CTRL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]")
_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")
_PLAIN_NUM_RE = re.compile(r"^[+-]?\d+(?:\.\d+)?$")
_IP_PORT_LIKE_RE = re.compile(
    r"^(?:(?:https?|socks5h?)://|\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}|[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}:\d{1,5})",
    re.I,
)
_EMAIL_LIKE_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_URL_LIKE_RE = re.compile(r"^https?://", re.I)

# Canonical import fields shown in the UI column mapper
FIELD_SPECS: tuple[dict[str, Any], ...] = (
    {"key": "name", "label": "窗口名称", "group": "basic", "secret": False},
    {"key": "external_id", "label": "外部编号 / 幂等键 (id / user_id / acc_id)", "group": "basic", "secret": False},
    {"key": "social_platform", "label": "平台", "group": "basic", "secret": False},
    {"key": "account_username", "label": "账号 / 邮箱", "group": "account", "secret": False},
    {"key": "account_password", "label": "账号密码", "group": "account", "secret": True},
    {"key": "totp_secret", "label": "2FA / TOTP 密钥", "group": "account", "secret": True},
    {"key": "sms_phone", "label": "绑定手机号", "group": "account", "secret": False},
    {"key": "email_otp_address", "label": "接码邮箱地址", "group": "email", "secret": False},
    {"key": "email_password", "label": "接码邮箱密码", "group": "email", "secret": True},
    {"key": "email_oauth_refresh_token", "label": "邮箱 OAuth2 令牌", "group": "email", "secret": True},
    {"key": "email_oauth_client_id", "label": "邮箱 OAuth2 Client ID", "group": "email", "secret": False},
    {"key": "email_recovery_address", "label": "备用 / 辅助邮箱", "group": "email", "secret": False},
    {"key": "proxy", "label": "代理 IP（整串）", "group": "proxy", "secret": True},
    {"key": "proxy_protocol", "label": "代理协议", "group": "proxy", "secret": False},
    {"key": "proxy_host", "label": "代理主机", "group": "proxy", "secret": False},
    {"key": "proxy_port", "label": "代理端口", "group": "proxy", "secret": False},
    {"key": "proxy_username", "label": "代理账号", "group": "proxy", "secret": False},
    {"key": "proxy_password", "label": "代理密码", "group": "proxy", "secret": True},
    {"key": "proxy_ref_id", "label": "原平台代理编号 (proxyid)", "group": "proxy", "secret": False},
    {"key": "group_name", "label": "所属分组", "group": "basic", "secret": False},
    {"key": "modules", "label": "所属模块", "group": "basic", "secret": False},
    {"key": "startup_urls", "label": "起始页网址", "group": "basic", "secret": False},
    {"key": "tags", "label": "标签", "group": "basic", "secret": False},
    {"key": "remark", "label": "备注", "group": "basic", "secret": False},
    {"key": "cookies", "label": "Cookie", "group": "account", "secret": True},
    {"key": "os_family", "label": "操作系统（指纹）", "group": "basic", "secret": False},
    {"key": "resolution", "label": "屏幕分辨率", "group": "basic", "secret": False},
    {"key": "user_agent", "label": "自定义 User-Agent", "group": "basic", "secret": False},
)

FIELD_KEYS = frozenset(spec["key"] for spec in FIELD_SPECS)

_HEADER_ALIASES: dict[str, tuple[str, ...]] = {
    "name": (
        "窗口名称", "窗口名", "窗口编号", "环境名称", "环境名", "环境编号", "浏览器名称", "浏览器名",
        "名称", "店铺名称", "店铺名",
        "name", "profile", "profilename", "window", "windowname", "accountname", "title",
        "envname", "browsername", "accname", "shopname",
    ),
    "external_id": (
        "id", "user_id", "userid", "external_id", "externalid", "env_id", "envid",
        "browser_id", "browserid", "acc_id", "accid", "serial_number", "serialnumber", "serial",
        "外部id", "外部编号", "原平台id", "原平台编号", "环境id", "账号id", "序列号",
    ),
    "social_platform": (
        "平台", "账号平台", "打开平台", "社媒平台", "所属平台", "站点", "渠道",
        "platform", "platformname", "accountplatform", "socialplatform", "site", "channel",
    ),
    "account_username": (
        "账号", "账户", "账号邮箱", "账号/邮箱", "平台账号", "用户名", "邮箱", "登录账号", "登录名", "登录用户名",
        "account", "username", "user", "email", "mail", "login", "accountusername",
        "platformusername", "accountuser", "accusername",
    ),
    "account_password": (
        "密码", "账号密码", "登录密码", "账户密码", "平台密码",
        "password", "pass", "pwd", "accountpassword", "platformpassword",
    ),
    "totp_secret": (
        "2fa", "totp", "2fa密钥", "2fa/totp", "2fa/totp密钥", "totp密钥", "二步验证", "二步验证密钥",
        "谷歌验证", "谷歌验证码", "谷歌验证密钥", "动态码密钥", "验证码密钥", "密钥",
        "secret", "otp", "totpsecret", "fasecretkey", "fakey", "twofa", "2fasecret", "googleauth",
    ),
    "sms_phone": (
        "手机号", "绑定手机号", "电话", "手机", "sms", "phone", "smsphone", "mobile",
    ),
    "email_otp_address": (
        "接码邮箱", "接码邮箱地址", "绑定邮箱", "验证邮箱", "oauth邮箱", "outlook邮箱", "hotmail邮箱",
        "otpemail", "emailotp", "bindemail", "oauthemail", "mailaddress", "verifyemail",
    ),
    "email_password": (
        "邮箱密码", "接码邮箱密码", "邮件密码",
        "emailpassword", "mailpassword", "emailpass", "mailpass", "emailpwd", "mailpwd",
    ),
    "email_oauth_refresh_token": (
        "邮箱令牌", "邮箱token", "oauth2令牌", "oauth令牌", "刷新令牌",
        "refreshtoken", "oauthtoken", "oauthrefreshtoken", "emailtoken", "emailrefreshtoken",
        "mailtoken", "msatoken",
    ),
    "email_oauth_client_id": (
        "客户端id", "应用id", "邮箱clientid", "oauthclientid",
        "clientid", "emailclientid", "mailclientid", "appid",
    ),
    "email_recovery_address": (
        "备用邮箱", "辅助邮箱", "找回邮箱", "安全邮箱", "恢复邮箱",
        "recoveryemail", "backupemail", "secondaryemail", "altemail", "recoverymail", "backupmail",
    ),
    "proxy": (
        "代理", "代理ip", "代理地址", "代理信息", "代理串", "代理ip整串", "代理配置", "代理ip端口", "ip", "代理服务器",
        "proxy", "proxyurl", "proxystring", "proxyinfo", "proxyconfig", "proxyaddress",
    ),
    "proxy_protocol": (
        "代理协议", "代理类型", "代理方式", "代理软件", "协议类型", "协议",
        "protocol", "proxyprotocol", "proxytype", "proxysoft",
    ),
    "proxy_host": (
        "代理主机", "主机", "代理ip地址", "代理ip域名", "代理服务器地址", "ip地址", "服务器",
        "proxyhost", "host", "server", "iphost", "proxyip", "ipaddress",
    ),
    "proxy_port": (
        "代理端口", "端口", "proxyport", "port",
    ),
    "proxy_username": (
        "代理账号", "代理用户名", "代理账户", "proxyuser", "proxyusername", "proxyaccount",
    ),
    "proxy_password": (
        "代理密码", "proxypass", "proxypassword",
    ),
    "proxy_ref_id": (
        "proxyid", "proxy_id", "savedproxyid", "代理id", "代理编号", "原代理id", "原代理编号",
    ),
    "group_name": (
        "分组", "所属分组", "分组名称", "分组名", "窗口分组", "环境分组", "组名", "团队分组", "文件夹",
        "group", "groupname", "folder",
    ),
    "modules": (
        "所属模块", "模块", "业务模块", "工作台", "module", "modules", "workspace",
    ),
    "startup_urls": (
        "起始页", "起始页网址", "启动页", "启动网址", "打开网址", "指定网址", "指定打开网址",
        "工作台网址", "平台网址", "网址", "目标网址", "url", "urls", "tab", "tabs", "opentabs",
        "taburl", "taburls", "startupurl", "startupurls", "website", "openurl", "openurls",
        "workbenchurl", "domainname", "extopenurls", "extraurl", "platformurl",
    ),
    "tags": (
        "标签", "tag", "tags", "label", "labels",
    ),
    "remark": (
        "备注", "备注信息", "窗口备注", "环境备注", "说明", "描述",
        "remark", "remarks", "profileremark", "note", "notes", "memo", "comment",
    ),
    "cookies": (
        "cookie", "cookies", "cookie信息", "cookie数据", "cookie内容",
        "cookiejson", "cookiestr", "cookiebase64",
    ),
    "os_family": (
        "操作系统", "系统", "系统类型", "内核系统", "平台系统",
        "os", "ostype", "osfamily", "system", "operatingsystem",
    ),
    "resolution": (
        "屏幕分辨率", "分辨率", "resolution", "screenresolution",
    ),
    "user_agent": (
        "useragent", "ua", "浏览器ua", "自定义ua", "chromiumuseragent",
    ),
}

_MODULE_ALIASES: dict[str, str] = {
    "social": "social",
    "社媒": "social",
    "社媒运营": "social",
    "社交媒体": "social",
    "ai": "ai_web",
    "ai_web": "ai_web",
    "aiweb": "ai_web",
    "ai网页": "ai_web",
    "ai 网页": "ai_web",
    "ecommerce": "ecommerce",
    "ecom": "ecommerce",
    "电商": "ecommerce",
    "跨境电商": "ecommerce",
    "跨境": "ecommerce",
    "scraper": "scraper",
    "采集": "scraper",
    "数据采集": "scraper",
    "sales": "sales",
    "销售": "sales",
    "询盘": "sales",
    "获客": "sales",
    "销售与询盘": "sales",
    "销售与获客": "sales",
    "客户开发": "sales",
}

_MODULE_LABELS_ZH: dict[str, str] = {
    "social": "社媒运营",
    "ai_web": "AI 网页",
    "ecommerce": "跨境电商",
    "scraper": "数据采集",
    "sales": "销售与获客",
}


class TableImportError(ValueError):
    """Raised when an uploaded spreadsheet or CSV cannot be parsed safely."""

