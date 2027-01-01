"""Use Moltskin as an antidetect multi-profile backend for `browser-use`.

Requires:
    pip install browser-use langchain-openai
    (Moltskin desktop app or `python run.py` running locally on 127.0.0.1:8765)
"""

import asyncio

from browser_use import Agent, Browser, BrowserConfig
from langchain_openai import ChatOpenAI

from moltskin.client import MoltskinClient


async def main() -> None:
    client = MoltskinClient()
    profile = client.create_profile("browser-use-agent-1", os_family="macos")

    with client.cdp_session(profile["id"]) as cdp_url:
        browser = Browser(config=BrowserConfig(cdp_url=cdp_url))
        agent = Agent(
            task="Open https://news.ycombinator.com and summarize the top 3 posts.",
            llm=ChatOpenAI(model="gpt-4o-mini"),
            browser=browser,
        )
        result = await agent.run()
        print(result)


if __name__ == "__main__":
    asyncio.run(main())
