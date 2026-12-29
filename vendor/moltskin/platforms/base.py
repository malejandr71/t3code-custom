"""Compatibility shim forwarding to ``moltskin._platforms.base``."""

import sys as _sys
from moltskin._platforms import base as _impl

_sys.modules[__name__] = _impl
