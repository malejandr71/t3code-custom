"""Compatibility shim forwarding to ``moltskin._chromium.macos_bundle``."""

import sys as _sys
from moltskin._chromium import macos_bundle as _impl

_sys.modules[__name__] = _impl
