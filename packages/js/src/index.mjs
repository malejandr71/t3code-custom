import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "package.json"), "utf8"));

export const VERSION = pkg.version;
export {
  defaultDataDir,
  discoverInstalledKernels,
  ensureKernel,
  installKernel,
  kernelsDir,
  loadCatalog,
  platformKey,
  probeCapabilities,
  recommendedKernelVersion,
  resolveKernel,
} from "./kernels.mjs";
export { launchBrowser, MoltskinBrowser } from "./launcher.mjs";
export { loadOrCreateFingerprint } from "./presets.mjs";
export { ProxyBridge, resolveProxy } from "./proxy-bridge.mjs";
