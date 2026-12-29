"""Full page captures must contain the last painted row, including on Retina."""

import asyncio
import base64
from io import BytesIO
import os

from PIL import Image
import pytest

from chromium.native import default_binary
from moltskin.services.core import cdp, cdp_async
from moltskin.services.core.full_screenshot import FullPageCapture


def test_full_capture_refuses_oversize_instead_of_returning_a_truncated_image():
    with pytest.raises(cdp.CDPError, match="整页截图") as exc:
        FullPageCapture({"cssContentSize": {"width": 16000, "height": 75000}}, "png")
    assert exc.value.code == "SCREENSHOT_TOO_LARGE"


@pytest.mark.skipif(os.getenv("MOLTSKIN_TEST_NATIVE_BROWSERS") != "1", reason="needs native Chromium")
@pytest.mark.parametrize("asynchronous,fmt", [(True, "png"), (False, "jpeg")])
def test_full_capture_paints_bottom_and_preserves_scroll(tmp_path, asynchronous, fmt):
    asyncio.run(_verify_native_capture(tmp_path, asynchronous, fmt))


async def _verify_native_capture(tmp_path, asynchronous, fmt):
    from playwright.async_api import async_playwright

    profile = tmp_path / "browser"
    async with async_playwright() as driver:
        ctx = await driver.chromium.launch_persistent_context(
            str(profile),
            executable_path=str(default_binary()),
            headless=True,
            viewport={"width": 480, "height": 520},
            args=["--remote-debugging-port=0", f"--force-device-scale-factor={1.25 if asynchronous else 1}"],
        )
        try:
            page = ctx.pages[0]
            await page.set_content("""<!doctype html><style>
                *{margin:0}body{height:26000px;background:#ffffff}
                div{position:absolute;left:0;width:240px;height:100px}
                </style>
                <div style="top:16350px;background:#17ae56"></div>
                <div style="top:25900px;background:#cf105e"></div>""")
            await page.evaluate("window.scrollTo(0, 400)")
            before = await page.evaluate("[scrollX, scrollY]")
            if asynchronous:
                result = await cdp_async.screenshot(profile, full_page=True, image_format=fmt)
            else:
                result = await asyncio.to_thread(cdp.screenshot, profile, full_page=True, image_format=fmt)
            with Image.open(BytesIO(base64.b64decode(result["data_base64"]))) as image:
                assert image.format == fmt.upper()
                scale = 1.25 if asynchronous else 1
                assert image.height == 26000 * scale
                assert image.width >= 400
                for y, expected in ((16383, (23, 174, 86)), (16384, (23, 174, 86)), (25999, (207, 16, 94))):
                    assert max(abs(a - b) for a, b in zip(image.getpixel((24, int(y * scale))), expected)) <= 3
            assert await page.evaluate("[scrollX, scrollY]") == before
        finally:
            await ctx.close()
