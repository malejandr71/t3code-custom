"""Internal modular implementation of ``moltskin.browser_cli``."""

from __future__ import annotations

import sys
from typing import Any


def _facade_attr(name: str, fallback: Any) -> Any:
    """Resolve an attribute via ``moltskin.browser_cli`` when loaded so test monkeypatches work seamlessly."""
    mod = sys.modules.get("moltskin.browser_cli")
    return getattr(mod, name, fallback) if mod is not None else fallback
