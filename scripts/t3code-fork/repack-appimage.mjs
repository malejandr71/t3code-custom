#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const REPO_ROOT = NodePath.resolve(__dirname, "..", "..");
const HOME_DIR = process.env.T3CODE_REAL_HOME || process.env.HOME || "/home/okaab";
const T3_OPT_DIR = NodePath.join(HOME_DIR, ".local", "opt", "t3code");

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
  if (!NodeFS.existsSync(T3_OPT_DIR)) {
    throw new Error(`T3 Code opt directory not found: ${T3_OPT_DIR}`);
  }
  const candidates = NodeFS.readdirSync(T3_OPT_DIR)
    .filter((f) => /^T3-Code-.*-original\.AppImage\.bak$/.test(f))
    .map((f) => {
      const full = NodePath.join(T3_OPT_DIR, f);
      return { full, mtimeMs: NodeFS.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (candidates.length === 0) {
    throw new Error(`No base T3-Code-*-original.AppImage.bak found in ${T3_OPT_DIR}`);
  }
  return candidates[0].full;
}

function detectSquashfsOffset(appImagePath) {
  try {
    const out = NodeChildProcess.execFileSync(appImagePath, ["--appimage-offset"], {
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
  const fd = NodeFS.openSync(appImagePath, "r");
  try {
    const maxScan = Math.min(NodeFS.fstatSync(fd).size, 4 * 1024 * 1024);
    const buf = Buffer.alloc(maxScan);
    NodeFS.readSync(fd, buf, 0, maxScan, 0);
    let idx = 0;
    while ((idx = buf.indexOf(magic, idx)) !== -1) {
      // SquashFS v4 superblock has s_major == 4 at offset +28 (little-endian uint16)
      if (idx + 32 <= buf.length && buf.readUInt16LE(idx + 28) === 4) {
        return idx;
      }
      idx += 1;
    }
  } finally {
    NodeFS.closeSync(fd);
  }
  throw new Error(`Could not detect SquashFS offset in ${appImagePath}`);
}

const cli = parseArgs(process.argv.slice(2));
const ORIG_APPIMAGE = cli.base || findLatestBaseAppImage();
const OUT_APPIMAGE = cli.out || NodePath.join(T3_OPT_DIR, "T3-Code-x86_64.AppImage.new");
const NEW_SERVER_DIST = cli.dist || NodePath.join(REPO_ROOT, "apps", "server", "dist");
const NEW_WEB_DIST = NodePath.join(REPO_ROOT, "apps", "web", "dist");
const BLOCK_SIZE = 4 * 1024 * 1024;
const WORK_DIR = `/tmp/t3-repack-${Date.now()}`;

if (!NodeFS.existsSync(ORIG_APPIMAGE)) {
  throw new Error(`Base AppImage not found: ${ORIG_APPIMAGE}`);
}
if (!NodeFS.existsSync(NEW_SERVER_DIST)) {
  throw new Error(`Built server dist not found: ${NEW_SERVER_DIST}`);
}

const ELF_OFFSET = detectSquashfsOffset(ORIG_APPIMAGE);
console.log(`Base AppImage: ${ORIG_APPIMAGE} (SquashFS offset: ${ELF_OFFSET})`);

NodeFS.mkdirSync(WORK_DIR, { recursive: true });
const squashDir = NodePath.join(WORK_DIR, "squashfs-root");

try {
  console.log("[1/5] Extracting original AppImage squashfs...");
  NodeChildProcess.execFileSync(
    "unsquashfs",
    ["-o", String(ELF_OFFSET), "-d", squashDir, ORIG_APPIMAGE],
    {
      stdio: "inherit",
    },
  );

  console.log("[2/5] Surgically replacing apps/server/dist inside resources/app.asar...");
  const asarPath = NodePath.join(squashDir, "resources", "app.asar");
  const origAsar = NodeFS.readFileSync(asarPath);

  const headerSize = origAsar.readUInt32LE(4);
  const headerStrLen = origAsar.readUInt32LE(12);
  const headerJson = JSON.parse(origAsar.subarray(16, 16 + headerStrLen).toString("utf8"));
  const origDataOffset = 8 + headerSize;

  function sha256(buf) {
    return NodeCrypto.createHash("sha256").update(buf).digest("hex");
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
    const entries = NodeFS.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const e of entries) {
      if (e.name.endsWith(".map")) continue;
      const full = NodePath.join(dir, e.name);
      if (e.isDirectory()) {
        files[e.name] = buildTreeFromDisk(full);
      } else if (e.isFile()) {
        const buf = NodeFS.readFileSync(full);
        const st = NodeFS.statSync(full);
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
      const serverTree = buildTreeFromDisk(NEW_SERVER_DIST);
      if (NodeFS.existsSync(NodePath.join(NEW_WEB_DIST, "index.html"))) {
        serverTree.files.client = buildTreeFromDisk(NEW_WEB_DIST);
      } else if (node.files?.client) {
        serverTree.files.client = copyTreeFromOrig(node.files.client);
      }
      return serverTree;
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

  const outFd = NodeFS.openSync(asarPath, "w");
  NodeFS.writeSync(outFd, headerBuf);
  NodeFS.writeSync(outFd, newHeaderStrPadded);
  for (const chunk of dataChunks) {
    NodeFS.writeSync(outFd, chunk);
  }
  NodeFS.closeSync(outFd);
  console.log(
    `  Wrote new app.asar (${(NodeFS.statSync(asarPath).size / (1024 * 1024)).toFixed(1)} MB)`,
  );

  console.log("[3/5] Clearing stale server-compile-cache and stamping Okaab Code icons...");
  NodeFS.rmSync(NodePath.join(squashDir, "resources", "server-compile-cache"), {
    recursive: true,
    force: true,
  });

  const okaabIconsDir = NodePath.join(REPO_ROOT, "apps", "desktop", "resources", "okaab");
  const okaab512 = NodePath.join(okaabIconsDir, "okaab-512.png");
  if (NodeFS.existsSync(okaab512)) {
    const dirIcon = NodePath.join(squashDir, ".DirIcon");
    try {
      if (NodeFS.lstatSync(dirIcon).isSymbolicLink()) NodeFS.unlinkSync(dirIcon);
    } catch {
      // Ignore missing .DirIcon.
    }
    NodeFS.copyFileSync(okaab512, dirIcon);
    for (const entry of NodeFS.readdirSync(squashDir)) {
      if (entry.endsWith(".png")) {
        NodeFS.copyFileSync(okaab512, NodePath.join(squashDir, entry));
      } else if (entry.endsWith(".desktop")) {
        const desktopPath = NodePath.join(squashDir, entry);
        const raw = NodeFS.readFileSync(desktopPath, "utf8");
        const updated = raw.replace(/^Name=.*$/m, "Name=Okaab Code");
        NodeFS.writeFileSync(desktopPath, updated, "utf8");
      }
    }
    const hicolorDir = NodePath.join(squashDir, "usr", "share", "icons", "hicolor");
    if (NodeFS.existsSync(hicolorDir)) {
      for (const sizeDir of NodeFS.readdirSync(hicolorDir)) {
        const match = /^(\d+)x\1$/.exec(sizeDir);
        if (!match) continue;
        const srcIcon = NodePath.join(okaabIconsDir, `okaab-${match[1]}.png`);
        const appsDir = NodePath.join(hicolorDir, sizeDir, "apps");
        if (!NodeFS.existsSync(srcIcon) || !NodeFS.existsSync(appsDir)) continue;
        for (const iconFile of NodeFS.readdirSync(appsDir)) {
          if (iconFile.endsWith(".png")) {
            NodeFS.copyFileSync(srcIcon, NodePath.join(appsDir, iconFile));
          }
        }
      }
    }
  }

  console.log("[4/5] Building new zstd squashfs...");
  const newSqfs = NodePath.join(WORK_DIR, "new.sqfs");
  NodeChildProcess.execFileSync(
    "mksquashfs",
    [
      squashDir,
      newSqfs,
      "-comp",
      "zstd",
      "-b",
      "131072",
      "-noappend",
      "-root-owned",
      "-no-progress",
    ],
    { stdio: "inherit" },
  );

  console.log("[5/5] Prepending original ELF runtime header...");
  const origFd = NodeFS.openSync(ORIG_APPIMAGE, "r");
  const elfHeader = Buffer.alloc(ELF_OFFSET);
  NodeFS.readSync(origFd, elfHeader, 0, ELF_OFFSET, 0);
  NodeFS.closeSync(origFd);

  const appOut = NodeFS.openSync(OUT_APPIMAGE, "w");
  NodeFS.writeSync(appOut, elfHeader);
  const sqfsBuf = NodeFS.readFileSync(newSqfs);
  NodeFS.writeSync(appOut, sqfsBuf);
  NodeFS.closeSync(appOut);
  NodeFS.chmodSync(OUT_APPIMAGE, 0o755);

  console.log(
    `DONE! Wrote ${OUT_APPIMAGE} (${(NodeFS.statSync(OUT_APPIMAGE).size / (1024 * 1024)).toFixed(1)} MB)`,
  );
} finally {
  NodeFS.rmSync(WORK_DIR, { recursive: true, force: true });
}
