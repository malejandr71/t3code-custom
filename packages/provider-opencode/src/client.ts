import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { OpenCode2Settings, OpenCodeSettings } from "./settings.ts";

export const openCodeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("opencode"),
  label: "OpenCode",
  acpRegistryAgentIds: ["opencode"],
  settingsSchema: OpenCodeSettings,
  icon: {
    viewBox: "0 0 32 40",
    fill: { light: "#211E1E", dark: "#F1ECEC" },
    paths: [
      { d: "M24 32H8V16H24V32Z", fill: { light: "#CFCECD", dark: "#4B4646" } },
      { d: "M24 8H8V32H24V8ZM32 40H0V0H32V40Z" },
    ],
  },
});

export const openCode2Client = defineProviderClient({
  driverKind: ProviderDriverKind.make("opencode2"),
  label: "OpenCode 2",
  badgeLabel: "v2",
  acpRegistryAgentIds: ["opencode-v2"],
  settingsSchema: OpenCode2Settings,
  icon: {
    viewBox: "0 0 32 40",
    fill: { light: "#18181B", dark: "#FAFAFA" },
    paths: [
      { d: "M24 32H8V16H24V32Z", fill: { light: "#3B82F6", dark: "#60A5FA" } },
      { d: "M24 8H8V32H24V8ZM32 40H0V0H32V40Z" },
    ],
  },
});
