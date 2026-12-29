/**
 * Use Moltskin as a drop-in antidetect multi-profile backend for Stagehand / Playwright (TypeScript).
 *
 * Usage:
 *   MOLTSKIN_TOKEN=<token> MOLTSKIN_PROFILE_ID=<id> npx tsx examples/stagehand_stealth.ts
 */
import { Stagehand } from "@browserbasehq/stagehand";

const API_BASE = process.env.MOLTSKIN_API_URL ?? "http://127.0.0.1:8765/api/v1";
const TOKEN = process.env.MOLTSKIN_TOKEN ?? "";
const PROFILE_ID = process.env.MOLTSKIN_PROFILE_ID ?? "";

async function getMoltskinCdpUrl(profileId: string): Promise<string> {
  const headers: Record<string, string> = TOKEN
    ? { Authorization: `Bearer ${TOKEN}` }
    : {};
  await fetch(`${API_BASE}/profiles/${profileId}/launch`, {
    method: "POST",
    headers,
  });
  const res = await fetch(`${API_BASE}/profiles/${profileId}/cdp`, { headers });
  const json = (await res.json()) as { data?: { cdp_url?: string } };
  if (!json.data?.cdp_url) {
    throw new Error(`Failed to resolve Moltskin CDP URL for profile ${profileId}`);
  }
  return json.data.cdp_url;
}

async function main() {
  if (!PROFILE_ID) {
    throw new Error("Set MOLTSKIN_PROFILE_ID to an existing Moltskin profile ID.");
  }
  const cdpUrl = await getMoltskinCdpUrl(PROFILE_ID);

  const stagehand = new Stagehand({
    env: "LOCAL",
    localBrowserLaunchOptions: { cdpUrl },
  });
  await stagehand.init();
  await stagehand.page.goto("https://www.browserscan.net/");
  console.log("Connected to Moltskin stealth kernel:", await stagehand.page.title());
  await stagehand.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
