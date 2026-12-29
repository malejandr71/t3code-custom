"""Capture large documents in compositor-sized tiles without scrolling the page."""

from __future__ import annotations

import base64
from io import BytesIO
from math import ceil

from .cdp_common import CDPError

_TILE_SIZE = 4096
_MAX_PIXELS = 160_000_000


def _check_size(width: int, height: int, fmt: str) -> None:
    if width * height > _MAX_PIXELS or (fmt == "jpeg" and max(width, height) > 65500):
        raise CDPError(
            "SCREENSHOT_TOO_LARGE",
            f"整页截图 {width}×{height} 超出可编码大小（最多 {_MAX_PIXELS:,} 像素，JPEG 单边最多 65500）",
            413,
        )


class FullPageCapture:
    def __init__(self, metrics: dict, fmt: str):
        size = metrics.get("cssContentSize") or metrics["contentSize"]
        self.width = max(1, ceil(size["width"]))
        self.height = max(1, ceil(size["height"]))
        self.fmt = fmt
        _check_size(self.width, self.height, fmt)
        self.tiled = max(self.width, self.height) > _TILE_SIZE
        self._canvas = None
        self._scale = 1.0

    def requests(self):
        for y in range(0, self.height, _TILE_SIZE):
            for x in range(0, self.width, _TILE_SIZE):
                yield {
                    "format": "png" if self.tiled else self.fmt,
                    "captureBeyondViewport": True,
                    "clip": {
                        "x": x,
                        "y": y,
                        "width": min(self.width - x, _TILE_SIZE),
                        "height": min(self.height - y, _TILE_SIZE),
                        "scale": 1,
                    },
                }

    def add(self, clip: dict, data: str) -> None:
        from PIL import Image

        with Image.open(BytesIO(base64.b64decode(data))) as tile:
            if self._canvas is None:
                # Infer the capture scale from the longest edge of the first tile.
                # Its smaller edge may have rounded to a fractional device pixel.
                self._scale = (
                    tile.width / clip["width"] if clip["width"] >= clip["height"] else tile.height / clip["height"]
                )
                width = max(1, round(self.width * self._scale))
                height = max(1, round(self.height * self._scale))
                _check_size(width, height, self.fmt)
                mode = (
                    "RGBA" if self.fmt == "png" and ("A" in tile.getbands() or "transparency" in tile.info) else "RGB"
                )
                self._canvas = Image.new(mode, (width, height))
            start_x = round(clip["x"] * self._scale)
            start_y = round(clip["y"] * self._scale)
            end_x = round((clip["x"] + clip["width"]) * self._scale)
            end_y = round((clip["y"] + clip["height"]) * self._scale)
            if abs(tile.width - (end_x - start_x)) > 1 or abs(tile.height - (end_y - start_y)) > 1:
                raise CDPError("SCREENSHOT_SCALE_CHANGED", "截图期间浏览器缩放比例发生变化，请重新截图", 409)
            # Chromium rounds each clip independently at fractional display scales.
            # Map the tile to shared destination edges to avoid one-pixel gaps.
            extent = (end_x - start_x, end_y - start_y)
            if tile.size == extent:
                self._canvas.paste(tile, (start_x, start_y))
            elif min(extent) > 0:
                with tile.resize(extent) as fitted:
                    self._canvas.paste(fitted, (start_x, start_y))

    def encode(self) -> str:
        out = BytesIO()
        try:
            if self.fmt == "jpeg":
                self._canvas.save(out, "JPEG", quality=80)
            else:
                self._canvas.save(out, "PNG", compress_level=3)
            return base64.b64encode(out.getbuffer()).decode("ascii")
        finally:
            self._canvas.close()
