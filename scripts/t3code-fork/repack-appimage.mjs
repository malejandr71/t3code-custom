#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const HOME_DIR = process.env.T3CODE_REAL_HOME || process.env.HOME || "/home/okaab";
const T3_OPT_DIR = path.join(HOME_DIR, ".local", "opt", "t3code");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--base" && argv[i + 1]) args.base = argv[++i];
    else if (a === "--dist" && argv[i + 1]) args.dist = argv[++i];
    else if (a === "--out" && argv[i + 1]) args.out = argv[++i];
  }
  return args;
}

function findLatestBaseAppImage() {
  if (!fs.existsSync(T3_OPT_DIR)) {
    throw new Error(`T3 Code opt directory not found: ${T3_OPT_DIR}`);
  }
  const candidates = fs
    .readdirSync(T3_OPT_DIR)
    .filter((f) => /^T3-Code-.*-original\.AppImage\.bak$/.test(f))
    .map((f) => {
      const full = path.join(T3_OPT_DIR, f);
      return { full, mtimeMs: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (candidates.length === 0) {
    throw new Error(`No base T3-Code-*-original.AppImage.bak found in ${T3_OPT_DIR}`);
  }
  return candidates[0].full;
}

function detectSquashfsOffset(appImagePath) {
  try {
    const out = execFileSync(appImagePath, ["--appimage-offset"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const parsed = Number.parseInt(out, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  } catch {
    // Fall back to scanning for the SquashFS magic bytes ("hsqs").
  }

  const magic = Buffer.from("hsqs", "ascii");
  const fd = fs.openSync(appImagePath, "r");
  try {
    const maxScan = Math.min(fs.fstatSync(fd).size, 4 * 1024 * 1024);
    const buf = Buffer.alloc(maxScan);
    fs.readSync(fd, buf, 0, maxScan, 0);
    let idx = 0;
    while ((idx = buf.indexOf(magic, idx)) !== -1) {
      // SquashFS v4 superblock has s_major == 4 at offset +28 (little-endian uint16)
      if (idx + 32 <= buf.length && buf.readUInt16LE(idx + 28) === 4) {
        return idx;
      }
      idx += 1;
    }
  } finally {
    fs.closeSync(fd);
  }
  throw new Error(`Could not detect SquashFS offset in ${appImagePath}`);
}

const cli = parseArgs(process.argv.slice(2));
const ORIG_APPIMAGE = cli.base || findLatestBaseAppImage();
const OUT_APPIMAGE = cli.out || path.join(T3_OPT_DIR, "T3-Code-x86_64.AppImage.new");
const NEW_SERVER_DIST = cli.dist || path.join(REPO_ROOT, "apps", "server", "dist");
const BLOCK_SIZE = 4 * 1024 * 1024;
const WORK_DIR = `/tmp/t3-repack-${Date.now()}`;

if (!fs.existsSync(ORIG_APPIMAGE)) {
  throw new Error(`Base AppImage not found: ${ORIG_APPIMAGE}`);
}
if (!fs.existsSync(NEW_SERVER_DIST)) {
  throw new Error(`Built server dist not found: ${NEW_SERVER_DIST}`);
}

const ELF_OFFSET = detectSquashfsOffset(ORIG_APPIMAGE);
console.log(`Base AppImage: ${ORIG_APPIMAGE} (SquashFS offset: ${ELF_OFFSET})`);

fs.mkdirSync(WORK_DIR, { recursive: true });
const squashDir = path.join(WORK_DIR, "squashfs-root");

try {
  console.log("[1/5] Extracting original AppImage squashfs...");
  execFileSync("unsquashfs", ["-o", String(ELF_OFFSET), "-d", squashDir, ORIG_APPIMAGE], {
    stdio: "inherit",
  });

  console.log("[2/5] Surgically replacing apps/server/dist inside resources/app.asar...");
  const asarPath = path.join(squashDir, "resources", "app.asar");
  const origAsar = fs.readFileSync(asarPath);

  const headerSize = origAsar.readUInt32LE(4);
  const headerStrLen = origAsar.readUInt32LE(12);
  const headerJson = JSON.parse(origAsar.subarray(16, 16 + headerStrLen).toString("utf8"));
  const origDataOffset = 8 + headerSize;

  function sha256(buf) {
    return crypto.createHash("sha256").update(buf).digest("hex");
  }

  function makeIntegrity(buf) {
    const blocks = [];
    for (let i = 0; i < buf.length; i += BLOCK_SIZE) {
      blocks.push(sha256(buf.subarray(i, Math.min(i + BLOCK_SIZE, buf.length))));
    }
    return {
      algorithm: "SHA256",
      hash: sha256(buf),
      blockSize: BLOCK_SIZE,
      blocks: blocks.length > 0 ? blocks : [sha256(Buffer.alloc(0))],
    };
  }

  const dataChunks = [];
  let nextOffset = 0;

  function appendData(buf) {
    const offset = String(nextOffset);
    dataChunks.push(buf);
    nextOffset += buf.length;
    return { offset, size: buf.length };
  }

  function copyTreeFromOrig(node) {
    if (node.files) {
      const files = {};
      for (const [k, v] of Object.entries(node.files)) {
        files[k] = copyTreeFromOrig(v);
      }
      return { files };
    }
    if (node.unpacked || node.link) {
      return { ...node };
    }
    const origOff = Number(node.offset);
    const buf = origAsar.subarray(origDataOffset + origOff, origDataOffset + origOff + node.size);
    const { offset, size } = appendData(buf);
    return { ...node, offset, size };
  }

  function buildTreeFromDisk(dir) {
    const files = {};
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name.endsWith(".map")) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        files[e.name] = buildTreeFromDisk(full);
      } else if (e.isFile()) {
        const buf = fs.readFileSync(full);
        const st = fs.statSync(full);
        const { offset, size } = appendData(buf);
        const entry = {
          size,
          offset,
          integrity: makeIntegrity(buf),
        };
        if ((st.mode & 0o111) !== 0) {
          entry.executable = true;
        }
        files[e.name] = entry;
      }
    }
    return { files };
  }

  function rebuildNode(node, relParts) {
    const rel = relParts.join("/");
    if (rel === "apps/server/dist") {
      return buildTreeFromDisk(NEW_SERVER_DIST);
    }
    if (node.files) {
      const files = {};
      for (const [k, v] of Object.entries(node.files)) {
        files[k] = rebuildNode(v, [...relParts, k]);
      }
      return { files };
    }
    return copyTreeFromOrig(node);
  }

  const newHeaderJson = rebuildNode(headerJson, []);
  const newHeaderStr = Buffer.from(JSON.stringify(newHeaderJson), "utf8");
  const padLen = (4 - (newHeaderStr.length % 4)) % 4;
  const newHeaderStrPadded = Buffer.concat([newHeaderStr, Buffer.alloc(padLen)]);

  const headerBuf = Buffer.alloc(16);
  headerBuf.writeUInt32LE(4, 0);
  headerBuf.writeUInt32LE(8 + newHeaderStrPadded.length, 4);
  headerBuf.writeUInt32LE(4 + newHeaderStrPadded.length, 8);
  headerBuf.writeUInt32LE(newHeaderStr.length, 12);

  const outFd = fs.openSync(asarPath, "w");
  fs.writeSync(outFd, headerBuf);
  fs.writeSync(outFd, newHeaderStrPadded);
  for (const chunk of dataChunks) {
    fs.writeSync(outFd, chunk);
  }
  fs.closeSync(outFd);
  console.log(`  Wrote new app.asar (${(fs.statSync(asarPath).size / (1024 * 1024)).toFixed(1)} MB)`);

  console.log("[3/5] Clearing stale server-compile-cache...");
  fs.rmSync(path.join(squashDir, "resources", "server-compile-cache"), {
    recursive: true,
    force: true,
  });

  console.log("[4/5] Building new zstd squashfs...");
  const newSqfs = path.join(WORK_DIR, "new.sqfs");
  execFileSync(
    "mksquashfs",
    [squashDir, newSqfs, "-comp", "zstd", "-b", "131072", "-noappend", "-root-owned", "-no-progress"],
    { stdio: "inherit" },
  );

  console.log("[5/5] Prepending original ELF runtime header...");
  const origFd = fs.openSync(ORIG_APPIMAGE, "r");
  const elfHeader = Buffer.alloc(ELF_OFFSET);
  fs.readSync(origFd, elfHeader, 0, ELF_OFFSET, 0);
  fs.closeSync(origFd);

  const appOut = fs.openSync(OUT_APPIMAGE, "w");
  fs.writeSync(appOut, elfHeader);
  const sqfsBuf = fs.readFileSync(newSqfs);
  fs.writeSync(appOut, sqfsBuf);
  fs.closeSync(appOut);
  fs.chmodSync(OUT_APPIMAGE, 0o755);

  console.log(
    `DONE! Wrote ${OUT_APPIMAGE} (${(fs.statSync(OUT_APPIMAGE).size / (1024 * 1024)).toFixed(1)} MB)`,
  );
} finally {
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
}
