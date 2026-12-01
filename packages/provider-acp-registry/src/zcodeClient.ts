import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { ZCodeSettings } from "./zcodeSettings.ts";

export const zcodeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("zcode"),
  label: "ZCode",
  featured: true,
  badgeLabel: "Z.AI",
  modelFamilies: ["GLM-", "GLM "],
  settingsSchema: ZCodeSettings,
  environmentFields: [
    {
      name: "ZAI_API_KEY",
      label: "Z.AI / ZCode Lite API key",
      description:
        "Optional. Paste your Z.AI GLM Coding Plan (Lite / Pro / Max) key here, or sign in via `zcode login zai` in your browser.",
      placeholder: "Paste Z.AI Coding Plan API key (optional if using zcode login zai)",
      sensitive: true,
    },
  ],
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#1D4ED8", dark: "#60A5FA" },
    paths: [
      {
        d: "M4 5.5C4 4.67157 4.67157 4 5.5 4H18.5C19.65 4 20.34 5.28 19.7 6.24L10.35 16.5H18.5C19.3284 16.5 20 17.1716 20 18V18.5C20 19.3284 19.3284 20 18.5 20H5.5C4.35 20 3.66 18.72 4.3 17.76L13.65 7.5H5.5C4.67157 7.5 4 6.82843 4 6V5.5Z",
      },
    ],
  },
});
