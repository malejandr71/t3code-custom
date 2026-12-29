/**
 * Moltskin Chromium kernel discovery, verified HTTPS download (fail-closed SHA-256),
 * safe archive extraction, and native capability probing.
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_PATH = path.resolve(__dirname, "..", "kernels_catalog.json");
const CAPABILITY_CORE = "moltskin-disable-local-font-access";
const SHA256_RE = /^[0-9a-f]{64}$/;

export function platformKey() {
  if (process.platform === "darwin") {
    return process.arch === "arm64" ? "macos_arm64" : "macos_x64";
  }
  if (process.platform === "win32") {
    return "windows_x64";
  }
  return "linux_x86_64";
}

export function defaultDataDir() {
  const explicit = (process.env.MOLTSKIN_DATA_DIR || "").trim();
  if (explicit) return path.resolve(explicit.replace(/^~(?=$|[\\/])/, os.homedir()));
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Moltskin");
  }
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "Moltskin");
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(xdg, "Moltskin");
}

export function kernelsDir() {
  return path.join(defaultDataDir(), "kernels");
}

export function loadCatalog() {
  const override = (process.env.MOLTSKIN_KERNELS_CATALOG_PATH || "").trim();
  const target = override || CATALOG_PATH;
  if (!fs.existsSync(target)) return [];
  const raw = JSON.parse(fs.readFileSync(target, "utf8"));
  return Array.isArray(raw.kernels) ? raw.kernels : [];
}

export function recommendedKernelVersion() {
  const catalog = loadCatalog();
  const pkey = platformKey();
  for (const item of catalog) {
    if (item.recommended && item.downloads?.[pkey]?.url) {
      return String(item.version);
    }
  }
  const rec = catalog.find((it) => it.recommended);
  if (rec) return String(rec.version);
  return catalog[0]?.version ? String(catalog[0].version) : "159.0.8154.59";
}

export function probeCapabilities(binaryPath) {
  const resolved = resolveExecutablePath(binaryPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Chromium binary not found: ${resolved}`);
  }
  const stdout = execFileSync(resolved, ["--version", "--moltskin-capabilities"], {
    encoding: "utf8",
    timeout: 15000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const capabilities = new Set(lines.slice(1));
  if (!capabilities.has(CAPABILITY_CORE)) {
    throw new Error(`Binary does not report Moltskin patches (${CAPABILITY_CORE}): ${resolved}`);
  }
  const m = (lines[0] || "").match(/\b\d+(?:\.\d+){3}\b/);
  const version = m ? m[0] : (lines[0] || "").trim();
  return { binary: resolved, version, capabilities };
}

function resolveExecutablePath(p) {
  const abs = path.resolve(String(p).replace(/^~(?=$|[\\/])/, os.homedir()));
  if (process.platform === "darwin" && abs.endsWith(".app")) {
    const branded = path.join(abs, "Contents", "MacOS", "Moltskin Browser");
    if (fs.existsSync(branded)) return branded;
    return path.join(abs, "Contents", "MacOS", "Chromium");
  }
  return abs;
}

function candidateSystemBinaries() {
  const out = [];
  const envBin = (process.env.MOLTSKIN_CHROMIUM_BINARY || "").trim();
  if (envBin) out.push(resolveExecutablePath(envBin));

  if (process.platform === "darwin") {
    out.push(
      "/Applications/Moltskin.app/Contents/Resources/Moltskin Browser.app/Contents/MacOS/Moltskin Browser",
      "/Applications/Moltskin.app/Contents/Resources/Moltskin Browser.app/Contents/MacOS/Chromium",
      path.join(os.homedir(), "chromium-baseline", "src", "out", "Moltskin", "Chromium.app", "Contents", "MacOS", "Chromium"),
    );
  } else if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    out.push(
      path.join(localApp, "Programs", "Moltskin", "Browser", "chrome.exe"),
      path.join(localApp, "Moltskin", "Browser", "chrome.exe"),
      path.join(localApp, "Moltskin", "Chromium", "chrome.exe"),
    );
  } else {
    out.push(
      "/opt/moltskin/browser/chrome",
      path.join(os.homedir(), "chromium-baseline", "src", "out", "MoltskinLocation", "chrome"),
    );
  }
  return out;
}

function findBinaryInDir(dir) {
  if (!fs.existsSync(dir)) return null;
  const relCandidates =
    process.platform === "darwin"
      ? [
          path.join("Moltskin Browser.app", "Contents", "MacOS", "Moltskin Browser"),
          path.join("Moltskin Browser.app", "Contents", "MacOS", "Chromium"),
          path.join("Chromium.app", "Contents", "MacOS", "Chromium"),
        ]
      : process.platform === "win32"
        ? [path.join("Browser", "chrome.exe"), "chrome.exe"]
        : [path.join("chrome", "chrome"), "chrome"];

  for (const rel of relCandidates) {
    const direct = path.join(dir, rel);
    if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
  }
  // Check one subdirectory level down
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const rel of relCandidates) {
      const nested = path.join(dir, entry.name, rel);
      if (fs.existsSync(nested) && fs.statSync(nested).isFile()) return nested;
    }
  }
  return null;
}

export function discoverInstalledKernels() {
  const builds = new Map();
  for (const cand of candidateSystemBinaries()) {
    if (!fs.existsSync(cand)) continue;
    try {
      const b = probeCapabilities(cand);
      if (!builds.has(b.version)) builds.set(b.version, b);
    } catch {
      // skip invalid candidate
    }
  }
  const kdir = kernelsDir();
  if (fs.existsSync(kdir)) {
    for (const entry of fs.readdirSync(kdir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const bin = findBinaryInDir(path.join(kdir, entry.name));
      if (!bin) continue;
      try {
        const b = probeCapabilities(bin);
        if (!builds.has(b.version)) builds.set(b.version, b);
      } catch {
        // skip broken dir
      }
    }
  }
  return builds;
}

export function resolveKernel(version = "") {
  const builds = discoverInstalledKernels();
  const req = String(version || "").trim();
  if (req) {
    const exact = builds.get(req);
    if (!exact) throw new Error(`Moltskin Chromium ${req} is not installed. Run \`npx moltskin install --version ${req}\`.`);
    return exact;
  }
  const rec = recommendedKernelVersion();
  if (builds.has(rec)) return builds.get(rec);
  const versions = [...builds.keys()].sort((a, b) => {
    const pa = a.split(".").map(Number);
    const pb = b.split(".").map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const diff = (pb[i] || 0) - (pa[i] || 0);
      if (diff !== 0) return diff;
    }
    return 0;
  });
  if (versions.length > 0) return builds.get(versions[0]);
  throw new Error("No Moltskin Chromium kernel installed. Run `npx moltskin install` or set MOLTSKIN_CHROMIUM_BINARY.");
}

function downloadWithSha256(url, destFile, onProgress, redirectsLeft = 8) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    if (parsed.protocol === "file:") {
      const srcPath = fileURLToPath(parsed);
      const hash = crypto.createHash("sha256");
      const rs = fs.createReadStream(srcPath);
      const ws = fs.createWriteStream(destFile);
      rs.on("data", (chunk) => hash.update(chunk));
      rs.on("error", reject);
      ws.on("error", reject);
      ws.on("finish", () => resolve(hash.digest("hex")));
      rs.pipe(ws);
      return;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      reject(new Error(`Unsupported download protocol: ${parsed.protocol}`));
      return;
    }
    const mod = parsed.protocol === "https:" ? https : http;
    const req = mod.get(url, { headers: { "User-Agent": "Moltskin-JS/1.0" } }, (res) => {
      const status = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) {
          reject(new Error("Too many HTTP redirects while downloading kernel"));
          return;
        }
        const nextUrl = new URL(res.headers.location, url).toString();
        downloadWithSha256(nextUrl, destFile, onProgress, redirectsLeft - 1).then(resolve, reject);
        return;
      }
      if (status !== 200) {
        res.resume();
        reject(new Error(`Kernel download failed with HTTP ${status} (${url})`));
        return;
      }
      const total = Number(res.headers["content-length"] || 0);
      let downloaded = 0;
      const hash = crypto.createHash("sha256");
      const ws = fs.createWriteStream(destFile);
      res.on("data", (chunk) => {
        downloaded += chunk.length;
        hash.update(chunk);
        if (onProgress) onProgress("downloading", downloaded, total);
      });
      res.on("error", (err) => {
        ws.destroy();
        reject(err);
      });
      ws.on("error", reject);
      ws.on("finish", () => resolve(hash.digest("hex")));
      res.pipe(ws);
    });
    req.on("error", reject);
    req.setTimeout(60000, () => {
      req.destroy(new Error("Kernel download timed out"));
    });
  });
}

function assertSafeEntryNames(names) {
  for (const rawName of names) {
    const name = rawName.trim();
    if (!name) continue;
    const norm = name.replace(/\\/g, "/");
    if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm) || norm.split("/").includes("..")) {
      throw new Error(`Unsafe archive entry blocked: ${name}`);
    }
  }
}

function safeExtractArchive(archivePath, stageDir) {
  const lower = archivePath.toLowerCase();
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
    const listing = execFileSync("tar", ["-tzf", archivePath], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    assertSafeEntryNames(listing.split(/\r?\n/));
    execFileSync("tar", ["-xzf", archivePath, "-C", stageDir], { stdio: "ignore" });
  } else if (lower.endsWith(".zip")) {
    const listing = execFileSync("tar", ["-tf", archivePath], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    assertSafeEntryNames(listing.split(/\r?\n/));
    execFileSync("tar", ["-xf", archivePath, "-C", stageDir], { stdio: "ignore" });
  } else {
    throw new Error(`Unsupported kernel archive format: ${path.basename(archivePath)}`);
  }
}

export async function installKernel(version = "", options = {}) {
  const targetVer = String(version || "").trim() || recommendedKernelVersion();
  const force = Boolean(options.force);
  const showProgress = options.showProgress !== false;

  if (!force) {
    try {
      return resolveKernel(targetVer);
    } catch {
      // proceed with download
    }
  }

  const pkey = platformKey();
  const entry = loadCatalog().find((it) => String(it.version) === targetVer);
  if (!entry) {
    throw new Error(`Chromium ${targetVer} is not in Moltskin's kernel catalog.`);
  }
  const meta = entry.downloads?.[pkey] || {};
  const url = String(options.downloadUrl || meta.url || "").trim();
  const expectedSha = String(options.sha256 || meta.sha256 || "").trim().toLowerCase();

  if (!url) {
    throw new Error(`No prebuilt Chromium ${targetVer} archive is published yet for ${pkey}.`);
  }
  if (!SHA256_RE.test(expectedSha)) {
    throw new Error("A valid 64-character SHA-256 digest is required (fail-closed verification).");
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `moltskin-kernel-${targetVer}-`));
  try {
    const fileName = path.basename(new URL(url).pathname) || `moltskin-kernel-${targetVer}.tar.gz`;
    const archivePath = path.join(tmpDir, fileName);
    const stageDir = path.join(tmpDir, "stage");
    fs.mkdirSync(stageDir, { recursive: true });

    if (showProgress) {
      process.stderr.write(`[moltskin] Installing Chromium ${targetVer} for ${pkey}...\n`);
    }
    const actualSha = await downloadWithSha256(url, archivePath, (_stage, done, total) => {
      if (!showProgress) return;
      const doneMb = (done / (1024 * 1024)).toFixed(1);
      if (total > 0) {
        const totMb = (total / (1024 * 1024)).toFixed(1);
        const pct = ((done / total) * 100).toFixed(1).padStart(5, " ");
        process.stderr.write(`\r[moltskin] Downloading: ${pct}% (${doneMb} / ${totMb} MB)`);
      } else {
        process.stderr.write(`\r[moltskin] Downloading: ${doneMb} MB`);
      }
    });

    if (showProgress) process.stderr.write("\n[moltskin] Verifying SHA-256 digest...\n");
    if (actualSha.toLowerCase() !== expectedSha) {
      throw new Error(`SHA-256 mismatch for ${targetVer}: expected ${expectedSha.slice(0, 12)}..., got ${actualSha.slice(0, 12)}...`);
    }

    if (showProgress) process.stderr.write("[moltskin] Extracting & probing native capabilities...\n");
    safeExtractArchive(archivePath, stageDir);

    const bin = findBinaryInDir(stageDir);
    if (!bin) {
      throw new Error("Extracted kernel archive did not contain a Chromium binary.");
    }
    const probed = probeCapabilities(bin);
    if (probed.version !== targetVer) {
      throw new Error(`Kernel version mismatch: expected ${targetVer}, probed ${probed.version}`);
    }

    const destDir = path.join(kernelsDir(), targetVer);
    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    if (fs.existsSync(destDir)) {
      fs.rmSync(destDir, { recursive: true, force: true });
    }
    fs.cpSync(stageDir, destDir, { recursive: true, verbatimSymlinks: true });

    if (showProgress) {
      process.stderr.write(`[moltskin] Chromium ${probed.version} ready (${probed.capabilities.size} capabilities).\n`);
    }
    return resolveKernel(targetVer);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function ensureKernel(version = "", options = {}) {
  const autoInstall = options.autoInstall !== false;
  try {
    return resolveKernel(version);
  } catch (err) {
    if (!autoInstall) throw err;
  }
  return installKernel(version, options);
}
