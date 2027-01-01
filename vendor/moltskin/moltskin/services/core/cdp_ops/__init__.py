"""Unified Sans-I/O CDP operations shared between sync ``cdp.py`` and async ``cdp_async.py``."""

from .forms_files import fill_op, set_file_input_op
from .input_ops import (
    click_op,
    dispatch_click_op,
    dispatch_key_op,
    dispatch_typing_plan_op,
    drag_op,
    hover_op,
    locate_control_op,
    move_cursor_op,
    move_mouse_op,
    press_key_op,
    scroll_op,
    trusted_clear_focused_op,
    type_focused_op,
)
from .inspection import evaluate_op, screenshot_op, snapshot_op
from .navigation import (
    activate_page_op,
    close_page_op,
    handle_dialog_op,
    list_pages_op,
    navigate_history_op,
    navigate_op,
    new_page_op,
    raw_cdp_op,
    wait_for_op,
)
from .network_downloads import (
    _match_url_patterns,
    capture_network_json_op,
    download_click_op,
    set_download_dir_op,
)
from .runner import run_async, run_sync

__all__ = [
    "_match_url_patterns",
    "activate_page_op",
    "capture_network_json_op",
    "click_op",
    "close_page_op",
    "dispatch_click_op",
    "dispatch_key_op",
    "dispatch_typing_plan_op",
    "download_click_op",
    "drag_op",
    "evaluate_op",
    "fill_op",
    "handle_dialog_op",
    "hover_op",
    "list_pages_op",
    "locate_control_op",
    "move_cursor_op",
    "move_mouse_op",
    "navigate_history_op",
    "navigate_op",
    "new_page_op",
    "press_key_op",
    "raw_cdp_op",
    "run_async",
    "run_sync",
    "screenshot_op",
    "scroll_op",
    "set_download_dir_op",
    "set_file_input_op",
    "snapshot_op",
    "trusted_clear_focused_op",
    "type_focused_op",
    "wait_for_op",
]
