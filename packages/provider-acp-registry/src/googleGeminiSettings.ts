import {
  CustomModelSetting,
  TrimmedString,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const DEFAULT_GOOGLE_GEMINI_ACP_BIN = "~/.local/opt/agx/google-provider/agx_acp.py";
export const DEFAULT_GOOGLE_GEMINI_AUTH_METHOD = "google-browser-signin";

export const GoogleGeminiSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting(DEFAULT_GOOGLE_GEMINI_ACP_BIN).pipe(
      Schema.annotateKey({
        title: "AGX ACP bridge script",
        description:
          "Path to the AGX Gemini Web ACP bridge script (defaults to ~/.local/opt/agx/google-provider/agx_acp.py).",
        providerSettingsForm: {
          placeholder: DEFAULT_GOOGLE_GEMINI_ACP_BIN,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    agxHome: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "AGX account directory (AGX_HOME)",
        description:
          "Optional isolated folder for this Google account's cookies and gateway config. Leave blank to auto-isolate per instance.",
        providerSettingsForm: {
          placeholder: "~/.config/agx-google-<instance>",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    gatewayPort: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Local gateway port",
        description:
          "Optional loopback port for this account's local AGX gateway (18080-18999). Leave blank to auto-assign a dedicated port.",
        providerSettingsForm: {
          placeholder: "Auto",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    authMethodId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_GOOGLE_GEMINI_AUTH_METHOD)),
      Schema.annotateKey({
        title: "Authentication method",
        description:
          "Default sign-in method (google-browser-signin for Google account chooser, or google-browser-fresh for a fresh browser profile).",
        providerSettingsForm: {
          placeholder: DEFAULT_GOOGLE_GEMINI_AUTH_METHOD,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "agxHome", "gatewayPort", "authMethodId"],
  },
);
export type GoogleGeminiSettings = typeof GoogleGeminiSettings.Type;
