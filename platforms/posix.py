"""Compatibility shim forwarding to ``moltskin._platforms.posix``."""

import sys as _sys
from moltskin._platforms import posix as _impl

_sys.modules[__name__] = _impl
