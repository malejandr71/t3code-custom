"""Compatibility shim forwarding to ``moltskin._platforms.locks``."""

import sys as _sys
from moltskin._platforms import locks as _impl

_sys.modules[__name__] = _impl
