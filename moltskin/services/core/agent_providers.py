"""LLM provider catalog, encrypted API key vault, model discovery & voice transcription."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import functools
import re
import threading
import time
from typing import Any
from urllib.parse import urlparse, urlsplit
import uuid

import httpx

from . import db
from .secret_store import decrypt, encrypt

# Serializes read-modify-write cycles on the single encrypted provider vault setting so
# concurrent speed tests / saves never clobber each other's telemetry or credentials.
_VAULT_LOCK = threading.RLock()
_TELEMETRY_KEYS = ("last_latency_ms", "last_test_ok", "last_test_at", "last_test_error")


def _vault_locked(fn):
    @functools.wraps(fn)
    def _wrapper(*args, **kwargs):
        with _VAULT_LOCK:
            return fn(*args, **kwargs)

    return _wrapper

DEEPSEEK_BASE_URL = "https://api.deepseek.com"
DEEPSEEK_MODELS = ("deepseek-chat", "deepseek-flash", "deepseek-reasoner", "deepseek-v4-pro")
AGENT_MODES = ("confirm_account", "confirm_publish", "auto")
AGENT_INPUT_MODES = ("auto", "fast", "human")
VALID_PROTOCOLS = ("openai", "anthropic")
_CUSTOM_PROVIDER_ID_RE = re.compile(r"^custom_[a-z0-9]{6,16}$")
_MAX_CUSTOM_PROVIDERS = 30

SETTING_API_KEY = "agent_deepseek_key"
SETTING_MODEL = "agent_deepseek_model"
SETTING_MODE = "agent_default_mode"
SETTING_INPUT_MODE = "agent_default_input_mode"
SETTING_PROVIDER = "agent_active_provider"
SETTING_PROVIDER_VAULT = "agent_provider_profiles"

AGENT_PROVIDERS: dict[str, dict[str, Any]] = {
    "deepseek": {
        "id": "deepseek",
        "name": "DeepSeek",
        "protocol": "openai",
        "default_base_url": "https://api.deepseek.com",
        "key_placeholder": "sk-…",
        "models": [
            {"id": "deepseek-chat", "label": "DeepSeek Chat (V4.1 Flash)"},
            {"id": "deepseek-flash", "label": "DeepSeek Flash (视觉)"},
            {"id": "deepseek-reasoner", "label": "DeepSeek Reasoner (思考)"},
            {"id": "deepseek-v4-pro", "label": "DeepSeek V4 Pro"},
        ],
    },
    "openai": {
        "id": "openai",
        "name": "OpenAI",
        "protocol": "openai",
        "default_base_url": "https://api.openai.com/v1",
        "key_placeholder": "sk-proj-…",
        "models": [
            {"id": "gpt-4.1", "label": "GPT-4.1"},
            {"id": "gpt-4.1-mini", "label": "GPT-4.1 Mini"},
            {"id": "gpt-4o", "label": "GPT-4o"},
            {"id": "o4-mini", "label": "o4-mini"},
        ],
    },
    "anthropic": {
        "id": "anthropic",
        "name": "Anthropic Claude",
        "protocol": "anthropic",
        "default_base_url": "https://api.anthropic.com/v1",
        "key_placeholder": "sk-ant-…",
        "models": [
            {"id": "claude-sonnet-4-20250514", "label": "Claude Sonnet 4"},
            {"id": "claude-3-7-sonnet-latest", "label": "Claude 3.7 Sonnet"},
            {"id": "claude-3-5-haiku-latest", "label": "Claude 3.5 Haiku"},
        ],
    },
    "gemini": {
        "id": "gemini",
        "name": "Google Gemini",
        "protocol": "openai",
        "default_base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
        "key_placeholder": "AIzaSy…",
        "models": [
            {"id": "gemini-2.5-flash", "label": "Gemini 2.5 Flash"},
            {"id": "gemini-2.5-pro", "label": "Gemini 2.5 Pro"},
        ],
    },
    "qwen": {
        "id": "qwen",
        "name": "通义千问 (百炼)",
        "protocol": "openai",
        "default_base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "key_placeholder": "sk-…",
        "models": [
            {"id": "qwen-plus", "label": "Qwen-Plus"},
            {"id": "qwen-max", "label": "Qwen-Max"},
            {"id": "qwen-vl-max", "label": "Qwen-VL-Max (视觉)"},
            {"id": "qwen3-235b-a22b", "label": "Qwen3-235B"},
        ],
    },
    "volcengine": {
        "id": "volcengine",
        "name": "火山方舟 (豆包)",
        "protocol": "openai",
        "default_base_url": "https://ark.cn-beijing.volces.com/api/v3",
        "key_placeholder": "API Key…",
        "models": [
            {"id": "doubao-seed-1-6-250615", "label": "Doubao Seed 1.6"},
            {"id": "doubao-1-5-pro-32k-250115", "label": "Doubao 1.5 Pro"},
        ],
    },
    "moonshot": {
        "id": "moonshot",
        "name": "Moonshot (Kimi)",
        "protocol": "openai",
        "default_base_url": "https://api.moonshot.cn/v1",
        "key_placeholder": "sk-…",
        "models": [
            {"id": "kimi-k2-0711-preview", "label": "Kimi K2"},
            {"id": "kimi-latest", "label": "Kimi Latest (视觉)"},
            {"id": "moonshot-v1-128k", "label": "Moonshot v1 128K"},
        ],
    },
    "openrouter": {
        "id": "openrouter",
        "name": "OpenRouter",
        "protocol": "openai",
        "default_base_url": "https://openrouter.ai/api/v1",
        "key_placeholder": "sk-or-v1-…",
        "models": [
            {"id": "anthropic/claude-sonnet-4", "label": "Claude Sonnet 4 · OR"},
            {"id": "openai/gpt-4.1", "label": "GPT-4.1 · OR"},
            {"id": "google/gemini-2.5-pro", "label": "Gemini 2.5 Pro · OR"},
            {"id": "deepseek/deepseek-chat-v3-0324", "label": "DeepSeek V3 · OR"},
        ],
    },
    "custom": {
        "id": "custom",
        "name": "自定义兼容接口",
        "badge": "API",
        "category": "custom",
        "protocol": "openai",
        "default_base_url": "https://api.openai.com/v1",
        "key_placeholder": "sk-…（本地 Ollama 可填 local）",
        "models": [
            {"id": "gpt-4o-mini", "label": "gpt-4o-mini (示例)"},
        ],
    },
}

_BUILTIN_BADGES: dict[str, tuple[str, str]] = {
    "deepseek": ("DS", "official"),
    "openai": ("OA", "official"),
    "anthropic": ("AN", "official"),
    "gemini": ("GM", "official"),
    "qwen": ("QW", "official"),
    "volcengine": ("VB", "official"),
    "moonshot": ("KM", "official"),
    "openrouter": ("OR", "relay"),
    "custom": ("API", "custom"),
}

PROVIDER_PRESETS: list[dict[str, Any]] = [
    {
        "id": "deepseek",
        "builtin_id": "deepseek",
        "category": "official",
        "badge": "DS",
        "name": "DeepSeek",
        "desc": "官方直连 · Chat / Flash 视觉 / Reasoner",
        "protocol": "openai",
        "default_base_url": "https://api.deepseek.com",
        "key_placeholder": "sk-…",
        "models": AGENT_PROVIDERS["deepseek"]["models"],
    },
    {
        "id": "openai",
        "builtin_id": "openai",
        "category": "official",
        "badge": "OA",
        "name": "OpenAI",
        "desc": "官方直连 · GPT-4.1 / GPT-4o / o4-mini",
        "protocol": "openai",
        "default_base_url": "https://api.openai.com/v1",
        "key_placeholder": "sk-proj-…",
        "models": AGENT_PROVIDERS["openai"]["models"],
    },
    {
        "id": "anthropic",
        "builtin_id": "anthropic",
        "category": "official",
        "badge": "AN",
        "name": "Anthropic Claude",
        "desc": "官方 Messages 原生协议 · Claude Sonnet 4",
        "protocol": "anthropic",
        "default_base_url": "https://api.anthropic.com/v1",
        "key_placeholder": "sk-ant-…",
        "models": AGENT_PROVIDERS["anthropic"]["models"],
    },
    {
        "id": "gemini",
        "builtin_id": "gemini",
        "category": "official",
        "badge": "GM",
        "name": "Google Gemini",
        "desc": "官方兼容接口 · Gemini 2.5 Flash / Pro",
        "protocol": "openai",
        "default_base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
        "key_placeholder": "AIzaSy…",
        "models": AGENT_PROVIDERS["gemini"]["models"],
    },
    {
        "id": "qwen",
        "builtin_id": "qwen",
        "category": "official",
        "badge": "QW",
        "name": "通义千问 (百炼)",
        "desc": "阿里云百炼 · Qwen-Max / VL-Max / Qwen3",
        "protocol": "openai",
        "default_base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "key_placeholder": "sk-…",
        "models": AGENT_PROVIDERS["qwen"]["models"],
    },
    {
        "id": "volcengine",
        "builtin_id": "volcengine",
        "category": "official",
        "badge": "VB",
        "name": "火山方舟 (豆包)",
        "desc": "字节火山引擎 · Doubao Seed 1.6 / Pro",
        "protocol": "openai",
        "default_base_url": "https://ark.cn-beijing.volces.com/api/v3",
        "key_placeholder": "API Key…",
        "models": AGENT_PROVIDERS["volcengine"]["models"],
    },
    {
        "id": "moonshot",
        "builtin_id": "moonshot",
        "category": "official",
        "badge": "KM",
        "name": "Moonshot (Kimi)",
        "desc": "月之暗面官方 · Kimi K2 / Kimi 视觉",
        "protocol": "openai",
        "default_base_url": "https://api.moonshot.cn/v1",
        "key_placeholder": "sk-…",
        "models": AGENT_PROVIDERS["moonshot"]["models"],
    },
    {
        "id": "zhipu",
        "builtin_id": "",
        "category": "official",
        "badge": "ZP",
        "name": "智谱 GLM",
        "desc": "BigModel 官方 · GLM-4.5 / GLM-4V-Plus",
        "protocol": "openai",
        "default_base_url": "https://open.bigmodel.cn/api/paas/v4",
        "key_placeholder": "智谱 API Key…",
        "models": [
            {"id": "glm-4.5", "label": "GLM-4.5"},
            {"id": "glm-4.5-air", "label": "GLM-4.5 Air"},
            {"id": "glm-4v-plus", "label": "GLM-4V Plus (视觉)"},
        ],
    },
    {
        "id": "xai",
        "builtin_id": "",
        "category": "official",
        "badge": "XA",
        "name": "xAI Grok",
        "desc": "xAI 官方直连 · Grok-3 / Grok-3 Mini",
        "protocol": "openai",
        "default_base_url": "https://api.x.ai/v1",
        "key_placeholder": "xai-…",
        "models": [
            {"id": "grok-3", "label": "Grok 3"},
            {"id": "grok-3-mini", "label": "Grok 3 Mini"},
            {"id": "grok-2-vision-1212", "label": "Grok 2 Vision (视觉)"},
        ],
    },
    {
        "id": "openrouter",
        "builtin_id": "openrouter",
        "category": "relay",
        "badge": "OR",
        "name": "OpenRouter",
        "desc": "全球多模型统一路由 · Claude / GPT / Gemini",
        "protocol": "openai",
        "default_base_url": "https://openrouter.ai/api/v1",
        "key_placeholder": "sk-or-v1-…",
        "models": AGENT_PROVIDERS["openrouter"]["models"],
    },
    {
        "id": "siliconflow",
        "builtin_id": "",
        "category": "relay",
        "badge": "SF",
        "name": "SiliconFlow (硅基流动)",
        "desc": "国内高速聚合 · DeepSeek V3/R1 / Qwen-VL",
        "protocol": "openai",
        "default_base_url": "https://api.siliconflow.cn/v1",
        "key_placeholder": "sk-…",
        "models": [
            {"id": "deepseek-ai/DeepSeek-V3", "label": "DeepSeek-V3 · SF"},
            {"id": "deepseek-ai/DeepSeek-R1", "label": "DeepSeek-R1 · SF"},
            {"id": "Qwen/Qwen2.5-VL-72B-Instruct", "label": "Qwen2.5-VL-72B (视觉)"},
        ],
    },
    {
        "id": "aihubmix",
        "builtin_id": "",
        "category": "relay",
        "badge": "AH",
        "name": "AIHubMix",
        "desc": "全模型企业级聚合中转 · 支持一键拉取列表",
        "protocol": "openai",
        "default_base_url": "https://aihubmix.com/v1",
        "key_placeholder": "sk-…",
        "models": [
            {"id": "claude-sonnet-4-20250514", "label": "Claude Sonnet 4"},
            {"id": "gpt-4.1", "label": "GPT-4.1"},
            {"id": "gemini-2.5-pro", "label": "Gemini 2.5 Pro"},
            {"id": "deepseek-v3", "label": "DeepSeek V3"},
        ],
    },
    {
        "id": "302ai",
        "builtin_id": "",
        "category": "relay",
        "badge": "302",
        "name": "302.AI",
        "desc": "按量聚合网关 · GPT / Claude / 视觉模型",
        "protocol": "openai",
        "default_base_url": "https://api.302.ai/v1",
        "key_placeholder": "sk-…",
        "models": [
            {"id": "claude-sonnet-4-20250514", "label": "Claude Sonnet 4"},
            {"id": "gpt-4.1", "label": "GPT-4.1"},
            {"id": "deepseek-chat", "label": "DeepSeek Chat"},
            {"id": "gemini-2.5-flash", "label": "Gemini 2.5 Flash"},
        ],
    },
    {
        "id": "openai_relay",
        "builtin_id": "",
        "category": "relay",
        "badge": "API",
        "name": "NewAPI / RightCode 中转",
        "desc": "任意 OpenAI 兼容中转站（OneAPI / NewAPI / 自建网关）",
        "protocol": "openai",
        "default_base_url": "",
        "base_url_placeholder": "https://your-relay.example.com/v1",
        "key_placeholder": "sk-…",
        "models": [
            {"id": "gpt-4.1", "label": "GPT-4.1"},
            {"id": "gpt-4.1-mini", "label": "GPT-4.1 Mini"},
            {"id": "claude-sonnet-4-20250514", "label": "Claude Sonnet 4"},
            {"id": "deepseek-chat", "label": "DeepSeek Chat"},
        ],
    },
    {
        "id": "anthropic_relay",
        "builtin_id": "",
        "category": "relay",
        "badge": "CC",
        "name": "Claude Code 原生中转",
        "desc": "Anthropic /v1/messages 原生协议镜像与专属线路",
        "protocol": "anthropic",
        "default_base_url": "",
        "base_url_placeholder": "https://your-claude-relay.example.com/v1",
        "key_placeholder": "sk-ant-…",
        "models": [
            {"id": "claude-sonnet-4-20250514", "label": "Claude Sonnet 4"},
            {"id": "claude-3-7-sonnet-latest", "label": "Claude 3.7 Sonnet"},
            {"id": "claude-3-5-haiku-latest", "label": "Claude 3.5 Haiku"},
        ],
    },
    {
        "id": "ollama",
        "builtin_id": "",
        "category": "local",
        "badge": "OL",
        "name": "Ollama 本地模型",
        "desc": "本机 11434 端口 · 支持免密钥拉取已装模型",
        "protocol": "openai",
        "default_base_url": "http://127.0.0.1:11434/v1",
        "key_placeholder": "ollama（本地默认免密）",
        "default_api_key": "ollama",
        "models": [
            {"id": "qwen2.5:14b", "label": "Qwen 2.5 14B"},
            {"id": "deepseek-r1:14b", "label": "DeepSeek R1 14B"},
            {"id": "llama3.3:latest", "label": "Llama 3.3"},
        ],
    },
    {
        "id": "lmstudio",
        "builtin_id": "",
        "category": "local",
        "badge": "LM",
        "name": "LM Studio 本地服务",
        "desc": "本机 1234 端口 · OpenAI 兼容推理服务",
        "protocol": "openai",
        "default_base_url": "http://127.0.0.1:1234/v1",
        "key_placeholder": "lm-studio（本地默认免密）",
        "default_api_key": "lm-studio",
        "models": [
            {"id": "local-model", "label": "Local Loaded Model"},
        ],
    },
    {
        "id": "vllm",
        "builtin_id": "",
        "category": "local",
        "badge": "VL",
        "name": "vLLM / SGLang 私有推理",
        "desc": "私有 GPU 推理节点（默认 8000 端口）",
        "protocol": "openai",
        "default_base_url": "http://127.0.0.1:8000/v1",
        "key_placeholder": "EMPTY（或填写网关密钥）",
        "default_api_key": "EMPTY",
        "models": [
            {"id": "Qwen/Qwen2.5-72B-Instruct", "label": "Qwen2.5-72B-Instruct"},
        ],
    },
]
_PRESET_BY_ID: dict[str, dict[str, Any]] = {p["id"]: p for p in PROVIDER_PRESETS}


class AgentError(RuntimeError):
    """User-facing Side Agent configuration or runtime error."""


# ---------------------------------------------------------------------------
# Multi-Provider LLM API Configuration & Encrypted Key Vault
# ---------------------------------------------------------------------------


def _mask_secret(raw_key: str) -> str:
    if not raw_key:
        return ""
    return f"{raw_key[:4]}••••{raw_key[-4:]}" if len(raw_key) > 8 else "••••"


def _decrypt_safe(enc_val: str) -> str:
    if not enc_val:
        return ""
    try:
        return (decrypt(str(enc_val)) or "").strip()
    except Exception:  # noqa: BLE001
        return ""


def _load_provider_vault() -> dict[str, dict[str, str]]:
    raw = db.get_setting(SETTING_PROVIDER_VAULT, {})
    return dict(raw) if isinstance(raw, dict) else {}


def _provider_key(provider_id: str, entry: dict[str, Any], legacy_key: str) -> str:
    key = _decrypt_safe(str(entry.get("api_key") or ""))
    if not key and provider_id == "deepseek":
        return _decrypt_safe(legacy_key)
    return key


def _load_provider_api_key(provider_id: str) -> str:
    settings = db.get_settings({SETTING_PROVIDER_VAULT: {}, SETTING_API_KEY: ""})
    vault = settings[SETTING_PROVIDER_VAULT]
    entry = vault.get(provider_id) if isinstance(vault, dict) else None
    return _provider_key(provider_id, entry or {}, str(settings[SETTING_API_KEY] or ""))


def _is_user_custom_provider_id(provider_id: str) -> bool:
    return bool(_CUSTOM_PROVIDER_ID_RE.fullmatch(str(provider_id or "").strip()))


def _is_custom_provider_id(provider_id: str) -> bool:
    pid = str(provider_id or "").strip()
    return pid == "custom" or _is_user_custom_provider_id(pid)


def _derive_badge(name: str, protocol: str = "openai") -> str:
    clean = (name or "").strip()
    ascii_alnum = "".join(ch for ch in clean if ch.isascii() and ch.isalnum())
    if len(ascii_alnum) >= 2:
        return ascii_alnum[:2].upper()
    if clean:
        return clean[:1].upper()
    return "CC" if protocol == "anthropic" else "AI"


def _is_local_url(url: str) -> bool:
    host = (urlparse((url or "").strip()).hostname or "").lower()
    return host in ("127.0.0.1", "localhost", "::1")


def _all_provider_metas(vault: dict[str, Any] | None = None) -> dict[str, dict[str, Any]]:
    """Return built-in providers merged with all user-created custom compatible providers."""
    v = vault if isinstance(vault, dict) else _load_provider_vault()
    metas: dict[str, dict[str, Any]] = {}
    for pid, base_meta in AGENT_PROVIDERS.items():
        m = dict(base_meta)
        b_code, b_cat = _BUILTIN_BADGES.get(pid, ("AI", "official"))
        m["badge"] = m.get("badge") or b_code
        m["category"] = m.get("category") or b_cat
        m["preset_id"] = pid if pid in _PRESET_BY_ID else ""
        m["is_custom"] = pid == "custom"
        m["deletable"] = False
        if pid == "custom":
            entry = v.get("custom")
            if isinstance(entry, dict):
                custom_name = str(entry.get("name") or "").strip()[:48]
                if custom_name:
                    m["name"] = custom_name
                    m["badge"] = _derive_badge(custom_name, str(entry.get("protocol") or "openai"))
                proto = str(entry.get("protocol") or "").strip().lower()
                if proto in VALID_PROTOCOLS:
                    m["protocol"] = proto
                    if proto == "anthropic":
                        m["default_base_url"] = "https://api.anthropic.com/v1"
                        m["key_placeholder"] = "sk-ant-…"
        metas[pid] = m

    dynamic_entries: list[tuple[float, str, dict[str, Any]]] = []
    for pid, entry in v.items():
        if not _is_user_custom_provider_id(pid) or not isinstance(entry, dict):
            continue
        try:
            ts = float(entry.get("created_at") or 0.0)
        except (TypeError, ValueError):
            ts = 0.0
        dynamic_entries.append((ts, pid, entry))
    dynamic_entries.sort(key=lambda item: (item[0], item[1]))

    for _, pid, entry in dynamic_entries:
        preset_id = str(entry.get("preset_id") or "").strip()
        preset = _PRESET_BY_ID.get(preset_id)
        proto = str(entry.get("protocol") or (preset["protocol"] if preset else "openai")).strip().lower()
        if proto not in VALID_PROTOCOLS:
            proto = "openai"
        is_anth = proto == "anthropic"
        p_name = str(entry.get("name") or "").strip()[:48] or (preset["name"] if preset else "自定义兼容接口")
        raw_preset_models = entry.get("preset_models")
        if isinstance(raw_preset_models, list) and raw_preset_models:
            default_models = [
                {"id": str(m.get("id") or "").strip(), "label": str(m.get("label") or m.get("id") or "").strip()}
                for m in raw_preset_models
                if isinstance(m, dict) and str(m.get("id") or "").strip()
            ]
        elif preset and preset.get("models"):
            default_models = [dict(m) for m in preset["models"]]
        else:
            default_models = (
                [{"id": "claude-sonnet-4-20250514", "label": "Claude Sonnet 4 (示例)"}]
                if is_anth
                else [{"id": "gpt-4o-mini", "label": "gpt-4o-mini (示例)"}]
            )
        if preset and "default_base_url" in preset:
            default_url = str(preset.get("default_base_url") or "")
        else:
            default_url = "https://api.anthropic.com/v1" if is_anth else "https://api.openai.com/v1"
        cat = str(entry.get("category") or (preset["category"] if preset else "custom")).strip() or "custom"
        badge = str(entry.get("badge") or (preset["badge"] if preset else "")).strip() or _derive_badge(p_name, proto)
        metas[pid] = {
            "id": pid,
            "name": p_name,
            "badge": badge[:4],
            "category": cat,
            "preset_id": preset_id,
            "protocol": proto,
            "default_base_url": default_url,
            "base_url_placeholder": (preset.get("base_url_placeholder") if preset else "") or default_url,
            "key_placeholder": (
                (preset.get("key_placeholder") if preset else "")
                or ("sk-ant-…" if is_anth else "sk-…（本地 Ollama 可填 local）")
            ),
            "models": default_models,
            "is_custom": True,
            "deletable": True,
        }
    return metas


def _load_decrypted_api_key() -> str:
    vault = _load_provider_vault()
    all_metas = _all_provider_metas(vault)
    prov = str(db.get_setting(SETTING_PROVIDER, "deepseek") or "deepseek")
    if prov not in all_metas:
        prov = "deepseek"
    return _load_provider_api_key(prov)


def _provider_models_with_custom(
    provider_id: str,
    active_model: str,
    fetched_models: list[dict[str, str]] | None = None,
    *,
    meta: dict[str, Any] | None = None,
) -> list[dict[str, str]]:
    resolved_meta = meta or _all_provider_metas().get(provider_id) or AGENT_PROVIDERS["deepseek"]
    preset_map = {m["id"]: m["label"] for m in resolved_meta["models"]}
    models: list[dict[str, str]] = []
    seen: set[str] = set()
    for fm in fetched_models or []:
        mid = str((fm or {}).get("id") or "").strip()
        if not mid or mid in seen:
            continue
        seen.add(mid)
        lbl = preset_map.get(mid) or str(fm.get("label") or mid).strip() or mid
        models.append({"id": mid, "label": lbl})
    if not models:
        for m in resolved_meta["models"]:
            if m["id"] not in seen:
                seen.add(m["id"])
                models.append(dict(m))
    elif not _is_custom_provider_id(provider_id):
        for m in resolved_meta["models"]:
            if m["id"] not in seen:
                seen.add(m["id"])
                models.append(dict(m))
    if active_model and active_model not in seen:
        models.insert(0, {"id": active_model, "label": active_model})
    return models


def _active_provider(settings: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    raw_vault = settings[SETTING_PROVIDER_VAULT]
    vault = raw_vault if isinstance(raw_vault, dict) else {}
    all_metas = _all_provider_metas(vault)
    provider_id = str(settings[SETTING_PROVIDER] or "deepseek")
    if provider_id not in all_metas:
        provider_id = "deepseek"
    return provider_id, vault


def active_provider_base_url() -> str:
    """Resolve the redaction boundary without decrypting unrelated model credentials."""
    provider_id, vault = _active_provider(db.get_settings({SETTING_PROVIDER: "deepseek", SETTING_PROVIDER_VAULT: {}}))
    all_metas = _all_provider_metas(vault)
    entry = vault.get(provider_id) or {}
    return str(entry.get("base_url") or "").strip() or all_metas[provider_id]["default_base_url"]


def _read_agent_config() -> tuple[dict[str, Any], dict[str, str]]:
    settings = db.get_settings({
        SETTING_PROVIDER_VAULT: {}, SETTING_PROVIDER: "deepseek", SETTING_MODE: "confirm_account",
        SETTING_INPUT_MODE: "auto", SETTING_MODEL: "deepseek-chat", SETTING_API_KEY: "",
    })
    provider_id, vault = _active_provider(settings)
    all_metas = _all_provider_metas(vault)
    mode = str(settings[SETTING_MODE] or "confirm_account")
    if mode not in AGENT_MODES:
        mode = "confirm_account"
    input_mode = str(settings[SETTING_INPUT_MODE] or "auto")
    if input_mode not in AGENT_INPUT_MODES:
        input_mode = "auto"

    providers_out: list[dict[str, Any]] = []
    keys: dict[str, str] = {}
    for pid, meta in all_metas.items():
        v_entry = vault.get(pid) or {}
        p_key = _provider_key(pid, v_entry, str(settings[SETTING_API_KEY] or ""))
        keys[pid] = p_key
        custom_url = str(v_entry.get("base_url") or "").strip()
        eff_url = custom_url or meta["default_base_url"]
        raw_fetched = v_entry.get("fetched_models")
        fetched_list = raw_fetched if isinstance(raw_fetched, list) else []
        default_m = (
            str(fetched_list[0].get("id") or "")
            if fetched_list and isinstance(fetched_list[0], dict)
            else (meta["models"][0]["id"] if meta["models"] else "")
        )
        saved_m = str(v_entry.get("model") or "").strip()
        if pid == "deepseek" and not saved_m:
            legacy_m = str(settings[SETTING_MODEL] or "deepseek-chat")
            saved_m = legacy_m if legacy_m in DEEPSEEK_MODELS else "deepseek-chat"
        sel_m = saved_m or default_m
        merged_models = _provider_models_with_custom(pid, sel_m, fetched_list, meta=meta)
        from .agent_vision import model_vision_support

        for m_item in merged_models:
            m_item["supports_vision"] = model_vision_support(pid, m_item["id"])
        raw_lat = v_entry.get("last_latency_ms")
        last_latency_ms = int(raw_lat) if isinstance(raw_lat, (int, float)) and raw_lat >= 0 else None
        raw_ok = v_entry.get("last_test_ok")
        last_test_ok = bool(raw_ok) if isinstance(raw_ok, bool) else None
        raw_at = v_entry.get("last_test_at")
        last_test_at = float(raw_at) if isinstance(raw_at, (int, float)) and raw_at > 0 else None
        last_test_error = str(v_entry.get("last_test_error") or "").strip()[:200]
        is_local = _is_local_url(eff_url)
        is_configured = bool(p_key) or bool(custom_url) or bool(meta.get("deletable")) or is_local
        providers_out.append(
            {
                "id": pid,
                "name": meta["name"],
                "badge": meta.get("badge") or _derive_badge(meta["name"], meta["protocol"]),
                "category": meta.get("category") or ("local" if is_local else "official"),
                "preset_id": meta.get("preset_id") or "",
                "protocol": meta["protocol"],
                "is_custom": bool(meta.get("is_custom")),
                "deletable": bool(meta.get("deletable")),
                "is_local": is_local,
                "configured": is_configured,
                "default_base_url": meta["default_base_url"],
                "base_url_placeholder": meta.get("base_url_placeholder") or meta["default_base_url"],
                "custom_base_url": custom_url,
                "base_url": eff_url,
                "key_placeholder": meta["key_placeholder"],
                "has_api_key": bool(p_key),
                "masked_key": _mask_secret(p_key),
                "selected_model": sel_m,
                "fetched_count": len(fetched_list),
                "last_latency_ms": last_latency_ms,
                "last_test_ok": last_test_ok,
                "last_test_at": last_test_at,
                "last_test_error": last_test_error,
                "models": merged_models,
            }
        )

    active_entry = next(p for p in providers_out if p["id"] == provider_id)
    active_model = active_entry["selected_model"]
    active_label = next(
        (m["label"] for m in active_entry["models"] if m["id"] == active_model),
        active_model,
    )
    from .agent_vision import model_vision_support

    return {
        "provider": provider_id,
        "provider_name": active_entry["name"],
        "protocol": active_entry["protocol"],
        "is_custom": active_entry["is_custom"],
        "deletable": active_entry["deletable"],
        "base_url": active_entry["base_url"],
        "default_base_url": active_entry["default_base_url"],
        "custom_base_url": active_entry["custom_base_url"],
        "models": active_entry["models"],
        "has_api_key": active_entry["has_api_key"],
        "masked_key": active_entry["masked_key"],
        "model": active_model,
        "model_label": active_label,
        "supports_vision": model_vision_support(provider_id, active_model),
        "mode": mode,
        "input_mode": input_mode,
        "providers": providers_out,
        "presets": PROVIDER_PRESETS,
    }, keys


def get_agent_config() -> dict[str, Any]:
    public_config, _ = _read_agent_config()
    return public_config


def resolve_model_target(
    model_spec: str = "",
    *,
    provider_override: str = "",
    base_url_override: str = "",
    fallback_api_key: str = "",
) -> dict[str, str]:
    """Resolve `(provider, protocol, base_url, model, api_key, provider_name)` from spec or active config."""
    cfg, keys = _read_agent_config()
    known_ids = {p["id"] for p in cfg["providers"]}
    raw_spec = (model_spec or "").strip()
    prov_id = (provider_override or "").strip()
    mod_id = raw_spec

    if "::" in raw_spec and not prov_id:
        prefix, rest = raw_spec.split("::", 1)
        if prefix in known_ids and rest.strip():
            prov_id = prefix
            mod_id = rest.strip()

    if not prov_id:
        if mod_id:
            # Check if mod_id belongs to active provider first, otherwise match any configured provider
            active_ids = {m["id"] for m in cfg["models"]}
            if mod_id in active_ids:
                prov_id = cfg["provider"]
            else:
                matched_prov = ""
                for p in cfg["providers"]:
                    if any(m["id"] == mod_id for m in p["models"]):
                        if p["has_api_key"]:
                            matched_prov = p["id"]
                            break
                        if not matched_prov:
                            matched_prov = p["id"]
                prov_id = matched_prov or cfg["provider"]
        else:
            prov_id = cfg["provider"]

    if prov_id not in known_ids:
        prov_id = "deepseek"

    p_info = next(p for p in cfg["providers"] if p["id"] == prov_id)
    final_model = mod_id or p_info["selected_model"] or (p_info["models"][0]["id"] if p_info["models"] else "")
    final_base = (base_url_override or "").strip() or p_info["base_url"]
    final_key = (fallback_api_key or "").strip() if prov_id == cfg["provider"] and fallback_api_key else ""
    if not final_key:
        final_key = keys[prov_id]

    return {
        "provider": prov_id,
        "provider_name": p_info["name"],
        "protocol": p_info["protocol"],
        "base_url": final_base,
        "model": final_model,
        "api_key": final_key,
    }


def _disambiguate_provider_name(base_name: str, vault: dict[str, Any]) -> str:
    used_names = {
        str(m.get("name") or "").strip()
        for m in _all_provider_metas(vault).values()
    }
    clean = (base_name or "").strip()[:44] or "自定义兼容接口"
    if clean not in used_names:
        return clean
    seq = 2
    while f"{clean} {seq}" in used_names:
        seq += 1
    return f"{clean} {seq}"


@_vault_locked
def create_custom_provider(payload: dict[str, Any] | None = None) -> dict[str, Any]:
    """Create an additional user-defined OpenAI/Anthropic-compatible provider profile (Issue #71 & CC-Switch presets)."""
    body = payload if isinstance(payload, dict) else {}
    vault = _load_provider_vault()
    existing_customs = [pid for pid in vault if _is_user_custom_provider_id(pid) and isinstance(vault[pid], dict)]
    if len(existing_customs) >= _MAX_CUSTOM_PROVIDERS:
        raise ValueError(f"最多支持添加 {_MAX_CUSTOM_PROVIDERS} 个自定义兼容接口")

    preset_id = str(body.get("preset_id") or "").strip()
    preset = _PRESET_BY_ID.get(preset_id) if preset_id else None

    raw_name = str(body.get("name") or "").strip()[:48]
    if not raw_name:
        if preset:
            raw_name = _disambiguate_provider_name(preset["name"], vault)
        else:
            used_names = {
                str(m.get("name") or "").strip()
                for m in _all_provider_metas(vault).values()
            }
            seq = len(existing_customs) + 2
            while f"自定义兼容接口 {seq}" in used_names:
                seq += 1
            raw_name = f"自定义兼容接口 {seq}"

    proto = str(body.get("protocol") or (preset["protocol"] if preset else "openai")).strip().lower()
    if proto not in VALID_PROTOCOLS:
        raise ValueError(f"不支持的兼容协议：{proto}（仅支持 openai / anthropic）")

    if "base_url" in body and body["base_url"] is not None:
        b_url = str(body.get("base_url") or "").strip()
    elif preset:
        b_url = str(preset.get("default_base_url") or "").strip()
    else:
        b_url = ""
    if b_url and not b_url.startswith(("http://", "https://")):
        raise ValueError("接口地址 Base URL 必须以 http:// 或 https:// 开头")

    raw_model = str(body.get("model") or "").strip()
    if not raw_model and preset and preset.get("models"):
        raw_model = str(preset["models"][0].get("id") or "").strip()
    if len(raw_model) > 160:
        raise ValueError("模型名称过长")

    pid = f"custom_{uuid.uuid4().hex[:8]}"
    while pid in vault:
        pid = f"custom_{uuid.uuid4().hex[:8]}"

    entry: dict[str, Any] = {
        "is_custom": True,
        "name": raw_name,
        "protocol": proto,
        "base_url": b_url[:300],
        "api_key": "",
        "model": raw_model,
        "created_at": time.time(),
    }
    if preset:
        entry["preset_id"] = preset["id"]
        entry["category"] = preset["category"]
        entry["badge"] = preset["badge"]
        if preset.get("models"):
            entry["preset_models"] = [dict(m) for m in preset["models"]]

    raw_key = str(body.get("api_key") or "").strip()
    if not raw_key and preset and preset.get("default_api_key"):
        raw_key = str(preset["default_api_key"]).strip()
    if raw_key:
        entry["api_key"] = encrypt(raw_key) or ""

    vault[pid] = entry
    db.set_setting(SETTING_PROVIDER_VAULT, vault)
    if body.get("activate", True):
        db.set_setting(SETTING_PROVIDER, pid)

    cfg = get_agent_config()
    created_info = next(p for p in cfg["providers"] if p["id"] == pid)
    return {"id": pid, "provider": created_info, "config": cfg}


@_vault_locked
def duplicate_provider(provider_id: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    """Clone an existing built-in or custom provider channel into a new switchable entry."""
    body = payload if isinstance(payload, dict) else {}
    src_id = str(provider_id or "").strip()
    vault = _load_provider_vault()
    all_metas = _all_provider_metas(vault)
    if src_id not in all_metas:
        raise KeyError(f"模型服务商不存在：{src_id}")
    existing_customs = [pid for pid in vault if _is_user_custom_provider_id(pid) and isinstance(vault[pid], dict)]
    if len(existing_customs) >= _MAX_CUSTOM_PROVIDERS:
        raise ValueError(f"最多支持添加 {_MAX_CUSTOM_PROVIDERS} 个自定义兼容接口")

    src_meta = all_metas[src_id]
    src_entry = dict(vault.get(src_id) or {})
    raw_name = str(body.get("name") or "").strip()[:48] or _disambiguate_provider_name(f"{src_meta['name']} 副本", vault)

    pid = f"custom_{uuid.uuid4().hex[:8]}"
    while pid in vault:
        pid = f"custom_{uuid.uuid4().hex[:8]}"

    eff_url = str(src_entry.get("base_url") or "").strip() or src_meta["default_base_url"]
    copy_key = bool(body.get("copy_key", True))
    enc_key = ""
    if copy_key:
        raw_src_key = _load_provider_api_key(src_id)
        if raw_src_key:
            enc_key = encrypt(raw_src_key) or ""

    new_entry: dict[str, Any] = {
        "is_custom": True,
        "name": raw_name,
        "protocol": src_meta["protocol"],
        "base_url": eff_url[:300],
        "api_key": enc_key,
        "model": str(src_entry.get("model") or (src_meta["models"][0]["id"] if src_meta.get("models") else "")),
        "preset_id": str(src_meta.get("preset_id") or ""),
        "category": str(src_meta.get("category") or "custom"),
        "badge": str(src_meta.get("badge") or ""),
        "preset_models": [dict(m) for m in (src_meta.get("models") or [])],
        "created_at": time.time(),
    }
    if isinstance(src_entry.get("fetched_models"), list) and src_entry["fetched_models"]:
        new_entry["fetched_models"] = list(src_entry["fetched_models"])

    vault[pid] = new_entry
    db.set_setting(SETTING_PROVIDER_VAULT, vault)
    if body.get("activate", False):
        db.set_setting(SETTING_PROVIDER, pid)

    cfg = get_agent_config()
    created_info = next(p for p in cfg["providers"] if p["id"] == pid)
    return {"id": pid, "provider": created_info, "config": cfg}


@_vault_locked
def clear_provider_config(provider_id: str) -> dict[str, Any]:
    """Clear stored credentials, custom base_url, and telemetry on a built-in provider."""
    pid = str(provider_id or "").strip()
    vault = _load_provider_vault()
    all_metas = _all_provider_metas(vault)
    if pid not in all_metas:
        raise KeyError(f"模型服务商不存在：{pid}")
    if _is_user_custom_provider_id(pid):
        return delete_custom_provider(pid)

    vault.pop(pid, None)
    db.set_setting(SETTING_PROVIDER_VAULT, vault)
    if pid == "deepseek":
        db.set_setting(SETTING_API_KEY, "")

    active_pid = str(db.get_setting(SETTING_PROVIDER, "deepseek") or "deepseek")
    if active_pid == pid:
        cfg_next = get_agent_config()
        fallback_pid = next((p["id"] for p in cfg_next["providers"] if p["has_api_key"]), "deepseek")
        db.set_setting(SETTING_PROVIDER, fallback_pid)

    return {"cleared": pid, "config": get_agent_config()}


@_vault_locked
def delete_custom_provider(provider_id: str) -> dict[str, Any]:
    """Delete a user-created custom compatible provider profile."""
    pid = str(provider_id or "").strip()
    if not _is_user_custom_provider_id(pid):
        raise ValueError("内置模型服务商不支持删除，仅支持删除新增的自定义兼容接口")
    vault = _load_provider_vault()
    if pid not in vault:
        raise KeyError(f"自定义接口不存在：{pid}")

    vault.pop(pid, None)
    db.set_setting(SETTING_PROVIDER_VAULT, vault)

    active_pid = str(db.get_setting(SETTING_PROVIDER, "deepseek") or "deepseek")
    if active_pid == pid:
        cfg_next = get_agent_config()
        fallback_pid = next((p["id"] for p in cfg_next["providers"] if p["has_api_key"]), "deepseek")
        db.set_setting(SETTING_PROVIDER, fallback_pid)

    return {"deleted": pid, "config": get_agent_config()}


@_vault_locked
def update_agent_config(payload: dict[str, Any]) -> dict[str, Any]:
    vault = _load_provider_vault()
    all_metas = _all_provider_metas(vault)
    current_prov = str(db.get_setting(SETTING_PROVIDER, "deepseek") or "deepseek")
    if current_prov not in all_metas:
        current_prov = "deepseek"

    raw_model_in = str(payload.get("model") or "").strip()
    target_prov = str(payload.get("provider") or "").strip()
    if "::" in raw_model_in and not target_prov:
        pfx, rest = raw_model_in.split("::", 1)
        if pfx in all_metas and rest.strip():
            target_prov = pfx
            raw_model_in = rest.strip()

    if target_prov:
        if target_prov not in all_metas:
            raise ValueError(f"不支持的模型服务商：{target_prov}")
        current_prov = target_prov
        if payload.get("activate", True):
            db.set_setting(SETTING_PROVIDER, current_prov)

    entry = dict(vault.get(current_prov) or {})

    if _is_custom_provider_id(current_prov):
        if "name" in payload and payload["name"] is not None:
            clean_name = str(payload["name"]).strip()[:48]
            if clean_name:
                entry["name"] = clean_name
        if "protocol" in payload and payload["protocol"] is not None:
            proto = str(payload["protocol"]).strip().lower()
            if proto:
                if proto not in VALID_PROTOCOLS:
                    raise ValueError(f"不支持的兼容协议：{proto}（仅支持 openai / anthropic）")
                entry["protocol"] = proto

    if "base_url" in payload and payload["base_url"] is not None:
        b_url = str(payload["base_url"]).strip()
        default_u = all_metas[current_prov]["default_base_url"]
        if b_url and not b_url.startswith(("http://", "https://")):
            raise ValueError("接口地址 Base URL 必须以 http:// 或 https:// 开头")
        prev_url = str(entry.get("base_url") or "")
        if _is_user_custom_provider_id(current_prov):
            entry["base_url"] = b_url[:300]
        else:
            entry["base_url"] = "" if b_url == default_u else b_url[:300]
        if entry["base_url"] != prev_url:
            for k in ("last_latency_ms", "last_test_ok", "last_test_at", "last_test_error"):
                entry.pop(k, None)

    if "api_key" in payload and payload["api_key"] is not None:
        key_val = str(payload["api_key"]).strip()
        if key_val == "__CLEAR__":
            entry["api_key"] = ""
            if current_prov == "deepseek":
                db.set_setting(SETTING_API_KEY, "")
        elif key_val:
            if key_val != _provider_key(current_prov, entry, ""):
                for k in _TELEMETRY_KEYS:
                    entry.pop(k, None)
            enc_key = encrypt(key_val) or ""
            entry["api_key"] = enc_key
            if current_prov == "deepseek":
                db.set_setting(SETTING_API_KEY, enc_key)

    if raw_model_in:
        if len(raw_model_in) > 160:
            raise ValueError("模型名称过长")
        entry["model"] = raw_model_in
        if current_prov == "deepseek" and raw_model_in in DEEPSEEK_MODELS:
            db.set_setting(SETTING_MODEL, raw_model_in)

    vault[current_prov] = entry
    db.set_setting(SETTING_PROVIDER_VAULT, vault)

    if "mode" in payload and payload["mode"]:
        mode = str(payload["mode"]).strip()
        if mode not in AGENT_MODES:
            raise ValueError(f"不支持的执行确认模式：{mode}")
        db.set_setting(SETTING_MODE, mode)
    if "input_mode" in payload and payload["input_mode"]:
        input_mode = str(payload["input_mode"]).strip().lower()
        if input_mode not in AGENT_INPUT_MODES:
            raise ValueError(f"不支持的操控模式：{input_mode}")
        db.set_setting(SETTING_INPUT_MODE, input_mode)
    return get_agent_config()


def _should_trust_env(base_url: str) -> bool:
    return not _is_local_url(base_url)


def _openai_chat_url(base_url: str) -> str:
    b = (base_url or DEEPSEEK_BASE_URL).strip().rstrip("/")
    if b.endswith("/chat/completions"):
        return b
    return f"{b}/chat/completions"


def _candidate_openai_chat_urls(base_url: str) -> list[str]:
    b = (base_url or DEEPSEEK_BASE_URL).strip().rstrip("/")
    primary = _openai_chat_url(b)
    urls = [primary]
    if not b.endswith(("/chat/completions", "/v1", "/v2", "/v3", "/v4", "/openai", "/v1beta")):
        fallback = f"{b}/v1/chat/completions"
        if fallback not in urls:
            urls.append(fallback)
    return urls


def _anthropic_messages_url(base_url: str) -> str:
    b = (base_url or "https://api.anthropic.com/v1").strip().rstrip("/")
    if b.endswith("/messages"):
        return b
    if b.endswith("/v1"):
        return f"{b}/messages"
    return f"{b}/v1/messages"


def _candidate_models_urls(base_url: str) -> list[str]:
    b = (base_url or "").strip().rstrip("/")
    for suffix in ("/chat/completions", "/messages", "/completions"):
        if b.endswith(suffix):
            b = b[: -len(suffix)].rstrip("/")
    if b.endswith("/models"):
        return [b]
    urls = [f"{b}/models"]
    if not b.endswith(("/v1", "/v3", "/openai", "/v1beta")):
        urls.append(f"{b}/v1/models")
    if any(h in b.lower() for h in ("//127.0.0.1", "//localhost", "//[::1]")):
        origin = re.sub(r"/v1$", "", b)
        tag_url = f"{origin}/api/tags"
        if tag_url not in urls:
            urls.append(tag_url)
    return urls


def _extract_models_from_payload(payload: Any, *, strip_models_prefix: bool = False) -> list[dict[str, str]]:
    raw_items: list[Any] = []
    if isinstance(payload, list):
        raw_items = payload
    elif isinstance(payload, dict):
        if isinstance(payload.get("data"), list):
            raw_items = payload["data"]
        elif isinstance(payload.get("models"), list):
            raw_items = payload["models"]
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in raw_items:
        if isinstance(item, str):
            mid = item.strip()
            label = mid
        elif isinstance(item, dict):
            mid = str(item.get("id") or item.get("model") or item.get("name") or "").strip()
            label = str(item.get("display_name") or item.get("displayName") or item.get("name") or mid).strip()
        else:
            continue
        if strip_models_prefix and mid.startswith("models/"):
            mid = mid[len("models/") :]
        if not mid or mid in seen or len(mid) > 160:
            continue
        seen.add(mid)
        if label == f"models/{mid}":
            label = mid
        out.append({"id": mid, "label": label or mid})
        if len(out) >= 300:
            break
    return out


def _url_origin_key(raw_url: str) -> tuple[str, str, int] | None:
    parsed = urlsplit((raw_url or "").strip())
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if scheme not in ("http", "https") or not host:
        return None
    port = parsed.port or (443 if scheme == "https" else 80)
    return (scheme, host, int(port))


def _guard_stored_key_origin(
    *,
    provider_id: str,
    base_url_override: str,
    api_key_override: str,
    stored_key: str,
) -> None:
    """Never send a stored provider API key to a caller-supplied base_url on a different origin."""
    override_url = (base_url_override or "").strip()
    if not override_url or (api_key_override or "").strip() or not stored_key:
        return
    saved_base = resolve_model_target("", provider_override=provider_id)["base_url"]
    ov_origin = _url_origin_key(override_url)
    saved_origin = _url_origin_key(saved_base)
    if ov_origin is None or saved_origin is None or ov_origin != saved_origin:
        raise AgentError(
            "修改接口地址（Base URL）时必须同时显式填写 API Key，已拒绝将已保存的密钥发送到其他域名"
        )


def fetch_provider_models(
    *,
    provider_override: str = "",
    base_url_override: str = "",
    api_key_override: str = "",
    protocol_override: str = "",
) -> dict[str, Any]:
    target = resolve_model_target(
        "",
        provider_override=provider_override,
        base_url_override=base_url_override,
    )
    prov_id = target["provider"]
    prov_name = target["provider_name"]
    proto = str(protocol_override or "").strip().lower()
    effective_proto = proto if proto in VALID_PROTOCOLS else target["protocol"]
    base_url = (base_url_override or "").strip() or target["base_url"]
    if not base_url or not base_url.startswith(("http://", "https://")):
        raise AgentError("请先填写以 http:// 或 https:// 开头的接口地址（Base URL）")

    _guard_stored_key_origin(
        provider_id=prov_id,
        base_url_override=base_url_override,
        api_key_override=api_key_override,
        stored_key=str(target["api_key"] or ""),
    )
    key = (api_key_override or "").strip() or target["api_key"]
    headers: dict[str, str] = {"Accept": "application/json"}
    if key:
        if effective_proto == "anthropic":
            headers["x-api-key"] = key
            headers["anthropic-version"] = "2023-06-01"
        else:
            headers["Authorization"] = f"Bearer {key}"
    if prov_id == "openrouter":
        headers["X-Title"] = "Moltskin Studio"

    candidates = _candidate_models_urls(base_url)
    last_err = ""
    models: list[dict[str, str]] = []
    matched_url = ""

    try:
        with httpx.Client(timeout=15.0, follow_redirects=False, trust_env=_should_trust_env(base_url)) as client:
            for url in candidates:
                resp = client.get(url, headers=headers)
                if resp.status_code in (401, 403):
                    if not key:
                        raise AgentError(f"该接口需要填写有效的 {prov_name} API Key 后才能拉取模型列表")
                    raise AgentError(f"{prov_name} 鉴权失败（HTTP {resp.status_code}），请检查 API Key 是否正确")
                if resp.status_code >= 400:
                    last_err = f"HTTP {resp.status_code} ({url})"
                    continue
                try:
                    data = resp.json()
                except ValueError:
                    last_err = f"返回内容非 JSON ({url})"
                    continue
                models = _extract_models_from_payload(
                    data,
                    strip_models_prefix=(effective_proto == "openai"),
                )
                if models:
                    matched_url = url
                    break
    except httpx.HTTPError as exc:
        raise AgentError(f"连接接口地址失败：{exc}") from exc

    if not models:
        detail = f"（{last_err}）" if last_err else ""
        raise AgentError(f"未从该接口地址获取到可用模型列表{detail}")

    # Persist fetched models (and base_url / api_key if supplied) into provider vault.
    # If a bare host URL succeeded via `/v1/models` or Ollama `/api/tags`, normalize to `<origin>/v1`
    # so subsequent OpenAI-compatible `/chat/completions` calls hit the working endpoint directly.
    with _VAULT_LOCK:
        _persist_fetched_models(
            prov_id,
            models,
            matched_url=matched_url,
            effective_proto=effective_proto,
            proto_override=proto,
            base_url_override=base_url_override,
            api_key_override=api_key_override,
        )

    return {
        "provider": prov_id,
        "provider_name": prov_name,
        "count": len(models),
        "models": models,
        "config": get_agent_config(),
    }


_NON_CHAT_MODEL_TOKENS = (
    "embed", "whisper", "tts", "dall-e", "dalle", "moderation", "rerank", "audio",
    "transcribe", "image-gen", "gpt-image", "codex", "realtime", "babbage", "davinci", "search-preview",
)


def _pick_default_chat_model(model_ids: list[str]) -> str:
    """Choose the first general chat model, skipping embedding / audio / image / code-review helpers."""
    for mid in model_ids:
        low = str(mid or "").lower()
        if low and not any(tok in low for tok in _NON_CHAT_MODEL_TOKENS):
            return str(mid)
    return str(model_ids[0]) if model_ids else ""


def _persist_fetched_models(
    prov_id: str,
    models: list[dict[str, str]],
    *,
    matched_url: str,
    effective_proto: str,
    proto_override: str,
    base_url_override: str,
    api_key_override: str,
) -> None:
    proto = proto_override
    vault = _load_provider_vault()
    all_metas = _all_provider_metas(vault)
    if prov_id not in all_metas:
        return
    entry = dict(vault.get(prov_id) or {})
    if _is_custom_provider_id(prov_id) and proto in VALID_PROTOCOLS:
        entry["protocol"] = proto
    default_u = all_metas[prov_id]["default_base_url"]
    effective_base = (base_url_override or "").strip() or str(entry.get("base_url") or "").strip()
    if effective_base and effective_proto == "openai":
        stripped = effective_base.rstrip("/")
        if matched_url.endswith("/v1/models") and not stripped.endswith(("/v1", "/v3", "/openai", "/chat/completions")):
            effective_base = f"{stripped}/v1"
        elif matched_url.endswith("/api/tags") and not stripped.endswith(("/v1", "/chat/completions")):
            effective_base = f"{re.sub(r'/api/tags$', '', stripped)}/v1"
    if effective_base:
        if _is_user_custom_provider_id(prov_id):
            entry["base_url"] = effective_base[:300]
        else:
            entry["base_url"] = "" if effective_base == default_u else effective_base[:300]
    if api_key_override and api_key_override.strip():
        enc_key = encrypt(api_key_override.strip()) or ""
        entry["api_key"] = enc_key
        if prov_id == "deepseek":
            db.set_setting(SETTING_API_KEY, enc_key)
    entry["fetched_models"] = models
    cur_model = str(entry.get("model") or "").strip()
    fetched_ids = [m["id"] for m in models]
    if not cur_model or cur_model not in fetched_ids:
        entry["model"] = _pick_default_chat_model(fetched_ids)
    vault[prov_id] = entry
    db.set_setting(SETTING_PROVIDER_VAULT, vault)


def transcribe_audio_base64(
    audio_b64: str,
    *,
    mime_type: str = "audio/webm",
    lang: str = "zh",
) -> dict[str, Any]:
    import base64

    raw_b64 = (audio_b64 or "").strip()
    if "," in raw_b64 and raw_b64.startswith("data:"):
        raw_b64 = raw_b64.split(",", 1)[1]
    if not raw_b64:
        raise AgentError("未接收到录音数据")
    try:
        audio_bytes = base64.b64decode(raw_b64)
    except Exception as exc:  # noqa: BLE001
        raise AgentError("录音数据解码失败") from exc
    if len(audio_bytes) < 200:
        raise AgentError("录音时间太短，请按住或点击麦克风说话后再停止")

    cfg = get_agent_config()
    local_only = bool(db.get_setting("agent_local_only", False))
    candidates: list[dict[str, Any]] = []
    # Prefer openai / custom / openrouter / active provider if key exists
    order = ["openai", "custom", cfg["provider"]]
    seen_p: set[str] = set()
    for pid in order + [p["id"] for p in cfg["providers"]]:
        if pid in seen_p:
            continue
        seen_p.add(pid)
        p_info = next((p for p in cfg["providers"] if p["id"] == pid), None)
        if not p_info or p_info.get("protocol") == "anthropic":
            continue
        if local_only and not _is_local_url(str(p_info.get("base_url") or "")):
            continue
        if not local_only and not p_info.get("has_api_key"):
            continue
        key = _load_provider_api_key(pid)
        if key or (local_only and _is_local_url(str(p_info.get("base_url") or ""))):
            candidates.append({"id": pid, "name": p_info["name"], "base_url": p_info["base_url"], "key": key or "local"})
    if local_only and not candidates:
        raise AgentError("已开启「仅本地模型（禁止上云）」模式，当前未配置本地 Whisper 语音转写服务")

    ext = "mp4" if "mp4" in mime_type else ("ogg" if "ogg" in mime_type else ("wav" if "wav" in mime_type else "webm"))
    short_lang = (lang or "zh").split("-")[0].lower()

    last_err = ""
    for cand in candidates:
        b = cand["base_url"].strip().rstrip("/")
        for sfx in ("/chat/completions", "/completions"):
            if b.endswith(sfx):
                b = b[: -len(sfx)].rstrip("/")
        url = f"{b}/audio/transcriptions" if b.endswith(("/v1", "/v3", "/openai")) else f"{b}/v1/audio/transcriptions"
        try:
            with httpx.Client(timeout=25.0, trust_env=_should_trust_env(url)) as client:
                resp = client.post(
                    url,
                    headers={"Authorization": f"Bearer {cand['key']}"},
                    data={"model": "whisper-1", "language": short_lang},
                    files={"file": (f"voice.{ext}", audio_bytes, mime_type or "audio/webm")},
                )
            if resp.status_code < 400:
                body = resp.json()
                txt = str(body.get("text") or "").strip()
                if txt:
                    return {"text": txt, "provider": cand["id"]}
            else:
                last_err = f"{cand['name']} HTTP {resp.status_code}"
        except Exception as exc:  # noqa: BLE001
            last_err = str(exc)

    raise AgentError(
        "当前浏览器内核未启用系统语音识别，且已配置的模型接口不支持 Whisper 语音转写"
        + (f"（{last_err}）" if last_err else "（可在 OpenAI 或兼容中转接口中配置支持 whisper-1 的密钥，或使用 Chrome / Safari 打开控制台进行免密钥实时听写）")
    )


def _persist_provider_test_telemetry(
    provider_id: str,
    *,
    ok: bool,
    latency_ms: int | None = None,
    error: str = "",
) -> None:
    pid = str(provider_id or "").strip()
    if not pid:
        return
    with _VAULT_LOCK:
        vault = _load_provider_vault()
        all_metas = _all_provider_metas(vault)
        if pid not in all_metas:
            return
        entry = dict(vault.get(pid) or {})
        entry["last_test_ok"] = bool(ok)
        entry["last_test_at"] = time.time()
        entry["last_test_error"] = (error or "").strip()[:200] if not ok else ""
        if latency_ms is not None:
            entry["last_latency_ms"] = max(0, int(latency_ms))
        elif not ok:
            entry.pop("last_latency_ms", None)
        vault[pid] = entry
        db.set_setting(SETTING_PROVIDER_VAULT, vault)


def test_deepseek_connection(
    api_key_override: str = "",
    model_override: str = "",
    provider_override: str = "",
    base_url_override: str = "",
    protocol_override: str = "",
    *,
    include_config: bool = True,
) -> dict[str, Any]:
    target = resolve_model_target(
        model_override,
        provider_override=provider_override,
        base_url_override=base_url_override,
    )
    prov_id = target["provider"]
    proto = str(protocol_override or "").strip().lower()
    effective_proto = proto if proto in VALID_PROTOCOLS else target["protocol"]

    # Only record card telemetry when testing the *saved* line (not unsaved editor overrides).
    base_ov = (base_url_override or "").strip().rstrip("/")
    saved_base = (
        resolve_model_target("", provider_override=prov_id)["base_url"].strip().rstrip("/")
        if base_ov
        else base_ov
    )
    pristine = (
        not (api_key_override or "").strip()
        and (not base_ov or base_ov == saved_base)
        and (not proto or proto == target["protocol"])
    )
    def _record(pid: str, **kw: Any) -> None:
        if pristine:
            _persist_provider_test_telemetry(pid, **kw)
    _guard_stored_key_origin(
        provider_id=prov_id,
        base_url_override=base_url_override,
        api_key_override=api_key_override,
        stored_key=str(target["api_key"] or ""),
    )
    key = api_key_override.strip() or target["api_key"]
    if not key and _is_local_url(target["base_url"]):
        key = "local"
    prov_name = target["provider_name"]
    if not key:
        raise AgentError(f"请先填写 {prov_name} API Key")
    model = target["model"]
    if not model:
        raise AgentError("请先选择或填写模型名称")
    if not target["base_url"] or not target["base_url"].startswith(("http://", "https://")):
        raise AgentError("请先填写以 http:// 或 https:// 开头的接口地址（Base URL）")

    t0 = time.monotonic()
    resp = None
    try:
        with httpx.Client(timeout=20.0, trust_env=_should_trust_env(target["base_url"])) as client:
            if effective_proto == "anthropic":
                resp = client.post(
                    _anthropic_messages_url(target["base_url"]),
                    headers={
                        "x-api-key": key,
                        "anthropic-version": "2023-06-01",
                        "content-type": "application/json",
                    },
                    json={
                        "model": model,
                        "max_tokens": 8,
                        "messages": [{"role": "user", "content": "ping"}],
                    },
                )
            else:
                hdrs = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}
                if target["provider"] == "openrouter":
                    hdrs["X-Title"] = "Moltskin Studio"
                chat_urls = _candidate_openai_chat_urls(target["base_url"])
                for idx, chat_url in enumerate(chat_urls):
                    resp = client.post(
                        chat_url,
                        headers=hdrs,
                        json={
                            "model": model,
                            "messages": [{"role": "user", "content": "ping"}],
                            "max_tokens": 8,
                            "stream": False,
                        },
                    )
                    has_next = idx + 1 < len(chat_urls)
                    ctype = (resp.headers.get("content-type") or "").lower()
                    is_html = "text/html" in ctype or resp.text.lstrip().lower().startswith(("<!doctype", "<html"))
                    if has_next and (resp.status_code in (404, 405) or is_html):
                        continue
                    break
    except httpx.HTTPError as exc:
        msg = f"连接 {prov_name} 接口失败：{exc}"
        _record(prov_id, ok=False, error=msg)
        raise AgentError(msg) from exc

    assert resp is not None
    latency_ms = round((time.monotonic() - t0) * 1000)
    if resp.status_code >= 400:
        try:
            body_err = resp.json()
            err_obj = body_err.get("error")
            detail = err_obj.get("message") if isinstance(err_obj, dict) else (str(err_obj) if err_obj else resp.text[:200])
        except Exception:  # noqa: BLE001
            detail = resp.text[:200]
        msg = f"{prov_name} 接口返回 HTTP {resp.status_code}：{detail}"
        _record(prov_id, ok=False, latency_ms=latency_ms, error=msg)
        raise AgentError(msg)

    try:
        body = resp.json()
    except Exception as exc:  # noqa: BLE001
        snippet = resp.text.strip()[:160]
        msg = f"{prov_name} 接口返回了非 JSON 响应（请检查 Base URL 是否缺少 /v1）：{snippet}"
        _record(prov_id, ok=False, latency_ms=latency_ms, error=msg)
        raise AgentError(msg) from exc

    if not isinstance(body, dict):
        msg = f"{prov_name} 接口返回了非对象 JSON 响应，请检查 Base URL 是否正确"
        _record(prov_id, ok=False, latency_ms=latency_ms, error=msg)
        raise AgentError(msg)
    err_obj = body.get("error")
    if err_obj:
        detail = err_obj.get("message") if isinstance(err_obj, dict) else str(err_obj)
        msg = f"{prov_name} 接口返回错误：{detail}"
        _record(prov_id, ok=False, latency_ms=latency_ms, error=msg)
        raise AgentError(msg)
    if effective_proto == "anthropic":
        if not isinstance(body.get("content"), list):
            msg = f"{prov_name} 接口响应缺少 content 字段，请检查 Anthropic 接口地址与模型名"
            _record(prov_id, ok=False, latency_ms=latency_ms, error=msg)
            raise AgentError(msg)
    else:
        if not isinstance(body.get("choices"), list) or not body["choices"]:
            msg_hint = str(body.get("msg") or body.get("message") or "").strip()
            extra = f"（{msg_hint}）" if msg_hint else "（响应缺少 choices 字段，请检查 Base URL 是否正确）"
            msg = f"{prov_name} 接口未返回标准对话结果{extra}"
            _record(prov_id, ok=False, latency_ms=latency_ms, error=msg)
            raise AgentError(msg)

    _record(prov_id, ok=True, latency_ms=latency_ms)
    res: dict[str, Any] = {
        "ok": True,
        "provider": prov_id,
        "provider_name": prov_name,
        "model": body.get("model", model),
        "latency_ms": latency_ms,
        "telemetry_saved": pristine,
    }
    if include_config:
        res["config"] = get_agent_config()
    return res


def speedtest_providers(provider_ids: list[str] | None = None, *, max_workers: int = 6) -> dict[str, Any]:
    """Concurrently ping every usable provider line and persist latency telemetry for each card."""
    wanted = {str(x).strip() for x in (provider_ids or []) if str(x).strip()}
    cfg = get_agent_config()
    targets = [
        p for p in cfg["providers"]
        if (p.get("has_api_key") or p.get("is_local")) and (not wanted or p["id"] in wanted)
    ]

    def _one(p: dict[str, Any]) -> dict[str, Any]:
        try:
            r = test_deepseek_connection(provider_override=p["id"], include_config=False)
            return {"provider": p["id"], "name": p["name"], "ok": True, "latency_ms": r["latency_ms"], "error": ""}
        except Exception as exc:  # noqa: BLE001
            return {"provider": p["id"], "name": p["name"], "ok": False, "latency_ms": None, "error": str(exc)[:200]}

    results: list[dict[str, Any]] = []
    if targets:
        with ThreadPoolExecutor(max_workers=max(1, min(max_workers, len(targets)))) as pool:
            results = list(pool.map(_one, targets))
    return {
        "results": results,
        "total": len(results),
        "ok_count": sum(1 for r in results if r["ok"]),
        "config": get_agent_config(),
    }


# ---------------------------------------------------------------------------
# Smart paste: detect API key / Base URL / protocol from free-form text
# ---------------------------------------------------------------------------

_PASTE_URL_RE = re.compile(r"https?://[^\s'\"<>，。；、）)\]`]+", re.I)
_PASTE_KEY_RES = (
    re.compile(r"(?<![A-Za-z0-9])(sk-ant-[A-Za-z0-9_\-]{16,})"),
    re.compile(r"(?<![A-Za-z0-9])(sk-or-v1-[A-Za-z0-9]{16,})"),
    re.compile(r"(?<![A-Za-z0-9])(sk-proj-[A-Za-z0-9_\-]{16,})"),
    re.compile(r"(?<![A-Za-z0-9])(sk-[A-Za-z0-9_\-]{16,})"),
    re.compile(r"(?<![A-Za-z0-9])(AIza[0-9A-Za-z_\-]{30,})"),
    re.compile(r"(?<![A-Za-z0-9])(xai-[A-Za-z0-9]{16,})"),
)
_PASTE_LABELED_KEY_RE = re.compile(
    r"(?:api[_\s-]?key|apikey|auth[_\s-]?token|token|secret|密钥|令牌|key)\s*[:=：]\s*[\"']?([A-Za-z0-9_\-.]{16,})",
    re.I,
)
_HOST_PRESET_MAP: tuple[tuple[str, str], ...] = (
    ("api.deepseek.com", "deepseek"),
    ("api.openai.com", "openai"),
    ("api.anthropic.com", "anthropic"),
    ("generativelanguage.googleapis.com", "gemini"),
    ("dashscope.aliyuncs.com", "qwen"),
    ("volces.com", "volcengine"),
    ("api.moonshot.cn", "moonshot"),
    ("openrouter.ai", "openrouter"),
    ("bigmodel.cn", "zhipu"),
    ("api.x.ai", "xai"),
    ("siliconflow.cn", "siliconflow"),
    ("aihubmix.com", "aihubmix"),
    ("302.ai", "302ai"),
)
_LOCAL_PORT_PRESETS = {11434: "ollama", 1234: "lmstudio", 8000: "vllm"}
_KEY_PREFIX_PRESETS = (("sk-ant-", "anthropic"), ("sk-or-v1-", "openrouter"), ("AIza", "gemini"), ("xai-", "xai"), ("sk-proj-", "openai"))


def _normalize_pasted_base_url(raw: str) -> str:
    url = (raw or "").strip().rstrip("/.,;")
    for suffix in ("/chat/completions", "/completions", "/messages", "/models"):
        if url.lower().endswith(suffix):
            url = url[: -len(suffix)].rstrip("/")
    return url[:300]


def _mask_for_preview(key: str) -> str:
    return _mask_secret(key) if key else ""


def parse_provider_paste(text: str) -> dict[str, Any]:
    """Detect API key, Base URL, protocol and the best matching preset from pasted free-form text."""
    raw = str(text or "")[:8000]
    urls = [_normalize_pasted_base_url(u) for u in _PASTE_URL_RE.findall(raw)]
    base_url = next((u for u in urls if u), "")
    scrubbed = _PASTE_URL_RE.sub(" ", raw)

    api_key = ""
    for rx in _PASTE_KEY_RES:
        m = rx.search(scrubbed)
        if m:
            api_key = m.group(1)
            break
    if not api_key:
        m = _PASTE_LABELED_KEY_RE.search(scrubbed)
        if m:
            api_key = m.group(1)

    host = ""
    port: int | None = None
    path = ""
    if base_url:
        try:
            parts = urlsplit(base_url)
            host = (parts.hostname or "").lower()
            port = parts.port
            path = (parts.path or "").lower()
        except ValueError:
            host = ""
    is_local = _is_local_url(base_url) if base_url else False

    preset_id = ""
    if host:
        for suffix, pid in _HOST_PRESET_MAP:
            if host == suffix or host.endswith("." + suffix):
                preset_id = pid
                break
        if not preset_id and is_local and port in _LOCAL_PORT_PRESETS:
            preset_id = _LOCAL_PORT_PRESETS[port]
    if not preset_id and not base_url and api_key:
        for prefix, pid in _KEY_PREFIX_PRESETS:
            if api_key.startswith(prefix):
                preset_id = pid
                break

    preset = _PRESET_BY_ID.get(preset_id)
    low = raw.lower()
    if preset:
        protocol = preset["protocol"]
    elif api_key.startswith("sk-ant-") or "anthropic" in low or "/anthropic" in path or "claude" in host:
        protocol = "anthropic"
    else:
        protocol = "openai"
    if not preset_id and (base_url or api_key):
        preset_id = "anthropic_relay" if protocol == "anthropic" else "openai_relay"
        preset = _PRESET_BY_ID.get(preset_id)

    builtin_id = str((preset or {}).get("builtin_id") or "")
    return {
        "api_key": api_key,
        "masked_key": _mask_for_preview(api_key),
        "base_url": base_url,
        "host": host,
        "protocol": protocol,
        "preset_id": preset_id,
        "preset_name": (preset or {}).get("name", ""),
        "builtin_id": builtin_id,
        "is_local": is_local,
        "is_generic_relay": preset_id in ("openai_relay", "anthropic_relay"),
    }


def quick_import_provider(text: str, *, activate: bool | None = None, fetch_models: bool = True) -> dict[str, Any]:
    """Create (or fill) a provider line from pasted text, then best-effort pull its model list."""
    info = parse_provider_paste(text)
    if not info["api_key"] and not info["is_local"]:
        raise ValueError("未识别到 API Key，请粘贴形如 sk-xxxx 的密钥（本地 Ollama / LM Studio 可只填接口地址）")
    if info["is_generic_relay"] and not info["base_url"]:
        raise ValueError("仅凭该密钥无法判断服务商，请同时粘贴接口地址（Base URL，如 https://api.example.com/v1）")

    cfg = get_agent_config()
    usable = [p for p in cfg["providers"] if p.get("has_api_key") or p.get("is_local")]
    should_activate = bool(activate) if activate is not None else not usable

    pid = ""
    created = False
    builtin = info["builtin_id"]
    if builtin and builtin in AGENT_PROVIDERS:
        bp = next((p for p in cfg["providers"] if p["id"] == builtin), None)
        if bp is not None and not bp.get("has_api_key"):
            payload: dict[str, Any] = {"provider": builtin, "activate": should_activate}
            if info["api_key"]:
                payload["api_key"] = info["api_key"]
            if info["base_url"] and info["base_url"].rstrip("/") != str(bp["default_base_url"]).rstrip("/"):
                payload["base_url"] = info["base_url"]
            update_agent_config(payload)
            pid = builtin

    if not pid:
        preset = _PRESET_BY_ID.get(info["preset_id"]) or {}
        name = info["host"] if info["is_generic_relay"] and info["host"] else ""
        res = create_custom_provider(
            {
                "preset_id": info["preset_id"],
                "name": name,
                "protocol": info["protocol"],
                "base_url": info["base_url"] or str(preset.get("default_base_url") or ""),
                "api_key": info["api_key"],
                "activate": should_activate,
            }
        )
        pid = res["id"]
        created = True

    fetched_count = 0
    fetch_error = ""
    if fetch_models:
        try:
            fetched_count = int(fetch_provider_models(provider_override=pid)["count"])
        except Exception as exc:  # noqa: BLE001
            fetch_error = str(exc)[:200]

    final_cfg = get_agent_config()
    prov_info = next(p for p in final_cfg["providers"] if p["id"] == pid)
    detected = {k: v for k, v in info.items() if k != "api_key"}
    return {
        "id": pid,
        "created": created,
        "activated": final_cfg["provider"] == pid,
        "detected": detected,
        "fetched_count": fetched_count,
        "fetch_error": fetch_error,
        "provider": prov_info,
        "config": final_cfg,
    }


# ---------------------------------------------------------------------------
# Per-Window Persistent Memory Bank (`agent_window_memories`)
# ---------------------------------------------------------------------------


