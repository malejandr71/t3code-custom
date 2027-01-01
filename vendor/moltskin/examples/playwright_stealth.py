"""Use Moltskin as a drop-in antidetect multi-profile backend for Playwright (Python).

Requires:
    pip install playwright
    (Moltskin desktop app or `python run.py` running locally on 127.0.0.1:8765)
"""

from playwright.sync_api import sync_playwright

from moltskin.client import MoltskinClient


def main() -> None:
    client = MoltskinClient()
    profile = client.create_profile("playwright-us-demo", os_family="macos")

    with client.cdp_session(profile["id"]) as cdp_url:
        with sync_playwright() as p:
            browser = p.chromium.connect_over_cdp(cdp_url)
            page = browser.contexts[0].pages[0]
            page.goto("https://www.browserscan.net/", wait_until="domcontentloaded")
            print("Title:", page.title())
            print("navigator.webdriver:", page.evaluate("() => navigator.webdriver"))


if __name__ == "__main__":
    main()
