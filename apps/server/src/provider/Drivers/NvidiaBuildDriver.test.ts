import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";
import { DEFAULT_NVIDIA_BUILD_BASE_URL } from "@t3tools/contracts";

import { NvidiaBuildDriver } from "./NvidiaBuildDriver.ts";

describe("NvidiaBuildDriver", () => {
  it("exposes Nvidia Build metadata and default settings", () => {
    NodeAssert.equal(NvidiaBuildDriver.driverKind, "nvidiaBuild");
    NodeAssert.equal(NvidiaBuildDriver.metadata.displayName, "Nvidia Build");
    NodeAssert.equal(NvidiaBuildDriver.metadata.hasDefaultInstance, true);
    NodeAssert.equal(NvidiaBuildDriver.metadata.supportsMultipleInstances, true);

    const defaults = NvidiaBuildDriver.defaultConfig();
    NodeAssert.equal(defaults.enabled, false);
    NodeAssert.equal(defaults.apiKey, "");
    NodeAssert.equal(defaults.baseUrl, DEFAULT_NVIDIA_BUILD_BASE_URL);
    NodeAssert.deepEqual(defaults.customModels, []);
  });
});
