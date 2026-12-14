import {
  CustomModelSetting,
  TrimmedString,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const DEFAULT_GOOGLE_FLOW_ACP_BIN = "~/.t3/plugins/local/google-flow/scripts/gflow_acp.py";
export const DEFAULT_GOOGLE_FLOW_AUTH_METHOD = "google-flow-browser-signin";

export const GoogleFlowSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    profile: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Google Flow profile name",
        description:
          "Isolated gflow-cli profile name for this Google account (passed as --profile). Leave blank to derive automatically from the instance ID.",
        providerSettingsForm: {
          placeholder: "Auto (from instance ID)",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    accountEmail: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Expected Google account email",
        description:
          "Optional email address asserted during sign-in (--account) and shown on the provider card.",
        providerSettingsForm: {
          placeholder: "name@gmail.com",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    outputDir: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Default output directory",
        description:
          "Optional folder for generated images and videos. Leave blank to save under <workspace>/google-flow-outputs.",
        providerSettingsForm: {
          placeholder: "<workspace>/google-flow-outputs",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    browser: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("auto")),
      Schema.annotateKey({
        title: "Sign-in browser strategy",
        description:
          "Browser strategy for `gflow auth login`: auto (Chrome if installed, else Playwright Chromium), chrome, or internal.",
        providerSettingsForm: {
          placeholder: "auto",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    binaryPath: makeBinaryPathSetting(DEFAULT_GOOGLE_FLOW_ACP_BIN).pipe(
      Schema.annotateKey({
        title: "Google Flow ACP bridge script",
        description:
          "Path to the Google Flow ACP bridge script (auto-provisioned at ~/.t3/plugins/local/google-flow/scripts/gflow_acp.py).",
        providerSettingsForm: {
          placeholder: DEFAULT_GOOGLE_FLOW_ACP_BIN,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    authMethodId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_GOOGLE_FLOW_AUTH_METHOD)),
      Schema.annotateKey({
        title: "Authentication method",
        description:
          "Default sign-in method (google-flow-browser-signin for Chrome, or google-flow-browser-auto).",
        providerSettingsForm: {
          placeholder: DEFAULT_GOOGLE_FLOW_AUTH_METHOD,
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
    order: ["profile", "accountEmail", "outputDir", "browser", "binaryPath", "authMethodId"],
  },
);
export type GoogleFlowSettings = typeof GoogleFlowSettings.Type;
