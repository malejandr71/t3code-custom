"""Compatibility shim forwarding to ``moltskin._platforms.macos``."""

import sys as _sys
from moltskin._platforms import macos as _impl

_sys.modules[__name__] = _impl
