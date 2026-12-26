// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Plain async quota probe: reads the Kimi CLI credential files under the user's home and calls Kimi's OAuth and usage endpoints.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import { clampPercent, makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";

const KIMI_OAUTH_CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
const DEFAULT_KIMI_OAUTH_HOST = "https://auth.kimi.com";
const DEFAULT_KIMI_BASE_URL = "https://api.kimi.com/coding/v1";
const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const MONTH_MINS = 30 * 24 * 60;

interface KimiCredentialFile {
  readonly access_token?: string;
  readonly accessToken?: string;
  readonly refresh_token?: string;
  readonly refreshToken?: string;
  readonly expires_at?: number;
}

interface KimiQuotaEntry {
  readonly used_ratio?: number | string;
  readonly reset_time?: string;
}

interface KimiUsagesPayload {
  readonly usages?: {
    readonly limit_5h?: KimiQuotaEntry;
    readonly limit_7d?: KimiQuotaEntry;
    readonly limit_month_code?: KimiQuotaEntry;
    readonly limit_month_total?: KimiQuotaEntry;
  };
}

function parseRatio(value: number | string | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

async function readKimiCredentials(
  environment: NodeJS.ProcessEnv,
  nowMs: number,
): Promise<{
  readonly accessToken?: string;
  readonly refreshToken?: string;
  readonly expired: boolean;
} | null> {
  const home = environment.HOME?.trim() || NodeOS.homedir();
  const kimiHome = environment.KIMI_CODE_HOME?.trim() || NodePath.join(home, ".kimi-code");
  const credDir = NodePath.join(kimiHome, "credentials");
  let files: string[];
  try {
    files = (await NodeFSP.readdir(credDir)).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return null;
  }
  for (const file of files) {
    try {
      const raw = await NodeFSP.readFile(NodePath.join(credDir, file), "utf8");
      const parsed = JSON.parse(raw) as KimiCredentialFile;
      const accessToken = parsed.access_token || parsed.accessToken;
      const refreshToken = parsed.refresh_token || parsed.refreshToken;
      if (!accessToken && !refreshToken) continue;
      const expiresAtMs =
        typeof parsed.expires_at === "number"
          ? parsed.expires_at > 1e12
            ? parsed.expires_at
            : parsed.expires_at * 1000
          : 0;
      const expired = !accessToken || (expiresAtMs > 0 && expiresAtMs <= nowMs + 60_000);
      return {
        ...(accessToken ? { accessToken } : {}),
        ...(refreshToken ? { refreshToken } : {}),
        expired,
      };
    } catch {
      continue;
    }
  }
  return null;
}

async function refreshKimiAccessToken(
  refreshToken: string,
  environment: NodeJS.ProcessEnv,
): Promise<string | null> {
  const oauthHost = (
    environment.KIMI_CODE_OAUTH_HOST?.trim() ||
    environment.KIMI_OAUTH_HOST?.trim() ||
    DEFAULT_KIMI_OAUTH_HOST
  ).replace(/\/+$/, "");
  const body = new URLSearchParams({
    client_id: KIMI_OAUTH_CLIENT_ID,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  const response = await fetch(`${oauthHost}/api/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: body.toString(),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) return null;
  const data = (await response.json()) as { readonly access_token?: string };
  return typeof data.access_token === "string" && data.access_token.trim().length > 0
    ? data.access_token.trim()
    : null;
}

async function fetchKimiUsagesWithToken(
  token: string,
  baseUrl: string,
): Promise<{ readonly status: number; readonly payload?: KimiUsagesPayload }> {
  const response = await fetch(`${baseUrl}/usages`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) return { status: response.status };
  return { status: response.status, payload: (await response.json()) as KimiUsagesPayload };
}

export async function fetchKimiCodeUsageLimits(
  environment: NodeJS.ProcessEnv,
  checkedAt: string,
  nowMs: number,
): Promise<ServerProviderUsageLimits | null> {
  const creds = await readKimiCredentials(environment, nowMs);
  if (!creds) return null;

  const baseUrl = (environment.KIMI_CODE_BASE_URL?.trim() || DEFAULT_KIMI_BASE_URL).replace(
    /\/+$/,
    "",
  );
  let token = creds.accessToken;

  if (creds.expired && creds.refreshToken) {
    token = (await refreshKimiAccessToken(creds.refreshToken, environment)) ?? token;
  }
  if (!token) return null;

  let result = await fetchKimiUsagesWithToken(token, baseUrl).catch(() => null);
  if (result?.status === 401 && creds.refreshToken) {
    const refreshed = await refreshKimiAccessToken(creds.refreshToken, environment).catch(
      () => null,
    );
    if (refreshed) {
      result = await fetchKimiUsagesWithToken(refreshed, baseUrl).catch(() => null);
    }
  }
  if (!result || result.status !== 200 || !result.payload?.usages) return null;

  const usages = result.payload.usages;
  const windows: ServerProviderUsageWindow[] = [];

  const pushWindow = (
    id: string,
    kind: ServerProviderUsageWindow["kind"],
    label: string,
    windowDurationMins: number,
    entry: KimiQuotaEntry | undefined,
  ) => {
    if (!entry) return;
    const ratio = parseRatio(entry.used_ratio);
    if (ratio === null) return;
    const usedPercent = clampPercent(ratio <= 1.05 ? ratio * 100 : ratio);
    const resetsAt =
      typeof entry.reset_time === "string" && entry.reset_time.trim().length > 0
        ? entry.reset_time.trim()
        : undefined;
    windows.push({
      id,
      kind,
      label,
      usedPercent,
      windowDurationMins,
      ...(resetsAt ? { resetsAt } : {}),
    });
  };

  pushWindow("kimi_5h", "session", "Session (5h)", SESSION_MINS, usages.limit_5h);
  pushWindow("kimi_7d", "weekly", "Weekly", WEEK_MINS, usages.limit_7d);
  pushWindow("kimi_month_code", "monthly", "Monthly Code", MONTH_MINS, usages.limit_month_code);
  pushWindow("kimi_month_total", "monthly", "Monthly Total", MONTH_MINS, usages.limit_month_total);

  if (windows.length === 0) return null;
  return makeUsageLimits({ checkedAt, windows });
}
