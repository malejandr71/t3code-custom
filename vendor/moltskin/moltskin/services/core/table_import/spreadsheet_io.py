"""Zero-dependency XLSX, CSV, TSV, and AdsPower KV readers/writers and template generator."""

from __future__ import annotations

import csv
import io
import re
import sys
import zipfile
from typing import Any
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape as xml_escape

from .schema import (
    MAX_COLS,
    MAX_CSV_FIELD_BYTES,
    MAX_FILE_BYTES,
    MAX_XLSX_ENTRIES,
    MAX_XLSX_UNCOMPRESSED_BYTES,
    TableImportError,
    _CELL_REF_RE,
    _FORMULA_PREFIXES,
    _PLAIN_NUM_RE,
    _XML_CTRL_RE,
    _ti_attr,
    max_import_rows,
)


def _normalize_header_token(raw: str) -> str:
    text = str(raw or "").strip().lower()
    text = re.sub(r"[\s_\-()（）\[\]【】:：*·/]+", "", text)
    return text


def _col_letters_to_index(letters: str) -> int:
    idx = 0
    for ch in letters.upper():
        idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return idx - 1


def _index_to_col_letters(idx: int) -> str:
    n = idx + 1
    out: list[str] = []
    while n > 0:
        n, rem = divmod(n - 1, 26)
        out.append(chr(ord("A") + rem))
    return "".join(reversed(out))


def _safe_xml_from_bytes(raw: bytes) -> ET.Element:
    upper = raw.upper()
    if b"<!DOCTYPE" in upper or b"<!ENTITY" in upper:
        raise TableImportError("表格包含不安全的 XML 实体声明，已拒绝解析")
    try:
        return ET.fromstring(raw)
    except ET.ParseError as exc:
        raise TableImportError(f"Excel XML 结构损坏：{exc}") from exc


def _clean_numeric_str(raw: str) -> str:
    s = raw.strip()
    if re.fullmatch(r"-?\d+\.0+", s):
        return s.split(".", 1)[0]
    return s


def read_xlsx_bytes(data: bytes) -> list[list[str]]:
    """Parse the first worksheet of an .xlsx workbook using Python stdlib only."""
    if len(data) > MAX_FILE_BYTES:
        raise TableImportError(f"文件体积超过上限（最大 {MAX_FILE_BYTES // (1024 * 1024)} MB）")
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise TableImportError("不是有效的 .xlsx 文件（如果是旧版 .xls，请先在 Excel/WPS 另存为 .xlsx 或 .csv）") from exc

    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_XLSX_ENTRIES:
            raise TableImportError("Excel 压缩包条目过多，已拒绝解析")
        total_uncompressed = sum(max(0, info.file_size) for info in infos)
        if total_uncompressed > _ti_attr("MAX_XLSX_UNCOMPRESSED_BYTES", MAX_XLSX_UNCOMPRESSED_BYTES):
            raise TableImportError("Excel 解压体积超过安全上限（50 MB），已拒绝解析")
        names = set(zf.namelist())
        read_budget = [_ti_attr("MAX_XLSX_UNCOMPRESSED_BYTES", MAX_XLSX_UNCOMPRESSED_BYTES)]

        def _read_bounded(member: str) -> bytes:
            out = bytearray()
            with zf.open(member, "r") as fh:
                while True:
                    chunk = fh.read(65536)
                    if not chunk:
                        break
                    read_budget[0] -= len(chunk)
                    if read_budget[0] < 0:
                        raise TableImportError("Excel 解压体积超过安全上限（50 MB），已拒绝解析")
                    out.extend(chunk)
            return bytes(out)

        def _extract_xlsx_text_without_phonetic(node: ET.Element) -> str:
            parts: list[str] = []

            def _walk(el: ET.Element) -> None:
                local = el.tag.rsplit("}", 1)[-1]
                if local == "rPh":
                    return
                if local == "t" and el.text:
                    parts.append(el.text)
                    return
                for ch in el:
                    _walk(ch)

            _walk(node)
            return "".join(parts)

        # 1. Shared strings table (optional)
        shared_strings: list[str] = []
        if "xl/sharedStrings.xml" in names:
            ss_root = _safe_xml_from_bytes(_read_bounded("xl/sharedStrings.xml"))
            for si in ss_root.iter():
                if si.tag.endswith("}si") or si.tag == "si":
                    shared_strings.append(_extract_xlsx_text_without_phonetic(si))

        # 2. Resolve first sheet path via workbook.xml + rels
        sheet_path = ""
        if "xl/workbook.xml" in names and "xl/_rels/workbook.xml.rels" in names:
            wb_root = _safe_xml_from_bytes(_read_bounded("xl/workbook.xml"))
            rels_root = _safe_xml_from_bytes(_read_bounded("xl/_rels/workbook.xml.rels"))
            rel_map: dict[str, str] = {}
            for rel in rels_root.iter():
                if rel.tag.endswith("}Relationship") or rel.tag == "Relationship":
                    rid = rel.attrib.get("Id", "")
                    target = rel.attrib.get("Target", "")
                    if rid and target:
                        rel_map[rid] = target
            for elem in wb_root.iter():
                if elem.tag.endswith("}sheet") or elem.tag == "sheet":
                    rid = ""
                    for k, v in elem.attrib.items():
                        if k.endswith("}id") or k == "r:id" or k == "id":
                            rid = v
                            break
                    target = rel_map.get(rid, "")
                    if target:
                        clean = target.lstrip("/")
                        if not clean.startswith("xl/"):
                            clean = f"xl/{clean}"
                        if clean in names:
                            sheet_path = clean
                            break

        if not sheet_path:
            candidates = sorted(n for n in names if n.startswith("xl/worksheets/sheet") and n.endswith(".xml"))
            if not candidates:
                raise TableImportError("Excel 文件中未找到任何工作表")
            sheet_path = candidates[0]

        sheet_root = _safe_xml_from_bytes(_read_bounded(sheet_path))
        rows: list[list[str]] = []
        for row_el in sheet_root.iter():
            if not (row_el.tag.endswith("}row") or row_el.tag == "row"):
                continue
            row_cells: dict[int, str] = {}
            next_col = 0
            for cell in row_el:
                if not (cell.tag.endswith("}c") or cell.tag == "c"):
                    continue
                ref = cell.attrib.get("r", "")
                match = _CELL_REF_RE.match(ref)
                if match:
                    col_idx = _col_letters_to_index(match.group(1))
                else:
                    col_idx = next_col
                next_col = col_idx + 1
                if col_idx >= MAX_COLS:
                    continue

                ctype = cell.attrib.get("t", "")
                value = ""
                if ctype == "s":
                    v_el = next((ch for ch in cell if ch.tag.endswith("}v") or ch.tag == "v"), None)
                    if v_el is not None and v_el.text:
                        try:
                            sidx = int(v_el.text.strip())
                            if 0 <= sidx < len(shared_strings):
                                value = shared_strings[sidx]
                        except ValueError:
                            value = ""
                elif ctype == "inlineStr":
                    value = _extract_xlsx_text_without_phonetic(cell)
                elif ctype == "b":
                    v_el = next((ch for ch in cell if ch.tag.endswith("}v") or ch.tag == "v"), None)
                    value = "TRUE" if (v_el is not None and (v_el.text or "").strip() == "1") else "FALSE"
                else:
                    v_el = next((ch for ch in cell if ch.tag.endswith("}v") or ch.tag == "v"), None)
                    if v_el is not None and v_el.text is not None:
                        value = _clean_numeric_str(v_el.text) if ctype in ("", "n") else v_el.text
                row_cells[col_idx] = value

            if row_cells:
                max_c = max(row_cells.keys())
                line = [row_cells.get(i, "").strip() for i in range(max_c + 1)]
                if any(line):
                    rows.append(line)
            if len(rows) > max_import_rows() + 5:
                break

    return rows


def decode_text_bytes(data: bytes) -> str:
    if len(data) > MAX_FILE_BYTES:
        raise TableImportError(f"文件体积超过上限（最大 {MAX_FILE_BYTES // (1024 * 1024)} MB）")
    for encoding in ("utf-8-sig", "utf-8", "gb18030", "gbk", "utf-16"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def _ensure_csv_field_size_limit() -> None:
    target = min(_ti_attr("MAX_CSV_FIELD_BYTES", MAX_CSV_FIELD_BYTES), sys.maxsize)
    try:
        if csv.field_size_limit() < target:
            csv.field_size_limit(target)
    except OverflowError:
        csv.field_size_limit(min(1024 * 1024, sys.maxsize))


def _count_unquoted(line: str, ch: str) -> int:
    in_quotes = False
    count = 0
    for c in line:
        if c == '"':
            in_quotes = not in_quotes
        elif c == ch and not in_quotes:
            count += 1
    return count


def parse_delimited_text(text: str) -> list[list[str]]:
    clean = (text or "").replace("\x00", "").replace("\r\n", "\n").replace("\r", "\n").strip("\n")
    if not clean.strip():
        return []
    nonempty_lines = [ln for ln in clean.split("\n") if ln.strip()]
    first_nonempty = nonempty_lines[0]
    sample_lines = nonempty_lines[:5]
    if _count_unquoted(first_nonempty, "\t") > 0:
        delimiter = "\t"
    else:
        pipe_n = _count_unquoted(first_nonempty, "|")
        comma_n = _count_unquoted(first_nonempty, ",")
        semi_n = _count_unquoted(first_nonempty, ";")
        if (
            pipe_n > comma_n
            and pipe_n > semi_n
            and (pipe_n >= 2 or (comma_n == 0 and semi_n == 0 and all("|" in ln for ln in sample_lines)))
        ):
            delimiter = "|"
        elif semi_n > comma_n and semi_n >= 1:
            delimiter = ";"
        else:
            delimiter = ","
    _ensure_csv_field_size_limit()
    if delimiter == "|":
        # Pipe-separated account bundles are plain raw fields; don't let a `"` inside a password merge columns.
        reader = csv.reader(io.StringIO(clean), delimiter="|", quoting=csv.QUOTE_NONE)
    else:
        reader = csv.reader(io.StringIO(clean), delimiter=delimiter)
    rows: list[list[str]] = []
    row_limit = max_import_rows()
    try:
        for raw_row in reader:
            trimmed = [str(cell or "").strip() for cell in raw_row[:MAX_COLS]]
            if any(trimmed):
                rows.append(trimmed)
            if len(rows) > row_limit + 5:
                break
    except csv.Error as exc:
        raise TableImportError(f"CSV / 文本表格解析失败（如单元格过大或引号未闭合）：{exc}") from exc
    return rows


_ADSPOWER_SEP_RE = re.compile(r"^\s*\*{5,}\s*$")
_ADSPOWER_KV_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]{0,31})\s*=(.*)$")
_ADSPOWER_TXT_KEYS = frozenset({
    "acc_id", "id", "serial_number", "user_id",
    "group", "group_name", "name", "remark", "tags",
    "tab", "tabs", "open_urls", "domain_name",
    "platform", "username", "password", "fakey",
    "cookie", "cookies", "ua", "user_agent", "resolution",
    "proxy_type", "proxy_soft", "proxy_host", "proxy_port",
    "proxy_user", "proxy_password", "proxyid", "proxy_id",
    "proxy_url", "ip_tab", "country", "region", "city",
})


def looks_like_adspower_kv_text(text: str) -> bool:
    """Detect AdsPower `.txt` export format (`key=value` lines, profiles separated by `****...`)."""
    clean = (text or "").lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    if not clean.strip():
        return False

    has_star_sep = False
    first_content_line: str | None = None
    sampled = 0
    kv_lines = 0
    known_keys: set[str] = set()

    for line in clean.split("\n"):
        if not line.strip():
            continue
        if _ADSPOWER_SEP_RE.match(line):
            has_star_sep = True
            continue
        if first_content_line is None:
            first_content_line = line
            if not _ADSPOWER_KV_RE.match(line):
                return False
        if sampled < 120:
            sampled += 1
            m = _ADSPOWER_KV_RE.match(line)
            if m:
                kv_lines += 1
                kl = m.group(1).lower()
                if kl in _ADSPOWER_TXT_KEYS:
                    known_keys.add(kl)
        elif has_star_sep:
            break

    if has_star_sep and len(known_keys) >= 2 and kv_lines >= 2:
        return True
    return len(known_keys) >= 3 and kv_lines >= 3 and (kv_lines / max(1, sampled)) >= 0.6


def parse_adspower_kv_text(text: str) -> tuple[list[str], list[list[str]], str]:
    """Parse AdsPower `.txt` key=value blocks into (headers, rows, 'adspower_txt')."""
    clean = (text or "").replace("\x00", "").lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    records: list[dict[str, str]] = []
    current: dict[str, str] = {}
    current_key: str | None = None

    def _flush() -> None:
        nonlocal current, current_key
        if current and any(v.strip() for v in current.values()):
            records.append(current)
        current = {}
        current_key = None

    for line in clean.split("\n"):
        if _ADSPOWER_SEP_RE.match(line):
            _flush()
            continue
        m = _ADSPOWER_KV_RE.match(line)
        if m:
            kl = m.group(1).strip().lower()
            val = m.group(2).strip()
            # If user pasted multiple profiles without the asterisk line, start a new block on repeated acc_id/id.
            if kl in ("acc_id", "id") and kl in current and len(current) >= 2:
                _flush()
            if kl in current and current[kl] and kl in ("tab", "tabs", "tags", "remark"):
                if val:
                    sep = "\n" if kl == "remark" else ","
                    current[kl] = f"{current[kl]}{sep}{val}"
            else:
                current[kl] = val
            current_key = kl
        elif line.strip() and current_key is not None:
            prev = current.get(current_key, "")
            current[current_key] = f"{prev}\n{line}" if prev else line

    _flush()

    if not records:
        raise TableImportError("AdsPower 文本内容中未解析到有效的环境记录")
    row_limit = max_import_rows()
    if len(records) > row_limit:
        raise TableImportError(f"单次最多导入 {row_limit} 行，当前 AdsPower 文本共 {len(records)} 条，请分批导入")

    # Preserve canonical name fallback (acc_id / id) only when `name` is empty
    for rec in records:
        if not rec.get("name"):
            fallback_name = rec.get("acc_id") or rec.get("id") or ""
            if fallback_name:
                rec["name"] = fallback_name

    headers: list[str] = []
    seen: set[str] = set()
    for rec in records:
        for k in rec.keys():
            if k not in seen and len(headers) < MAX_COLS:
                seen.add(k)
                headers.append(k)

    rows = [[rec.get(h, "") for h in headers] for rec in records]
    return headers, rows, "adspower_txt"


def _neutralize_formula(value: str) -> str:
    if not value:
        return ""
    stripped = value.lstrip(" \t\r\n")
    if (
        value[0] in _FORMULA_PREFIXES
        or (stripped and stripped[0] in ("=", "+", "-", "@"))
    ) and not _PLAIN_NUM_RE.fullmatch(value.strip()):
        return "'" + value
    return value


def _display_width(text: str) -> int:
    w = 0
    for ch in text:
        w += 2 if ord(ch) > 127 else 1
    return w


def _sanitize_xml_text(value: Any, *, neutralize: bool = False) -> str:
    s = "" if value is None else str(value)
    s = _XML_CTRL_RE.sub("", s)
    if neutralize:
        s = _neutralize_formula(s)
    return s


def build_xlsx_bytes(
    sheets: list[tuple[str, list[list[Any]]]],
    *,
    neutralize_formulas: bool = False,
) -> bytes:
    """Build a valid multi-sheet .xlsx workbook with styled frozen header row using stdlib only."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        sheet_overrides = "".join(
            f'<Override PartName="/xl/worksheets/sheet{i}.xml" '
            f'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
            for i in range(1, len(sheets) + 1)
        )
        zf.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/xl/workbook.xml" '
            'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
            '<Override PartName="/xl/styles.xml" '
            'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
            f"{sheet_overrides}"
            "</Types>",
        )
        zf.writestr(
            "_rels/.rels",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" '
            'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
            'Target="xl/workbook.xml"/>'
            "</Relationships>",
        )
        # Sheet names sit in an XML attribute: strip control characters and
        # escape double quotes as well as <, > and &.
        def _sheet_name_attr(name: str) -> str:
            clean = _sanitize_xml_text(name).strip()[:31] or "Sheet"
            return xml_escape(clean, {'"': "&quot;"})

        wb_sheets = "".join(
            f'<sheet name="{_sheet_name_attr(name)}" sheetId="{i}" r:id="rId{i}"/>'
            for i, (name, _) in enumerate(sheets, start=1)
        )
        zf.writestr(
            "xl/workbook.xml",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            f"<sheets>{wb_sheets}</sheets>"
            "</workbook>",
        )
        wb_rels = "".join(
            f'<Relationship Id="rId{i}" '
            f'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" '
            f'Target="worksheets/sheet{i}.xml"/>'
            for i in range(1, len(sheets) + 1)
        )
        wb_rels += (
            f'<Relationship Id="rId{len(sheets) + 1}" '
            'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" '
            'Target="styles.xml"/>'
        )
        zf.writestr(
            "xl/_rels/workbook.xml.rels",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            f"{wb_rels}"
            "</Relationships>",
        )
        # Minimal styles: 0 = regular cell, 1 = bold tinted header cell
        zf.writestr(
            "xl/styles.xml",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            '<fonts count="2">'
            '<font><sz val="11"/><name val="Calibri"/></font>'
            '<font><b/><sz val="11"/><color rgb="FF1E293B"/><name val="Calibri"/></font>'
            "</fonts>"
            '<fills count="3">'
            '<fill><patternFill patternType="none"/></fill>'
            '<fill><patternFill patternType="gray125"/></fill>'
            '<fill><patternFill patternType="solid"><fgColor rgb="FFEEF2FF"/><bgColor indexed="64"/></patternFill></fill>'
            "</fills>"
            '<borders count="2">'
            "<border><left/><right/><top/><bottom/><diagonal/></border>"
            '<border><left/><right/><top/><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>'
            "</borders>"
            '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
            '<cellXfs count="2">'
            '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
            '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1">'
            '<alignment vertical="center"/></xf>'
            "</cellXfs>"
            "</styleSheet>",
        )

        for sheet_idx, (_, grid) in enumerate(sheets, start=1):
            col_widths: dict[int, int] = {}
            row_xml_parts: list[str] = []
            for r_idx, row in enumerate(grid, start=1):
                style_attr = ' s="1"' if r_idx == 1 else ""
                cells_xml: list[str] = []
                for c_idx, raw_val in enumerate(row):
                    text = _sanitize_xml_text(raw_val, neutralize=neutralize_formulas and r_idx > 1)
                    col_widths[c_idx] = min(46, max(col_widths.get(c_idx, 10), _display_width(text) + 4))
                    ref = f"{_index_to_col_letters(c_idx)}{r_idx}"
                    preserve = ' xml:space="preserve"' if (text.startswith(" ") or text.endswith(" ") or "\n" in text) else ""
                    cells_xml.append(
                        f'<c r="{ref}" t="inlineStr"{style_attr}><is><t{preserve}>{xml_escape(text)}</t></is></c>'
                    )
                ht_attr = ' ht="22" customHeight="1"' if r_idx == 1 else ""
                row_xml_parts.append(f'<row r="{r_idx}"{ht_attr}>{"".join(cells_xml)}</row>')

            cols_xml = ""
            if col_widths:
                col_defs = "".join(
                    f'<col min="{c + 1}" max="{c + 1}" width="{w}" customWidth="1"/>'
                    for c, w in sorted(col_widths.items())
                )
                cols_xml = f"<cols>{col_defs}</cols>"

            tab_selected = ' tabSelected="1"' if sheet_idx == 1 else ""
            ws_xml = (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                f'<sheetViews><sheetView{tab_selected} workbookViewId="0">'
                '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
                "</sheetView></sheetViews>"
                f"{cols_xml}"
                f'<sheetData>{"".join(row_xml_parts)}</sheetData>'
                "</worksheet>"
            )
            zf.writestr(f"xl/worksheets/sheet{sheet_idx}.xml", ws_xml)

    return buf.getvalue()


def build_csv_bytes(rows: list[list[Any]], *, neutralize_formulas: bool = False) -> bytes:
    """Build UTF-8 with BOM CSV bytes so Windows Excel opens Chinese cleanly."""
    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\r\n")
    for r_idx, row in enumerate(rows):
        formatted = [
            _sanitize_xml_text(v, neutralize=neutralize_formulas and r_idx > 0)
            for v in row
        ]
        writer.writerow(formatted)
    return ("\ufeff" + out.getvalue()).encode("utf-8")


# ---------------------------------------------------------------------------
# Template generation
# ---------------------------------------------------------------------------

TEMPLATE_HEADERS: list[str] = [
    "窗口名称",
    "平台",
    "账号/邮箱",
    "账号密码",
    "2FA/TOTP密钥",
    "代理IP",
    "所属分组",
    "所属模块",
    "起始页网址",
    "标签",
    "备注",
    "Cookie",
]

TEMPLATE_SAMPLE_ROWS: list[list[str]] = [
    [
        "US-TikTok-01",
        "tiktok",
        "creator01@example.com",
        "ChangeMe#2026",
        "JBSWY3DPEHPK3PXP",
        "socks5://user01:pass01@isp.example.com:10001",
        "美区社媒A组",
        "社媒运营",
        "https://www.tiktok.com/",
        "美区,主力号",
        "示例行1：单列代理支持 socks5/http/host:port:user:pass",
        "",
    ],
    [
        "JP-Amazon-Store-02",
        "amazon",
        "jp-store02@example.com",
        "StorePass!99",
        "",
        "isp-jp.example.com:10002:jpuser:jppass",
        "日本跨境店",
        "跨境电商",
        "https://sellercentral.amazon.co.jp/",
        "日本站,店铺",
        "示例行2：也支持代理拆成5列（协议/主机/端口/账号/密码）",
        "",
    ],
]

TEMPLATE_GUIDE_ROWS: list[list[str]] = [
    ["字段", "是否必填", "格式说明与示例"],
    ["窗口名称", "选填", "留空时自动按「平台 · 账号」或序号生成；若与现有窗口重名会自动加 (2) 后缀"],
    ["平台", "选填", "如 tiktok / x / instagram / youtube / amazon / gmail / claude / chatgpt 等；自定义平台名会自动记入标签"],
    ["账号/邮箱", "选填", "账号或登录邮箱，会写入窗口凭证并可选同步到「密码保险箱」"],
    ["账号密码", "选填", "本地 Fernet 加密存储（不写入日志）"],
    ["2FA/TOTP密钥", "选填", "支持标准 Base32 密钥（如 JBSWY3DPEHPK3PXP）或 otpauth://totp/... 链接"],
    ["代理IP", "选填", "推荐单列整串：socks5://user:pass@host:port、http://host:port、host:port:user:pass 或 curl 命令；也兼容拆分为「代理协议/代理主机/代理端口/代理账号/代理密码」5列"],
    ["所属分组", "选填", "填写分组名称；若分组不存在，导入时会自动创建"],
    ["所属模块", "选填", "可留空，或填 社媒运营 / 跨境电商 / AI网页 / 数据采集（支持逗号分隔多选，亦兼容扩展模块）"],
    ["起始页网址", "选填", "多个网址用逗号或空格分隔，如 https://x.com/home"],
    ["标签", "选填", "多个标签用逗号或分号分隔，如 美区,主力号"],
    ["备注", "选填", "任意文本备注"],
    ["Cookie", "选填", "支持 JSON 数组或 Netscape 格式文本；留空跳过"],
]


def generate_template(fmt: str = "xlsx") -> tuple[bytes, str, str]:
    kind = (fmt or "xlsx").strip().lower()
    if kind == "csv":
        data = build_csv_bytes([TEMPLATE_HEADERS, *TEMPLATE_SAMPLE_ROWS])
        return data, "text/csv; charset=utf-8", "moltskin-batch-import-template.csv"
    data = build_xlsx_bytes(
        [
            ("批量导入模板", [TEMPLATE_HEADERS, *TEMPLATE_SAMPLE_ROWS]),
            ("填写说明", TEMPLATE_GUIDE_ROWS),
        ]
    )
    return (
        data,
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "moltskin-batch-import-template.xlsx",
    )

