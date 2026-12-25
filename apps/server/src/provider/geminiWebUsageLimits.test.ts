import { describe, expect, it } from "vite-plus/test";

import { geminiWebUsageToLimits } from "./geminiWebUsageLimits.ts";

const checkedAt = "2026-12-20T16:19:00.000Z";

describe("geminiWebUsageToLimits", () => {
  it("shows Gemini's 5-hour and weekly windows", () => {
    const limits = geminiWebUsageToLimits(
      {
        windows: [
          {
            id: "current_5h",
            windowMinutes: 300,
            usedPercent: 5,
            resetsAt: "2026-12-20T21:13:38+02:00",
          },
          { id: "weekly", windowMinutes: 10080, usedPercent: 17.6, resetsAt: null },
        ],
        buckets: [{ id: "None-4", label: "Gemini Pro", usedPercent: 17.6 }],
      },
      checkedAt,
    );
    expect(limits.unavailable).toBeUndefined();
    expect(
      limits.windows.map(({ id, kind, label, usedPercent }) => ({ id, kind, label, usedPercent })),
    ).toEqual([
      { id: "current_5h", kind: "session", label: "Session", usedPercent: 5 },
      { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 17.6 },
    ]);
    expect(limits.windows[0]?.resetsAt).toBe("2026-12-20T19:13:38.000Z");
  });

  it("falls back to the request quota, once per shared pool", () => {
    const limits = geminiWebUsageToLimits(
      {
        windows: [],
        buckets: [
          {
            id: "None-11",
            label: "Gemini Flash",
            usedPercent: 100,
            resetsAt: "2026-12-20T21:45:36+0200",
          },
          {
            id: "None-4",
            label: "Gemini Pro",
            usedPercent: 100,
            resetsAt: "2026-12-20T21:45:36+0200",
          },
        ],
      },
      checkedAt,
    );
    expect(limits.windows.map((window) => [window.label, window.usedPercent])).toEqual([
      ["Gemini Flash", 100],
    ]);
  });

  it("reports an unreadable reply as unavailable", () => {
    const limits = geminiWebUsageToLimits(
      { windows: [], buckets: [], error: "TimeoutError" },
      checkedAt,
    );
    expect(limits.windows).toEqual([]);
    expect(limits.unavailable?.reason).toBe("probeFailed");
    expect(limits.unavailable?.message).toContain("TimeoutError");
  });

  it("classifies signed-out replies as unsupported so retries do not loop", () => {
    const limits = geminiWebUsageToLimits(
      {
        windows: [],
        buckets: [],
        error:
          "WebApiError: Gemini Web is signed out for this account: Google no longer accepts its saved session.",
      },
      checkedAt,
    );
    expect(limits.windows).toEqual([]);
    expect(limits.unavailable?.reason).toBe("unsupported");
    expect(limits.unavailable?.message).toContain("signed out");
  });
});
