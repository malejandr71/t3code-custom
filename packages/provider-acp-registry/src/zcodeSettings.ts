import {
  CustomModelSetting,
  TrimmedString,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const DEFAULT_ZCODE_ACP_BIN = "/home/okaab/.local/bin/t3-zcode-acp";
export const DEFAULT_ZCODE_CLI_BIN =
  "/home/okaab/.local/opt/zcode-runtime/node_modules/zcode-app-cli/vendor/zcode.cjs";

export const ZCodeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting(DEFAULT_ZCODE_ACP_BIN).pipe(
      Schema.annotateKey({
        title: "ZCode bridge binary",
        description:
          "Path to the ZCode ACP bridge executable (defaults to t3-zcode-acp which launches zcode app-server --stdio).",
        providerSettingsForm: {
          placeholder: DEFAULT_ZCODE_ACP_BIN,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    zcodeBinaryPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_ZCODE_CLI_BIN)),
      Schema.annotateKey({
        title: "ZCode runtime (ZCODE_BIN)",
        description:
          "Path to the ZCode agent runtime (zcode.cjs or zcode CLI) driven via Z.AI's native ZCode protocol.",
        providerSettingsForm: {
          placeholder: DEFAULT_ZCODE_CLI_BIN,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    authMethodId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Authentication method",
        description:
          "Optional ZCode auth method (defaults to zcode-credentials from `zcode login zai` or ZAI_API_KEY).",
        providerSettingsForm: { placeholder: "zcode-credentials", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "zcodeBinaryPath", "authMethodId"],
  },
);
export type ZCodeSettings = typeof ZCodeSettings.Type;
