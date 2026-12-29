"""OpenAI-compatible and Anthropic Messages streaming clients with transient overload retry."""

from __future__ import annotations

import json
import re
import threading
from typing import Any, Iterator
import uuid

import httpx

from .agent_providers import (
    AgentError,
    _anthropic_messages_url,
    _candidate_openai_chat_urls,
    _should_trust_env,
    resolve_model_target,
)
from .agent_tools.common import _hook
from .agent_tools_schema import get_active_agent_tools
from .agent_usage import _estimate_tokens, record_token_usage

def _to_anthropic_user_blocks(raw_content: Any) -> list[dict[str, Any]]:
    if isinstance(raw_content, list):
        blocks: list[dict[str, Any]] = []
        for item in raw_content:
            if not isinstance(item, dict):
                continue
            itype = item.get("type")
            if itype == "text":
                txt = str(item.get("text") or "")
                if txt:
                    blocks.append({"type": "text", "text": txt})
            elif itype == "image" and isinstance(item.get("source"), dict):
                blocks.append({"type": "image", "source": dict(item["source"])})
            elif itype == "image_url" and isinstance(item.get("image_url"), dict):
                url = str(item["image_url"].get("url") or "")
                if url.startswith("data:") and ";base64," in url:
                    header, b64_data = url.split(";base64,", 1)
                    media_type = header[5:].strip() or "image/jpeg"
                    if b64_data:
                        blocks.append(
                            {
                                "type": "image",
                                "source": {
                                    "type": "base64",
                                    "media_type": media_type,
                                    "data": b64_data,
                                },
                            }
                        )
        if blocks:
            return blocks
        return [{"type": "text", "text": " "}]
    return [{"type": "text", "text": str(raw_content or " ")}]


def _build_anthropic_request_payload(messages: list[dict[str, Any]], model: str) -> dict[str, Any]:
    sys_parts: list[str] = []
    conv: list[dict[str, Any]] = []
    for msg in messages:
        role = msg.get("role")
        if role == "system":
            if msg.get("content"):
                sys_parts.append(str(msg["content"]))
            continue
        if role == "user":
            blocks = _to_anthropic_user_blocks(msg.get("content"))
            if conv and conv[-1]["role"] == "user":
                conv[-1]["content"].extend(blocks)
            else:
                conv.append({"role": "user", "content": blocks})
            continue
        if role == "assistant":
            blocks: list[dict[str, Any]] = []
            if msg.get("content"):
                blocks.append({"type": "text", "text": str(msg["content"])})
            for tc in msg.get("tool_calls") or []:
                fn = tc.get("function") or {}
                raw_args = fn.get("arguments") or "{}"
                try:
                    parsed_in = json.loads(raw_args) if isinstance(raw_args, str) else dict(raw_args)
                except Exception:  # noqa: BLE001
                    parsed_in = {}
                if not isinstance(parsed_in, dict):
                    parsed_in = {}
                blocks.append(
                    {
                        "type": "tool_use",
                        "id": str(tc.get("id") or f"toolu_{uuid.uuid4().hex[:10]}"),
                        "name": str(fn.get("name") or ""),
                        "input": parsed_in,
                    }
                )
            if not blocks:
                blocks.append({"type": "text", "text": " "})
            if conv and conv[-1]["role"] == "assistant":
                conv[-1]["content"].extend(blocks)
            else:
                conv.append({"role": "assistant", "content": blocks})
            continue
        if role == "tool":
            tr_block = {
                "type": "tool_result",
                "tool_use_id": str(msg.get("tool_call_id") or ""),
                "content": str(msg.get("content") or "{}"),
            }
            if conv and conv[-1]["role"] == "user":
                conv[-1]["content"].append(tr_block)
            else:
                conv.append({"role": "user", "content": [tr_block]})

    anth_tools = []
    for t in get_active_agent_tools():
        fn = t.get("function") or {}
        anth_tools.append(
            {
                "name": fn.get("name", ""),
                "description": fn.get("description", ""),
                "input_schema": fn.get("parameters") or {"type": "object", "properties": {}},
            }
        )

    out: dict[str, Any] = {
        "model": model,
        "max_tokens": 4096,
        "messages": conv or [{"role": "user", "content": [{"type": "text", "text": "hello"}]}],
        "tools": anth_tools,
        "stream": True,
    }
    if sys_parts:
        out["system"] = "\n\n".join(sys_parts)
    return out



_TRANSIENT_RETRY_DELAYS = (0.8, 1.8)
_PERMANENT_ERR_TOKENS = (
    "invalid_api_key",
    "incorrect api key",
    "unauthorized",
    "authentication",
    "insufficient_quota",
    "insufficient balance",
    "quota exceeded",
    "余额不足",
    "额度不足",
    "无效的令牌",
    "model_not_found",
    "does not exist",
)
_TRANSIENT_ERR_TOKENS = (
    "temporarily overloaded",
    "overloaded",
    "please retry",
    "try again",
    "bad gateway",
    "service unavailable",
    "gateway timeout",
    "too many requests",
    "rate limit",
    "rate_limit",
    "upstream connect error",
    "server_error",
    "internal server error",
    "繁忙",
    "稍后重试",
)


def _is_transient_upstream_error(message: str, status_code: int = 0) -> bool:
    low = (message or "").lower()
    if any(tok in low for tok in _PERMANENT_ERR_TOKENS):
        return False
    if status_code in (408, 429, 500, 502, 503, 504, 520, 522, 524):
        return True
    return any(tok in low for tok in _TRANSIENT_ERR_TOKENS)


def _omits_sampling_temperature(model_name: str) -> bool:
    leaf = (model_name or "").strip().lower().rsplit("/", 1)[-1]
    if "reasoner" in leaf:
        return True
    if leaf.startswith(("o1", "o3", "o4", "codex")):
        return True
    return bool(re.match(r"^gpt-[5-9](?:\b|[-.])", leaf))


def _extract_api_error_message(obj: Any) -> str:
    """Extract an upstream error message embedded inside an HTTP 200 JSON or SSE payload."""
    if not isinstance(obj, dict):
        return ""
    err = obj.get("error")
    if err:
        if isinstance(err, dict):
            return str(err.get("message") or err.get("msg") or err.get("detail") or err.get("type") or err).strip()
        return str(err).strip()
    if obj.get("type") == "error":
        return str(obj.get("message") or obj.get("msg") or obj.get("detail") or "上游返回错误事件").strip()
    # Common Chinese relay / gateway HTTP 200 error envelopes without `choices` / `content`
    if "choices" not in obj and "content" not in obj:
        code = obj.get("code")
        if code not in (None, 0, 200, "0", "200"):
            msg = str(obj.get("msg") or obj.get("message") or obj.get("detail") or "").strip()
            if msg:
                return f"[{code}] {msg}"
    return ""


def _coerce_text_content(val: Any) -> str:
    if isinstance(val, str):
        return val
    if isinstance(val, list):
        parts: list[str] = []
        for item in val:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                txt = item.get("text") if isinstance(item.get("text"), str) else item.get("content")
                if isinstance(txt, str):
                    parts.append(txt)
        return "".join(parts)
    return ""


def _stream_anthropic_messages(
    messages: list[dict[str, Any]],
    *,
    base_url: str,
    provider_name: str,
    model: str,
    api_key: str,
    cancel_event: threading.Event,
) -> Iterator[dict[str, Any]]:
    payload = _build_anthropic_request_payload(messages, model)
    content_parts: list[str] = []
    reasoning_parts: list[str] = []
    tool_map: dict[int, dict[str, str]] = {}
    usage_in = 0
    usage_out = 0
    non_sse_lines: list[str] = []

    def _consume_anthropic_json(body_obj: Any) -> Iterator[dict[str, Any]]:
        nonlocal usage_in, usage_out
        err_msg = _extract_api_error_message(body_obj)
        if err_msg:
            raise AgentError(f"{provider_name} API 错误：{err_msg}")
        if not isinstance(body_obj, dict) or not isinstance(body_obj.get("content"), list):
            raise AgentError(f"{provider_name} 返回了非标准 Anthropic JSON 响应，请检查接口地址与模型名")
        u = body_obj.get("usage") or {}
        if isinstance(u, dict):
            if u.get("input_tokens"):
                usage_in = int(u["input_tokens"])
            if u.get("output_tokens"):
                usage_out = int(u["output_tokens"])
        for idx, cb in enumerate(body_obj.get("content") or []):
            if not isinstance(cb, dict):
                continue
            ctype_b = cb.get("type")
            if ctype_b == "thinking" and cb.get("thinking"):
                t_val = str(cb["thinking"])
                reasoning_parts.append(t_val)
                yield {"type": "reasoning", "delta": t_val}
            elif ctype_b == "text" and cb.get("text"):
                txt_val = str(cb["text"])
                content_parts.append(txt_val)
                yield {"type": "text", "delta": txt_val}
            elif ctype_b == "tool_use":
                raw_in = cb.get("input")
                args_str = json.dumps(raw_in, ensure_ascii=False) if isinstance(raw_in, dict) else str(raw_in or "{}")
                tool_map[idx] = {
                    "id": str(cb.get("id") or f"toolu_{uuid.uuid4().hex[:10]}"),
                    "name": str(cb.get("name") or ""),
                    "arguments": args_str,
                }

    for attempt in range(len(_hook("_TRANSIENT_RETRY_DELAYS", _TRANSIENT_RETRY_DELAYS)) + 1):
        content_parts.clear()
        reasoning_parts.clear()
        tool_map.clear()
        usage_in = 0
        usage_out = 0
        non_sse_lines.clear()
        last_status = 0
        try:
            with httpx.Client(timeout=httpx.Timeout(95.0, connect=15.0), trust_env=_should_trust_env(base_url)) as client:
                with client.stream(
                    "POST",
                    _anthropic_messages_url(base_url),
                    headers={
                        "x-api-key": api_key,
                        "anthropic-version": "2023-06-01",
                        "content-type": "application/json",
                    },
                    json=payload,
                ) as resp:
                    last_status = resp.status_code
                    if resp.status_code >= 400:
                        raw_err = resp.read().decode("utf-8", errors="replace")
                        try:
                            msg = json.loads(raw_err).get("error", {}).get("message") or raw_err[:240]
                        except Exception:  # noqa: BLE001
                            msg = raw_err[:240]
                        raise AgentError(f"{provider_name} API 错误 (HTTP {resp.status_code})：{msg}")

                    ctype = (resp.headers.get("content-type") or "").lower()
                    if "application/json" in ctype:
                        raw_body = resp.read().decode("utf-8", errors="replace").strip()
                        try:
                            parsed_body = json.loads(raw_body)
                        except ValueError as exc:
                            raise AgentError(f"{provider_name} 返回了非 JSON 响应：{raw_body[:180]}") from exc
                        yield from _consume_anthropic_json(parsed_body)
                    else:
                        for line in resp.iter_lines():
                            if cancel_event.is_set():
                                raise AgentError("已手动停止当前 Agent 任务")
                            if not line:
                                continue
                            if not line.startswith("data:"):
                                if not line.startswith(("event:", ":")) and len(non_sse_lines) < 12:
                                    non_sse_lines.append(line.strip())
                                continue
                            data_str = line[5:].strip()
                            if not data_str or data_str == "[DONE]":
                                continue
                            try:
                                chunk = json.loads(data_str)
                            except json.JSONDecodeError:
                                continue
                            err_msg = _extract_api_error_message(chunk)
                            if err_msg:
                                raise AgentError(f"{provider_name} 接口流式错误：{err_msg}")
                            ev_type = chunk.get("type")
                            if ev_type == "message_start":
                                u = (chunk.get("message") or {}).get("usage") or {}
                                if u.get("input_tokens"):
                                    usage_in = int(u["input_tokens"])
                            elif ev_type == "message_delta":
                                u = chunk.get("usage") or {}
                                if u.get("output_tokens"):
                                    usage_out = int(u["output_tokens"])
                            elif ev_type == "content_block_start":
                                idx = int(chunk.get("index", 0))
                                cb = chunk.get("content_block") or {}
                                if cb.get("type") == "tool_use":
                                    tool_map[idx] = {
                                        "id": str(cb.get("id") or f"toolu_{uuid.uuid4().hex[:10]}"),
                                        "name": str(cb.get("name") or ""),
                                        "arguments": "",
                                    }
                            elif ev_type == "content_block_delta":
                                idx = int(chunk.get("index", 0))
                                delta = chunk.get("delta") or {}
                                dtype = delta.get("type")
                                if dtype == "text_delta" and delta.get("text"):
                                    content_parts.append(delta["text"])
                                    yield {"type": "text", "delta": delta["text"]}
                                elif dtype == "thinking_delta" and delta.get("thinking"):
                                    reasoning_parts.append(delta["thinking"])
                                    yield {"type": "reasoning", "delta": delta["thinking"]}
                                elif dtype == "input_json_delta" and delta.get("partial_json") and idx in tool_map:
                                    tool_map[idx]["arguments"] += delta["partial_json"]
                            elif ev_type == "message_stop":
                                break
            break
        except httpx.HTTPError as exc:
            can_retry = (
                attempt < len(_hook("_TRANSIENT_RETRY_DELAYS", _TRANSIENT_RETRY_DELAYS))
                and not content_parts
                and not reasoning_parts
                and not tool_map
                and not cancel_event.is_set()
            )
            if can_retry:
                if cancel_event.wait(_hook("_TRANSIENT_RETRY_DELAYS", _TRANSIENT_RETRY_DELAYS)[attempt]):
                    raise AgentError("已手动停止当前 Agent 任务") from exc
                continue
            raise AgentError(f"网络请求 {provider_name} 失败：{exc}") from exc
        except AgentError as exc:
            can_retry = (
                attempt < len(_hook("_TRANSIENT_RETRY_DELAYS", _TRANSIENT_RETRY_DELAYS))
                and not content_parts
                and not reasoning_parts
                and not tool_map
                and not cancel_event.is_set()
                and _is_transient_upstream_error(str(exc), last_status)
            )
            if can_retry:
                if cancel_event.wait(_hook("_TRANSIENT_RETRY_DELAYS", _TRANSIENT_RETRY_DELAYS)[attempt]):
                    raise AgentError("已手动停止当前 Agent 任务") from exc
                continue
            raise

    if not content_parts and not reasoning_parts and not tool_map and non_sse_lines:
        raw_fallback = "\n".join(non_sse_lines).strip()
        try:
            yield from _consume_anthropic_json(json.loads(raw_fallback))
        except AgentError:
            raise
        except Exception:  # noqa: BLE001
            pass

    tool_calls_out: list[dict[str, Any]] = []
    for idx in sorted(tool_map):
        item = tool_map[idx]
        tool_calls_out.append(
            {
                "id": item["id"],
                "type": "function",
                "function": {"name": item["name"], "arguments": item["arguments"] or "{}"},
            }
        )

    if not content_parts and not reasoning_parts and not tool_calls_out:
        sample = " ".join(non_sse_lines)[:200].strip()
        extra = f"；响应片段：{sample}" if sample else "（请检查接口地址、模型兼容性或上游状态）"
        raise AgentError(f"{provider_name}（{model}）未返回任何有效内容{extra}")

    assistant_msg: dict[str, Any] = {
        "role": "assistant",
        "content": "".join(content_parts) if content_parts else "",
    }
    if tool_calls_out:
        assistant_msg["tool_calls"] = tool_calls_out
    record_token_usage(
        provider_name,
        model,
        usage_in or _estimate_tokens(messages),
        usage_out or _estimate_tokens(assistant_msg),
    )
    yield {"type": "_assistant_done", "message": assistant_msg}


def stream_deepseek_completion(
    messages: list[dict[str, Any]],
    *,
    model: str,
    api_key: str,
    cancel_event: threading.Event,
) -> Iterator[dict[str, Any]]:
    """Unified streaming completion client supporting DeepSeek, OpenAI, Claude, Gemini, Qwen, Doubao, Kimi, OpenRouter & Custom endpoints."""
    target = resolve_model_target(model, fallback_api_key=api_key)
    eff_model = target["model"]
    eff_key = target["api_key"] or api_key
    prov_name = target["provider_name"]

    if target["protocol"] == "anthropic":
        yield from _stream_anthropic_messages(
            messages,
            base_url=target["base_url"],
            provider_name=prov_name,
            model=eff_model,
            api_key=eff_key,
            cancel_event=cancel_event,
        )
        return

    clean_messages = [
        {k: v for k, v in m.items() if k != "attachments"} if isinstance(m, dict) else m
        for m in messages
    ]
    payload: dict[str, Any] = {
        "model": eff_model,
        "messages": clean_messages,
        "tools": get_active_agent_tools(),
        "stream": True,
    }
    if target["provider"] in ("deepseek", "openai", "openrouter", "qwen", "moonshot", "gemini"):
        payload["stream_options"] = {"include_usage": True}
    if not _omits_sampling_temperature(eff_model):
        payload["temperature"] = 0.2

    headers = {"Authorization": f"Bearer {eff_key}", "Content-Type": "application/json"}
    if target["provider"] == "openrouter":
        headers["X-Title"] = "Moltskin Studio"

    content_parts: list[str] = []
    reasoning_parts: list[str] = []
    tool_map: dict[int, dict[str, str]] = {}
    usage_in = 0
    usage_out = 0
    non_sse_lines: list[str] = []

    def _consume_openai_chunk(chunk: Any) -> Iterator[dict[str, Any]]:
        nonlocal usage_in, usage_out
        err_msg = _extract_api_error_message(chunk)
        if err_msg:
            raise AgentError(f"{prov_name} 接口返回错误：{err_msg}")
        if not isinstance(chunk, dict):
            return
        u = chunk.get("usage")
        if isinstance(u, dict):
            if u.get("prompt_tokens") is not None:
                usage_in = int(u["prompt_tokens"])
            if u.get("completion_tokens") is not None:
                usage_out = int(u["completion_tokens"])
        choices = chunk.get("choices") or []
        if not choices or not isinstance(choices[0], dict):
            return
        delta = choices[0].get("delta") or choices[0].get("message") or {}
        if not isinstance(delta, dict):
            return

        r_delta = _coerce_text_content(
            delta.get("reasoning_content") or delta.get("reasoning") or delta.get("thinking")
        )
        if r_delta:
            reasoning_parts.append(r_delta)
            yield {"type": "reasoning", "delta": r_delta}

        c_delta = _coerce_text_content(delta.get("content"))
        if c_delta:
            content_parts.append(c_delta)
            yield {"type": "text", "delta": c_delta}

        for tc_pos, tc in enumerate(delta.get("tool_calls") or []):
            if not isinstance(tc, dict):
                continue
            raw_idx = tc.get("index")
            if raw_idx is not None:
                idx = int(raw_idx)
            elif tc.get("id"):
                existing_idx = next((k for k, v in tool_map.items() if v.get("id") == str(tc["id"])), None)
                idx = existing_idx if existing_idx is not None else len(tool_map)
            else:
                idx = tc_pos
            entry = tool_map.setdefault(idx, {"id": "", "name": "", "arguments": ""})
            if tc.get("id"):
                entry["id"] = str(tc["id"])
            fn = tc.get("function") or {}
            if isinstance(fn, dict):
                if fn.get("name"):
                    entry["name"] += str(fn["name"])
                raw_args = fn.get("arguments")
                if isinstance(raw_args, dict):
                    entry["arguments"] = json.dumps(raw_args, ensure_ascii=False)
                elif raw_args:
                    entry["arguments"] += str(raw_args)

    def _consume_sse_lines(lines: Iterator[str]) -> Iterator[dict[str, Any]]:
        for line in lines:
            if cancel_event.is_set():
                raise AgentError("已手动停止当前 Agent 任务")
            if not line:
                continue
            if not line.startswith("data:"):
                if not line.startswith(("event:", ":")) and len(non_sse_lines) < 12:
                    non_sse_lines.append(line.strip())
                continue
            data_str = line[5:].strip()
            if not data_str or data_str == "[DONE]":
                if data_str == "[DONE]":
                    break
                continue
            try:
                chunk = json.loads(data_str)
            except json.JSONDecodeError:
                continue
            yield from _consume_openai_chunk(chunk)

    chat_urls = _candidate_openai_chat_urls(target["base_url"])
    for attempt in range(len(_hook("_TRANSIENT_RETRY_DELAYS", _TRANSIENT_RETRY_DELAYS)) + 1):
        content_parts.clear()
        reasoning_parts.clear()
        tool_map.clear()
        usage_in = 0
        usage_out = 0
        non_sse_lines.clear()
        last_status = 0
        try:
            with httpx.Client(timeout=httpx.Timeout(90.0, connect=15.0), trust_env=_should_trust_env(target["base_url"])) as client:
                for url_idx, chat_url in enumerate(chat_urls):
                    has_fallback_url = url_idx + 1 < len(chat_urls)
                    non_sse_lines.clear()
                    with client.stream(
                        "POST",
                        chat_url,
                        headers=headers,
                        json=payload,
                    ) as resp:
                        last_status = resp.status_code
                        if resp.status_code >= 400:
                            if has_fallback_url and resp.status_code in (404, 405):
                                resp.read()
                                continue
                            raw_err = resp.read().decode("utf-8", errors="replace")
                            try:
                                err_obj = json.loads(raw_err).get("error")
                                msg = err_obj.get("message") if isinstance(err_obj, dict) else (str(err_obj) if err_obj else raw_err[:240])
                            except Exception:  # noqa: BLE001
                                msg = raw_err[:240]
                            raise AgentError(f"{prov_name} API 错误 (HTTP {resp.status_code})：{msg}")

                        ctype = (resp.headers.get("content-type") or "").lower()
                        if "text/event-stream" in ctype:
                            yield from _consume_sse_lines(resp.iter_lines())
                            break

                        raw_body = resp.read().decode("utf-8", errors="replace").strip()
                        low_head = raw_body[:64].lower()
                        if "text/html" in ctype or low_head.startswith(("<!doctype", "<html")):
                            if has_fallback_url:
                                continue
                            raise AgentError(
                                f"{prov_name} 接口返回了 HTML 网页而非 OpenAI 对话格式（请检查 Base URL 是否缺少 /v1）：{raw_body[:160]}"
                            )
                        if raw_body.startswith("{"):
                            try:
                                parsed_obj = json.loads(raw_body)
                            except ValueError as exc:
                                raise AgentError(f"{prov_name} 返回了无法解析的 JSON 响应：{raw_body[:180]}") from exc
                            err_msg = _extract_api_error_message(parsed_obj)
                            if err_msg:
                                raise AgentError(f"{prov_name} API 错误：{err_msg}")
                            if isinstance(parsed_obj, dict) and isinstance(parsed_obj.get("choices"), list) and parsed_obj["choices"]:
                                yield from _consume_openai_chunk(parsed_obj)
                                break
                            raise AgentError(f"{prov_name} 返回了非标准 JSON 响应（缺少 choices 字段）：{raw_body[:200]}")
                        if "data:" in raw_body:
                            yield from _consume_sse_lines(iter(raw_body.splitlines()))
                            break
                        if has_fallback_url:
                            continue
                        raise AgentError(
                            f"{prov_name} 接口返回了非 OpenAI 对话格式（HTTP {resp.status_code}，{ctype or 'unknown'}）：{raw_body[:180]}"
                        )
            break
        except httpx.HTTPError as exc:
            can_retry = (
                attempt < len(_hook("_TRANSIENT_RETRY_DELAYS", _TRANSIENT_RETRY_DELAYS))
                and not content_parts
                and not tool_map
                and not cancel_event.is_set()
            )
            if can_retry:
                if cancel_event.wait(_hook("_TRANSIENT_RETRY_DELAYS", _TRANSIENT_RETRY_DELAYS)[attempt]):
                    raise AgentError("已手动停止当前 Agent 任务") from exc
                continue
            raise AgentError(f"网络请求 {prov_name} 失败：{exc}") from exc
        except AgentError as exc:
            can_retry = (
                attempt < len(_hook("_TRANSIENT_RETRY_DELAYS", _TRANSIENT_RETRY_DELAYS))
                and not content_parts
                and not tool_map
                and not cancel_event.is_set()
                and _is_transient_upstream_error(str(exc), last_status)
            )
            if can_retry:
                if cancel_event.wait(_hook("_TRANSIENT_RETRY_DELAYS", _TRANSIENT_RETRY_DELAYS)[attempt]):
                    raise AgentError("已手动停止当前 Agent 任务") from exc
                continue
            raise

    if not content_parts and not reasoning_parts and not tool_map and non_sse_lines:
        raw_fallback = "\n".join(non_sse_lines).strip()
        if raw_fallback.startswith("{"):
            try:
                parsed_fb = json.loads(raw_fallback)
            except ValueError:
                parsed_fb = None
            if parsed_fb is not None:
                yield from _consume_openai_chunk(parsed_fb)

    tool_calls_out: list[dict[str, Any]] = []
    for idx in sorted(tool_map):
        item = tool_map[idx]
        tool_calls_out.append(
            {
                "id": item["id"] or f"call_{uuid.uuid4().hex[:10]}",
                "type": "function",
                "function": {"name": item["name"], "arguments": item["arguments"] or "{}"},
            }
        )

    if not content_parts and not reasoning_parts and not tool_calls_out:
        sample = " ".join(non_sse_lines)[:200].strip()
        extra = (
            f"；响应片段：{sample}"
            if sample
            else "（上游返回了空内容；常见原因：Base URL 路径有误、该模型不支持工具调用 tools 或上游流中断）"
        )
        raise AgentError(f"{prov_name}（{eff_model}）未返回任何有效内容{extra}")

    assistant_msg: dict[str, Any] = {
        "role": "assistant",
        "content": "".join(content_parts) if content_parts else "",
    }
    if reasoning_parts and eff_model == "deepseek-reasoner":
        assistant_msg["reasoning_content"] = "".join(reasoning_parts)
    if tool_calls_out:
        assistant_msg["tool_calls"] = tool_calls_out

    record_token_usage(
        prov_name,
        eff_model,
        usage_in or _estimate_tokens(messages),
        usage_out or _estimate_tokens(assistant_msg),
    )
    yield {"type": "_assistant_done", "message": assistant_msg}

