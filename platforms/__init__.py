"""Compatibility shim forwarding to ``moltskin._platforms``."""

import importlib as _importlib
import sys as _sys

import moltskin._platforms as _impl

for _sub in ("base", "linux", "locks", "macos", "windows"):
    _sys.modules[f"{__name__}.{_sub}"] = _importlib.import_module(f"moltskin._platforms.{_sub}")

_sys.modules[__name__] = _impl
