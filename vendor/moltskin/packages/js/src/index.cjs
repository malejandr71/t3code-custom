"use strict";

const pkg = require("../package.json");

let modPromise = null;
function loadEsm() {
  if (!modPromise) {
    modPromise = import("./index.mjs");
  }
  return modPromise;
}

module.exports = {
  VERSION: pkg.version,
  async launchBrowser(options) {
    const m = await loadEsm();
    return m.launchBrowser(options);
  },
  async installKernel(version, options) {
    const m = await loadEsm();
    return m.installKernel(version, options);
  },
  async ensureKernel(version, options) {
    const m = await loadEsm();
    return m.ensureKernel(version, options);
  },
  async resolveKernel(version) {
    const m = await loadEsm();
    return m.resolveKernel(version);
  },
  async discoverInstalledKernels() {
    const m = await loadEsm();
    return m.discoverInstalledKernels();
  },
  async resolveProxy(proxyUrl) {
    const m = await loadEsm();
    return m.resolveProxy(proxyUrl);
  },
  async defaultDataDir() {
    const m = await loadEsm();
    return m.defaultDataDir();
  },
  async kernelsDir() {
    const m = await loadEsm();
    return m.kernelsDir();
  },
  async loadCatalog() {
    const m = await loadEsm();
    return m.loadCatalog();
  },
  async platformKey() {
    const m = await loadEsm();
    return m.platformKey();
  },
  async probeCapabilities(binaryPath) {
    const m = await loadEsm();
    return m.probeCapabilities(binaryPath);
  },
  async recommendedKernelVersion() {
    const m = await loadEsm();
    return m.recommendedKernelVersion();
  },
  async loadOrCreateFingerprint(profileDir, options) {
    const m = await loadEsm();
    return m.loadOrCreateFingerprint(profileDir, options);
  },
  async getClasses() {
    const m = await loadEsm();
    return { MoltskinBrowser: m.MoltskinBrowser, ProxyBridge: m.ProxyBridge };
  },
};
