import * as NodeAssert from "node:assert/strict";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { describe, it } from "@effect/vitest";

import { makeGeminiWebAuth } from "./GeminiWebAuth.ts";

const HOST_PATH = process.env.PATH ?? "";

const TestLayer = Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom);

const helper = (script: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const file = path.join(dir, "helper.sh");
    yield* fs.writeFileString(file, script);
    return { file, log: path.join(dir, "calls.log") };
  });

const settled = (controller: Effect.Success<ReturnType<typeof makeGeminiWebAuth>>) =>
  controller.subscribe("owner").pipe(
    Stream.filter((state) => state.phase === "succeeded" || state.phase === "failed"),
    Stream.runHead,
    Effect.map((state) => (state._tag === "Some" ? state.value : undefined)),
  );

describe("makeGeminiWebAuth", () => {
  it.effect("offers only the Google sign-in and runs the account's helper", () =>
    Effect.gen(function* () {
      const { file, log } = yield* helper('echo "$@" >> "$CALLS"\necho \'{"ok":true}\'\n');
      let signedIn = 0;
      const controller = yield* makeGeminiWebAuth({
        instanceId: ProviderInstanceId.make("gemini_web_test"),
        command: "sh",
        args: [file],
        environment: { PATH: HOST_PATH, CALLS: log },
        onSignedIn: Effect.sync(() => {
          signedIn += 1;
        }),
        onSignedOut: Effect.void,
      });
      const started = yield* controller.start("owner");
      NodeAssert.equal(started.phase, "waiting");
      NodeAssert.deepEqual(
        started.methods?.map((method) => method.name),
        ["Sign in with Google", "Use another Google account"],
      );
      const done = yield* settled(controller);
      NodeAssert.equal(done?.phase, "succeeded");
      NodeAssert.equal(signedIn, 1);
      const fs = yield* FileSystem.FileSystem;
      NodeAssert.equal((yield* fs.readFileString(log)).trim(), "--sign-in");
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.effect(
    "starts from an empty profile for another account, and reports the helper's error",
    () =>
      Effect.gen(function* () {
        const { file, log } = yield* helper(
          'echo "$@" >> "$CALLS"\necho "Browser window was closed before signing in." >&2\nexit 1\n',
        );
        const controller = yield* makeGeminiWebAuth({
          instanceId: ProviderInstanceId.make("gemini_web_test"),
          command: "sh",
          args: [file],
          environment: { PATH: HOST_PATH, CALLS: log },
          onSignedIn: Effect.void,
          onSignedOut: Effect.void,
        });
        yield* controller.start("owner", Effect.void, "gemini-web-other-account");
        const done = yield* settled(controller);
        NodeAssert.equal(done?.phase, "failed");
        NodeAssert.equal(done?.message, "Browser window was closed before signing in.");
        const fs = yield* FileSystem.FileSystem;
        NodeAssert.equal((yield* fs.readFileString(log)).trim(), "--sign-in --fresh");
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );
});
