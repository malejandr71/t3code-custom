"""Compatibility shim forwarding to ``moltskin._platforms.windows``."""

import sys as _sys
from moltskin._platforms import windows as _impl

_sys.modules[__name__] = _impl
