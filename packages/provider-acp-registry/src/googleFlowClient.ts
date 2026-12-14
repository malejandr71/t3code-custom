import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { GoogleFlowSettings } from "./googleFlowSettings.ts";

export const googleFlowClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("googleFlow"),
  label: "Google Flow",
  featured: true,
  hasDefaultInstance: false,
  badgeLabel: "Flow",
  modelFamilies: ["Gemini Omni ", "Nano Banana ", "Veo ", "Imagen "],
  settingsSchema: GoogleFlowSettings,
  environmentFields: [],
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#1A73E8", dark: "#4DA3FF" },
    paths: [
      // Distinct 4-color Google Flow film-ribbon & play spark mark
      {
        d: "M4 5.5C4 4.12 5.12 3 6.5 3h7.2c.68 0 1.3.38 1.6.99L13.4 7H7.5A1.5 1.5 0 0 0 6 8.5v7A1.5 1.5 0 0 0 7.5 17h1.6l-1.9 4H6.5A2.5 2.5 0 0 1 4 18.5v-13Z",
        fill: { light: "#4285F4", dark: "#4285F4" },
      },
      {
        d: "M10.2 8.2a1 1 0 0 1 1.52-.85l5.9 3.65a1 1 0 0 1 0 1.7l-5.9 3.65a1 1 0 0 1-1.52-.85V8.2Z",
        fill: { light: "#EA4335", dark: "#EA4335" },
      },
      {
        d: "M15.3 3.99c.34-.6 1-.99 1.7-.99h.5A2.5 2.5 0 0 1 20 5.5v4.3l-2.6-1.6V7.5a.5.5 0 0 0-.5-.5h-3.5l1.9-3.01Z",
        fill: { light: "#FBBC05", dark: "#FBBC05" },
      },
      {
        d: "M20 14.2v4.3a2.5 2.5 0 0 1-2.5 2.5H9.1l1.9-4h5.9a.5.5 0 0 0 .5-.5v-.7l2.6-1.6Z",
        fill: { light: "#34A853", dark: "#34A853" },
      },
    ],
  },
});
