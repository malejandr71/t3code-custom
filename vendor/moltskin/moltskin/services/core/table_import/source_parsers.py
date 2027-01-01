"""Source auto-detection, JSON/XLSX/CSV input parsing, and column-mapping heuristics."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .. import email_oauth
from .schema import (
    FIELD_KEYS,
    FIELD_SPECS,
    MAX_COLS,
    MAX_FILE_BYTES,
    TableImportError,
    _EMAIL_LIKE_RE,
    _HEADER_ALIASES,
    _IP_PORT_LIKE_RE,
    _URL_LIKE_RE,
    _ti_attr,
    max_import_rows,
)
from .spreadsheet_io import (
    _clean_numeric_str,
    _normalize_header_token,
    decode_text_bytes,
    looks_like_adspower_kv_text,
    parse_adspower_kv_text,
    parse_delimited_text,
    read_xlsx_bytes,
)


_DIRECT_PROXY_TOKENS = frozenset({
    "direct", "none", "null", "noproxy", "no_proxy", "no-proxy",
    "local", "无", "直连", "不使用代理", "本地直连", "-",
})

_VENDOR_PROXY_SOFT_TOKENS = frozenset({
    "other", "custom", "luminati", "brightdata", "oxylabs", "922s5",
    "ipidea", "ipfoxy", "rola", "kookeey", "smartproxy", "decodo", "ssh",
})

_SOURCE_LABELS: dict[str, str] = {
    "bitbrowser": "比特浏览器 (BitBrowser)",
    "adspower": "AdsPower",
    "moltskin": "Moltskin 导出",
    "account_oauth_bundle": "账号串（含 OAuth2 邮箱）",
    "generic": "通用表格",
}


def _flatten_json_profile_record(rec: dict[str, Any]) -> tuple[dict[str, str], str]:
    """Flatten a BitBrowser / AdsPower / Moltskin JSON profile dict into flat string columns."""
    flat: dict[str, str] = {}
    hint = ""

    def _put(key: str, val: Any, *, overwrite: bool = False) -> None:
        if val is None:
            return
        if not overwrite and key in flat and flat[key]:
            return
        if isinstance(val, bool):
            return
        if isinstance(val, (int, float)):
            text = _clean_numeric_str(str(val))
        elif isinstance(val, str):
            text = val.strip()
        elif isinstance(val, list):
            if not val:
                return
            if all(isinstance(x, dict) for x in val):
                text = json.dumps(val, ensure_ascii=False)
            else:
                text = ", ".join(str(x).strip() for x in val if x is not None and str(x).strip())
        elif isinstance(val, dict):
            return
        else:
            text = str(val).strip()
        if text:
            flat[key] = text

    # Detect platform signatures inside raw JSON dict
    keys_lower = {str(k).lower() for k in rec.keys()}
    if "browserfingerprint" in keys_lower or "fasecretkey" in keys_lower or "proxymethod" in keys_lower:
        hint = "bitbrowser"
    elif "user_proxy_config" in keys_lower or "fingerprint_config" in keys_lower or "fakey" in keys_lower:
        hint = "adspower"
    elif "chromium_user_agent" in keys_lower or "startup_urls" in keys_lower:
        hint = "moltskin"

    # Extract nested sub-objects first so explicit top-level values still take precedence if set
    bfp = rec.get("browserFingerPrint") or rec.get("browserFingerprint")
    if isinstance(bfp, dict):
        hint = hint or "bitbrowser"
        _put("os", bfp.get("ostype") or bfp.get("os"))
        _put("userAgent", bfp.get("userAgent"))
        if isinstance(bfp.get("openTabs"), list):
            _put("open_urls", bfp.get("openTabs"))

    upc = rec.get("user_proxy_config")
    if isinstance(upc, dict):
        hint = hint or "adspower"
        p_type = upc.get("proxy_type") or upc.get("proxy_soft")
        _put("proxy_protocol", p_type)
        _put("proxy_host", upc.get("proxy_host"))
        _put("proxy_port", upc.get("proxy_port"))
        _put("proxy_username", upc.get("proxy_user"))
        _put("proxy_password", upc.get("proxy_password"))
        _put("proxyid", upc.get("proxy_id") or upc.get("proxyid"))

    fpc = rec.get("fingerprint_config")
    if isinstance(fpc, dict):
        hint = hint or "adspower"
        _put("userAgent", fpc.get("ua") or fpc.get("user_agent"))
        _put("os", fpc.get("os"))

    nested_proxy = rec.get("proxy")
    if isinstance(nested_proxy, dict):
        _put("proxy_protocol", nested_proxy.get("protocol") or nested_proxy.get("proxy_type"))
        _put("proxy_host", nested_proxy.get("host") or nested_proxy.get("proxy_host"))
        _put("proxy_port", nested_proxy.get("port") or nested_proxy.get("proxy_port"))
        _put("proxy_username", nested_proxy.get("username") or nested_proxy.get("proxy_user"))
        _put("proxy_password", nested_proxy.get("password") or nested_proxy.get("proxy_password"))

    # Copy scalar/list top-level fields
    skip_nested_keys = {"browserfingerprint", "user_proxy_config", "fingerprint_config"}
    for raw_k, raw_v in rec.items():
        k = str(raw_k).strip()
        kl = k.lower()
        if not k or kl in skip_nested_keys:
            continue
        if kl == "proxy" and isinstance(raw_v, dict):
            continue
        if kl in ("cookie", "cookies"):
            if isinstance(raw_v, (list, dict)):
                _put("cookies", json.dumps(raw_v, ensure_ascii=False), overwrite=True)
            else:
                _put("cookies", raw_v, overwrite=True)
            continue
        if kl in ("extraurl", "open_urls", "openurls", "startup_urls", "startupurls", "url", "domain_name"):
            if isinstance(raw_v, list):
                _put("open_urls", raw_v, overwrite=True)
            elif raw_v:
                prev = flat.get("open_urls", "")
                val_s = str(raw_v).strip()
                flat["open_urls"] = f"{prev}, {val_s}" if (prev and val_s not in prev) else val_s
            continue
        if kl == "proxytype" and raw_v:
            _put("proxy_protocol", raw_v, overwrite=True)
            continue
        if kl == "proxy_soft" and raw_v:
            _put("proxy_protocol", raw_v, overwrite=False)
            continue
        _put(k, raw_v, overwrite=True)

    # Preserve BitBrowser native profile ID as external_id for idempotent re-imports
    if hint == "bitbrowser" and rec.get("id") and not any(
        flat.get(k) for k in ("external_id", "acc_id", "user_id", "serial_number", "env_id", "browser_id")
    ):
        _put("external_id", rec.get("id"))

    return flat, hint


def parse_json_table(text: str) -> tuple[list[str], list[list[str]], str]:
    """Parse BitBrowser / AdsPower / Moltskin / generic JSON profile exports into (headers, rows, source_hint)."""
    try:
        payload = json.loads(text.lstrip("\ufeff"))
    except (ValueError, RecursionError) as exc:
        raise TableImportError(f"JSON 文件格式无效：{exc}") from exc

    source_hint = ""
    records: list[Any] | None = None
    if isinstance(payload, list):
        records = payload
    elif isinstance(payload, dict):
        if isinstance(payload.get("profiles"), list):
            records = payload["profiles"]
            source_hint = "moltskin"
        elif isinstance(payload.get("list"), list):
            records = payload["list"]
        elif isinstance(payload.get("data"), list):
            records = payload["data"]
        elif isinstance(payload.get("data"), dict):
            data_obj = payload["data"]
            if isinstance(data_obj.get("list"), list):
                records = data_obj["list"]
                if "success" in payload:
                    source_hint = "bitbrowser"
                elif "code" in payload:
                    source_hint = "adspower"
            elif isinstance(data_obj.get("profiles"), list):
                records = data_obj["profiles"]
                source_hint = "moltskin"
        elif any(k in payload for k in ("name", "proxyType", "user_proxy_config", "browserFingerPrint", "cookie")):
            records = [payload]

    if not isinstance(records, list):
        raise TableImportError("JSON 内容中未找到窗口列表（支持数组 [...]、BitBrowser/AdsPower 导出 JSON 或 Moltskin JSON）")

    dict_records = [r for r in records if isinstance(r, dict)]
    if not dict_records:
        raise TableImportError("JSON 窗口列表为空，没有可导入的记录")
    row_limit = _ti_attr("max_import_rows", max_import_rows)()
    if len(dict_records) > row_limit:
        raise TableImportError(f"单次最多导入 {row_limit} 行，当前 JSON 共 {len(dict_records)} 条，请分批导入")

    flat_rows: list[dict[str, str]] = []
    headers: list[str] = []
    seen_headers: set[str] = set()
    for rec in dict_records:
        flat, rec_hint = _flatten_json_profile_record(rec)
        if rec_hint and not source_hint:
            source_hint = rec_hint
        flat_rows.append(flat)
        for col in flat.keys():
            if col not in seen_headers and len(headers) < MAX_COLS:
                seen_headers.add(col)
                headers.append(col)

    if not headers:
        raise TableImportError("JSON 记录中未提取到可导入的字段")

    rows = [[flat.get(h, "") for h in headers] for flat in flat_rows]
    return headers, rows, source_hint


def detect_import_source(headers: list[str], source_hint: str = "") -> dict[str, str]:
    """Identify whether the imported table matches BitBrowser, AdsPower, Moltskin, or generic schema."""
    if source_hint == "adspower_txt":
        return {"id": "adspower", "label": "AdsPower 文本导出 (.txt)"}
    if source_hint in _SOURCE_LABELS:
        return {"id": source_hint, "label": _SOURCE_LABELS[source_hint]}
    norm_set = {_normalize_header_token(h) for h in headers if h}

    bit_markers = {
        "fasecretkey", "proxymethod", "proxyusername", "proxypassword",
        "browserfingerprint", "ostype", "workbenchurl", "extopenurls",
        "窗口编号", "代理方式", "备注信息",
    }
    ads_markers = {
        "proxysoft", "fakey", "domainname", "accid", "serialnumber",
        "userproxyconfig", "fingerprintconfig", "openurls",
        "proxyid", "tab", "resolution",
        "代理软件", "账号平台", "打开网址",
    }
    moltskin_markers = {"所属模块", "起始页网址", "chromiumuseragent", "2fatotp密钥"}

    bit_score = len(norm_set & bit_markers)
    ads_score = len(norm_set & ads_markers)
    ms_score = len(norm_set & moltskin_markers)

    # Extra combo signals for BitBrowser / AdsPower CSV/XLSX exports
    if "proxytype" in norm_set and ("host" in norm_set or "proxyhost" in norm_set):
        bit_score += 1
    if "proxytype" in norm_set and "proxyuser" in norm_set:
        ads_score += 1

    if bit_score >= 2 and bit_score >= ads_score:
        return {"id": "bitbrowser", "label": _SOURCE_LABELS["bitbrowser"]}
    if ads_score >= 2 and ads_score > bit_score:
        return {"id": "adspower", "label": _SOURCE_LABELS["adspower"]}
    if ms_score >= 2:
        return {"id": "moltskin", "label": _SOURCE_LABELS["moltskin"]}
    return {"id": "generic", "label": _SOURCE_LABELS["generic"]}


def _parse_input_table_with_source(
    *,
    filename: str = "",
    file_bytes: bytes | None = None,
    pasted_text: str = "",
) -> tuple[list[str], list[list[str]], bool, str]:
    """Return (headers, data_rows, had_header_row, source_hint)."""
    raw_rows: list[list[str]]
    source_hint = ""
    if file_bytes is not None and len(file_bytes) > 0:
        ext = Path(filename or "").suffix.lower()
        is_zip_magic = file_bytes[:4] == b"PK\x03\x04"
        if ext == ".xlsx" or is_zip_magic:
            raw_rows = read_xlsx_bytes(file_bytes)
        elif ext == ".xls":
            raise TableImportError("暂不支持旧版二进制 .xls，请在 Excel / WPS 中另存为 .xlsx 或 .csv 后上传")
        else:
            decoded = decode_text_bytes(file_bytes)
            stripped = decoded.lstrip("\ufeff").lstrip()
            if ext == ".json" or stripped.startswith(("[", "{")):
                headers, data_rows, source_hint = parse_json_table(decoded)
                return headers, data_rows, True, source_hint
            if looks_like_adspower_kv_text(decoded):
                headers, data_rows, source_hint = parse_adspower_kv_text(decoded)
                return headers, data_rows, True, source_hint
            raw_rows = parse_delimited_text(decoded)
    elif (pasted_text or "").strip():
        if len(pasted_text.encode("utf-8")) > MAX_FILE_BYTES:
            raise TableImportError(f"粘贴内容体积超过上限（最大 {MAX_FILE_BYTES // (1024 * 1024)} MB）")
        stripped = pasted_text.lstrip("\ufeff").lstrip()
        if stripped.startswith(("[", "{")):
            headers, data_rows, source_hint = parse_json_table(pasted_text)
            return headers, data_rows, True, source_hint
        if looks_like_adspower_kv_text(pasted_text):
            headers, data_rows, source_hint = parse_adspower_kv_text(pasted_text)
            return headers, data_rows, True, source_hint
        raw_rows = parse_delimited_text(pasted_text)
    else:
        raise TableImportError("请上传 .xlsx / .csv / .txt / .json 文件，或直接粘贴表格、JSON 或 AdsPower 导出文本")

    if not raw_rows:
        raise TableImportError("表格中没有可导入的数据行")

    max_cols = min(MAX_COLS, max(len(r) for r in raw_rows))
    padded = [r[:max_cols] + [""] * max(0, max_cols - len(r)) for r in raw_rows]

    first_row = padded[0]
    alias_lookup = _build_alias_lookup()
    header_hits = sum(1 for cell in first_row if _normalize_header_token(cell) in alias_lookup)
    looks_like_data = any(
        _EMAIL_LIKE_RE.match(cell)
        or _IP_PORT_LIKE_RE.match(cell)
        or _URL_LIKE_RE.match(cell)
        or email_oauth.looks_like_ms_refresh_token(cell)
        or email_oauth.looks_like_uuid(cell)
        for cell in first_row
        if cell
    )
    if header_hits == 0 and (looks_like_data or len(padded) == 1):
        headers = [f"列 {i + 1}" for i in range(max_cols)]
        data_rows = padded
        had_header = False
    else:
        headers = [cell or f"列 {i + 1}" for i, cell in enumerate(first_row)]
        data_rows = padded[1:]
        had_header = True

    data_rows = [r for r in data_rows if any(c.strip() for c in r)]
    if not data_rows:
        raise TableImportError("表头下方没有可导入的数据行")
    row_limit = _ti_attr("max_import_rows", max_import_rows)()
    if len(data_rows) > row_limit:
        raise TableImportError(f"单次最多导入 {row_limit} 行，当前表格共 {len(data_rows)} 行，请分批导入")

    return headers, data_rows, had_header, source_hint


def parse_input_table(
    *,
    filename: str = "",
    file_bytes: bytes | None = None,
    pasted_text: str = "",
) -> tuple[list[str], list[list[str]], bool]:
    """Return (headers, data_rows, had_header_row)."""
    headers, data_rows, had_header, _ = _parse_input_table_with_source(
        filename=filename,
        file_bytes=file_bytes,
        pasted_text=pasted_text,
    )
    return headers, data_rows, had_header


def _build_alias_lookup() -> dict[str, tuple[str, int]]:
    lookup: dict[str, tuple[str, int]] = {}
    for field_key, aliases in _HEADER_ALIASES.items():
        for rank, alias in enumerate(aliases):
            tok = _normalize_header_token(alias)
            if tok and tok not in lookup:
                lookup[tok] = (field_key, rank)
    return lookup


_IGNORE_FUZZY_HEADERS = frozenset({
    "id", "seq", "accid", "userid", "groupid", "proxyid", "proxymethod",
    "proxystatus", "proxycountry", "proxyregion", "proxycheck", "proxyremark",
    "serialnumber", "createdtime", "updatedtime", "createdat", "updatedat",
    "osversion", "coreversion", "language", "languages", "ipcheckservice",
    "dynamicipurl", "isipcheck", "workbench", "browserid",
})


def _fuzzy_alias_matches(alias_tok: str, header_tok: str) -> bool:
    if not alias_tok or alias_tok not in header_tok:
        return False
    # Require >= 4 chars for pure-ASCII tokens so short words like "os"/"ua"/"ip"/"url"
    # don't match inside unrelated English columns (e.g. "language", "proxyMethod", "host").
    if alias_tok.isascii():
        return len(alias_tok) >= 4
    return len(alias_tok) >= 2


def guess_column_mapping(headers: list[str], data_rows: list[list[str]], had_header: bool) -> dict[str, int | None]:
    """Auto-map canonical fields to 0-based column indices."""
    mapping: dict[str, int | None] = {spec["key"]: None for spec in FIELD_SPECS}
    used_cols: set[int] = set()
    lookup = _build_alias_lookup()

    if had_header:
        # Pass 1: exact normalized alias match (higher-priority alias wins over
        # lower-priority aliases regardless of column order, e.g. AdsPower "id"
        # beats numeric "acc_id" even when "acc_id" appears earlier in the file).
        best_rank: dict[str, int] = {}
        for idx, h in enumerate(headers):
            tok = _normalize_header_token(h)
            if tok in lookup:
                fkey, rank = lookup[tok]
                prev_idx = mapping[fkey]
                if prev_idx is None or rank < best_rank[fkey]:
                    if prev_idx is not None:
                        used_cols.discard(prev_idx)
                    mapping[fkey] = idx
                    best_rank[fkey] = rank
                    used_cols.add(idx)

        # Pass 2: fuzzy substring match for unmapped headers
        for idx, h in enumerate(headers):
            if idx in used_cols:
                continue
            tok = _normalize_header_token(h)
            if not tok or tok in _IGNORE_FUZZY_HEADERS:
                continue
            for fkey, aliases in _HEADER_ALIASES.items():
                if mapping[fkey] is not None:
                    continue
                if fkey == "proxy" and mapping["proxy_host"] is not None:
                    continue
                if any(_fuzzy_alias_matches(_normalize_header_token(a), tok) for a in aliases):
                    mapping[fkey] = idx
                    used_cols.add(idx)
                    break
    else:
        # Headerless paste: detect OAuth2 mailbox bundles first, then fall back to generic shape inference
        sample = data_rows[:10]
        inferred_oauth = email_oauth.infer_pipe_oauth_columns(sample, len(headers))
        if inferred_oauth:
            for fkey, cidx in inferred_oauth.items():
                if fkey in mapping:
                    mapping[fkey] = cidx
                    used_cols.add(cidx)
            for idx in range(len(headers)):
                if idx in used_cols:
                    continue
                vals = [r[idx] for r in sample if idx < len(r) and r[idx]]
                if not vals:
                    continue
                if mapping["proxy"] is None and any(_IP_PORT_LIKE_RE.match(v) for v in vals):
                    mapping["proxy"] = idx
                    used_cols.add(idx)
                elif mapping["startup_urls"] is None and all(_URL_LIKE_RE.match(v) for v in vals):
                    mapping["startup_urls"] = idx
                    used_cols.add(idx)
            return mapping

        for idx in range(len(headers)):
            vals = [r[idx] for r in sample if idx < len(r) and r[idx]]
            if not vals:
                continue
            if mapping["proxy"] is None and any(_IP_PORT_LIKE_RE.match(v) for v in vals):
                mapping["proxy"] = idx
                used_cols.add(idx)
            elif mapping["startup_urls"] is None and all(_URL_LIKE_RE.match(v) for v in vals):
                mapping["startup_urls"] = idx
                used_cols.add(idx)
            elif mapping["account_username"] is None and any(_EMAIL_LIKE_RE.match(v) for v in vals):
                mapping["account_username"] = idx
                used_cols.add(idx)
        remaining = [i for i in range(len(headers)) if i not in used_cols]
        if mapping["name"] is None and remaining:
            mapping["name"] = remaining.pop(0)
        if mapping["account_username"] is None and remaining:
            mapping["account_username"] = remaining.pop(0)
        if mapping["account_password"] is None and remaining:
            mapping["account_password"] = remaining.pop(0)
        if mapping["proxy"] is None and remaining:
            mapping["proxy"] = remaining.pop(0)

    return mapping


def sanitize_mapping(
    raw_mapping: dict[str, Any] | None,
    col_count: int,
    fallback: dict[str, int | None],
) -> dict[str, int | None]:
    if not isinstance(raw_mapping, dict):
        return fallback
    cleaned: dict[str, int | None] = {spec["key"]: None for spec in FIELD_SPECS}
    for key in FIELD_KEYS:
        if key not in raw_mapping:
            continue
        val = raw_mapping[key]
        if val is None or val == "" or val == -1:
            cleaned[key] = None
            continue
        try:
            idx = int(val)
        except (TypeError, ValueError):
            continue
        if 0 <= idx < col_count:
            cleaned[key] = idx
    return cleaned

