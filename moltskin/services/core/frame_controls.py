"""Visible widgets in out-of-process iframes. The browser supplies their AX names and hit tests."""

from __future__ import annotations

from collections.abc import Generator
from dataclasses import dataclass
import asyncio
import re
import time
from typing import Any
from urllib.parse import urlsplit

from .cdp_common import CDPError

PREFIX = "frame-ref:"
_REFERENCE = re.compile(r"frame-ref:([0-9a-fA-F]{32}):([0-9a-fA-F]{32}):([0-9a-fA-F]{32}):([1-9][0-9]{0,9})")
_TAGS = {
    "textbox": "input",
    "searchbox": "input",
    "button": "button",
    "link": "a",
    "checkbox": "input",
    "radio": "input",
    "tab": "button",
    "switch": "button",
}


@dataclass
class _Command:
    session_id: str | None
    method: str
    params: dict | None = None


@dataclass
class _Sleep:
    seconds: float


# Both transports drive the same protocol steps. Errors are delivered to the operation
# so an iframe disappearing mid-snapshot does not discard the main page's controls.
def run(session, steps: Generator):
    response, error = None, None
    while True:
        try:
            command = steps.throw(error) if error else steps.send(response)
        except StopIteration as done:
            return done.value
        if isinstance(command, _Sleep):
            time.sleep(command.seconds)
            response, error = None, None
            continue
        try:
            response = session.call(command.method, command.params, session_id=command.session_id)
            error = None
        except CDPError as exc:
            error = exc


async def run_async(session, steps: Generator):
    response, error = None, None
    while True:
        try:
            command = steps.throw(error) if error else steps.send(response)
        except StopIteration as done:
            return done.value
        if isinstance(command, _Sleep):
            await asyncio.sleep(command.seconds)
            response, error = None, None
            continue
        try:
            response = await session.call(command.method, command.params, session_id=command.session_id)
            error = None
        except CDPError as exc:
            error = exc


def _stale():
    return CDPError("STALE_FRAME_REF", "嵌入页面或控件已变更，请刷新快照", 409)


def _attach_frame(main_sid, frame_id):
    # Chromium only resolves the owner in the embedding page session. Never enumerate or
    # attach to sibling tabs, unrelated frames, or targets named by an unchecked reference.
    owner = yield _Command(main_sid, "DOM.getFrameOwner", {"frameId": frame_id})
    target = (yield _Command(None, "Target.getTargetInfo", {"targetId": frame_id}))["targetInfo"]
    if target["type"] != "iframe" or not target["url"].startswith(("http://", "https://")):
        raise _stale()
    child = yield _Command(None, "Target.attachToTarget", {"targetId": frame_id, "flatten": True})
    sid = child["sessionId"]
    tree = yield _Command(sid, "Page.getFrameTree")
    frame = tree["frameTree"]["frame"]
    if frame["id"] != frame_id or not frame["url"].startswith(("http://", "https://")):
        raise _stale()
    url = urlsplit(frame["url"])
    origin = f"{url.scheme}://{url.netloc.rsplit('@', 1)[-1]}"
    return sid, owner["backendNodeId"], frame["loaderId"], origin


def _content_box(sid, node_id):
    box = yield _Command(sid, "DOM.getBoxModel", {"backendNodeId": node_id})
    return box["model"]["content"]


def _viewport(sid):
    metrics = yield _Command(sid, "Page.getLayoutMetrics")
    return metrics["cssLayoutViewport"]


def _point(quad, size, x, y):
    u, v = x / max(1, size["clientWidth"]), y / max(1, size["clientHeight"])
    return (
        quad[0] + u * (quad[2] - quad[0]) + v * (quad[6] - quad[0]),
        quad[1] + u * (quad[3] - quad[1]) + v * (quad[7] - quad[1]),
    )


def _bounds(points):
    xs, ys = zip(*points)
    return {"x": min(xs), "y": min(ys), "width": max(xs) - min(xs), "height": max(ys) - min(ys)}


def _ax_properties(node):
    return {prop["name"]: prop.get("value", {}).get("value") for prop in node.get("properties", [])}


def append_widgets(
    main_sid: str, target_id: str, hosts: list[str], elements: list[dict], cap: int, viewport: dict | None = None
):
    document = yield _Command(main_sid, "DOM.getDocument", {"depth": 0})
    for selector in hosts:
        if len(elements) >= cap:
            break
        try:
            host = yield _Command(
                main_sid, "DOM.querySelector", {"nodeId": document["root"]["nodeId"], "selector": selector}
            )
            if not host["nodeId"]:
                continue
            node = (yield _Command(main_sid, "DOM.describeNode", {"nodeId": host["nodeId"], "depth": 0}))["node"]
            if node["nodeName"] not in ("FRAME", "IFRAME") or not node.get("frameId"):
                continue
            frame_id = node["frameId"]
            sid, owner, loader, origin = yield from _attach_frame(main_sid, frame_id)
            if node["backendNodeId"] != owner:
                continue
            outer = yield from _content_box(main_sid, owner)
            size = yield from _viewport(sid)
            if viewport:
                left, right = max(0, min(outer[::2])), min(viewport["width"], max(outer[::2]))
                top, bottom = max(0, min(outer[1::2])), min(viewport["height"], max(outer[1::2]))
                if right <= left or bottom <= top:
                    continue
            tree = yield _Command(sid, "Accessibility.getFullAXTree")
            for item in tree["nodes"]:
                role = item["role"]["value"]
                backend = item.get("backendDOMNodeId")
                if item.get("ignored") or role not in _TAGS or not backend:
                    continue
                try:
                    child = yield from _content_box(sid, backend)
                except CDPError as exc:
                    if exc.code == "CDP_COMMAND_ERROR":
                        continue
                    raise
                rect = _bounds([_point(outer, size, x, y) for x, y in zip(child[::2], child[1::2])])
                if rect["width"] <= 1 or rect["height"] <= 1:
                    continue
                if viewport and (
                    rect["x"] >= right or rect["x"] + rect["width"] <= left
                    or rect["y"] >= bottom or rect["y"] + rect["height"] <= top
                ):
                    continue
                entry = {
                    "selector": f"{PREFIX}{target_id}:{frame_id}:{loader}:{backend}",
                    "tag": _TAGS[role],
                    "role": role,
                    "label": item.get("name", {}).get("value", "")[:120],
                    "in_iframe": True,
                    "frame_origin": origin,
                    "rect": rect,
                }
                if _ax_properties(item).get("disabled"):
                    entry["disabled"] = True
                elements.append(entry)
                if len(elements) == cap:
                    break
        except CDPError as exc:
            if exc.code not in ("CDP_COMMAND_ERROR", "STALE_FRAME_REF"):
                raise


def _ax_widget(sid, backend):
    tree = yield _Command(sid, "Accessibility.getPartialAXTree", {"backendNodeId": backend, "fetchRelatives": False})
    for item in tree["nodes"]:
        if item.get("backendDOMNodeId") == backend and not item.get("ignored") and item["role"]["value"] in _TAGS:
            return item
    raise _stale()


def locate(main_sid: str, target_id: str, selector: str):
    ref = _REFERENCE.fullmatch(selector)
    if not ref or ref[1] != target_id:
        raise _stale()
    frame_id, backend = ref[2], int(ref[4])
    try:
        sid, owner, loader, _ = yield from _attach_frame(main_sid, frame_id)
        if loader != ref[3]:
            raise _stale()
        widget = yield from _ax_widget(sid, backend)
        if _ax_properties(widget).get("disabled"):
            raise CDPError("ELEMENT_DISABLED", "嵌入页面控件已禁用", 422)
        before_top = yield from _viewport(main_sid)
        before_child = yield from _viewport(sid)
        yield _Command(main_sid, "DOM.scrollIntoViewIfNeeded", {"backendNodeId": owner})
        yield _Command(sid, "DOM.scrollIntoViewIfNeeded", {"backendNodeId": backend})
        viewport = yield from _viewport(main_sid)
        size = yield from _viewport(sid)
        if before_top != viewport or before_child != size:
            # Input hit testing uses the compositor's most recent submitted frame. Let
            # it catch up after scrolling either document before sending a trusted click.
            world = yield _Command(
                main_sid, "Page.createIsolatedWorld", {"frameId": target_id, "worldName": "moltskin_isolated"}
            )
            yield _Command(
                main_sid,
                "Runtime.evaluate",
                {
                    "contextId": world["executionContextId"],
                    "awaitPromise": True,
                    "expression": (
                        "new Promise(r => {"
                        "let done = false;"
                        "const finish = () => { if (!done) { done = true; r(); } };"
                        "setTimeout(finish, 350);"
                        "requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(finish, 40)));"
                        "})"
                    ),
                },
            )
        child = yield from _content_box(sid, backend)
        outer = yield from _content_box(main_sid, owner)
        local_x, local_y = round(sum(child[::2]) / 4), round(sum(child[1::2]) / 4)
        x, y = _point(outer, size, local_x, local_y)
        # Verify both sides of the embedding boundary. An overlay, a clipped widget, or
        # a replaced frame must not turn a stale reference into a click on another control.
        hits = [
            (main_sid, owner, x + viewport["pageX"], y + viewport["pageY"]),
            (sid, backend, local_x + size["pageX"], local_y + size["pageY"]),
        ]
        for hit_sid, expected, hx, hy in hits:
            hit = yield _Command(hit_sid, "DOM.getNodeForLocation", {"x": round(hx), "y": round(hy)})
            if hit["backendNodeId"] != expected:
                # A button/link can contain a labelled icon or span. Chromium's AX parent chain
                # exposes the widget containing the hit, without JavaScript in the child frame.
                if hit_sid == sid:
                    related = yield _Command(
                        sid, "Accessibility.getPartialAXTree", {"backendNodeId": hit["backendNodeId"]}
                    )
                    nodes = {n["nodeId"]: n for n in related["nodes"]}
                    current = next((n for n in nodes.values() if n.get("backendDOMNodeId") == hit["backendNodeId"]), {})
                    while current and current.get("backendDOMNodeId") != expected:
                        current = nodes.get(current.get("parentId"), {})
                    if current:
                        continue
                raise CDPError("ELEMENT_OBSCURED", "嵌入页面控件被遮挡，未执行输入", 409)
        rect = _bounds([_point(outer, size, a, b) for a, b in zip(child[::2], child[1::2])])
        return {
            "x": x,
            "y": y,
            "width": rect["width"],
            "height": rect["height"],
            "viewport_w": viewport["clientWidth"],
            "viewport_h": viewport["clientHeight"],
            "frame_session": sid,
            "backend": backend,
            "role": widget["role"]["value"],
            "readonly": _ax_properties(widget).get("readonly"),
        }
    except CDPError as exc:
        if exc.code == "CDP_COMMAND_ERROR":
            raise _stale() from exc
        raise


def check_focus(pos: dict[str, Any], *, attempts: int = 1, interval: float = 0.03):
    total = max(1, int(attempts))
    for idx in range(total):
        widget = yield from _ax_widget(pos["frame_session"], pos["backend"])
        if _ax_properties(widget).get("focused"):
            return
        if idx + 1 < total and interval > 0:
            yield _Sleep(interval)
    raise CDPError("FOCUS_LOST", "嵌入页面输入框未获得焦点，未继续键入", 409)


def verify_write(pos: dict[str, Any], text: str):
    # Compare only the new value supplied in a replacing fill. Do not expose AX values
    # in the snapshot, read the previous value, or attempt a fallback on protected fields.
    widget = yield from _ax_widget(pos["frame_session"], pos["backend"])
    return widget.get("value", {}).get("value") == text
