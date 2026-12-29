"""Compatibility shim forwarding to ``moltskin._chromium.native``."""

import sys as _sys
from moltskin._chromium import native as _impl

_sys.modules[__name__] = _impl
