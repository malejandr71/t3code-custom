"""Compatibility shim forwarding to ``moltskin._platforms.linux``."""

import sys as _sys
from moltskin._platforms import linux as _impl

_sys.modules[__name__] = _impl
