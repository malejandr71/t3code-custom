#!/usr/bin/env node

import {
  defaultDataDir,
  discoverInstalledKernels,
  installKernel,
  kernelsDir,
  launchBrowser,
  loadCatalog,
  platformKey,
  recommendedKernelVersion,
  resolveKernel,
  VERSION,
} from "../src/index.mjs";

const BOOLEAN_FLAGS = new Set(["json", "headless", "force", "no-install", "help", "quiet"]);
const ARRAY_FLAGS = new Set(["url"]);

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur.startsWith("--")) {
      const eq = cur.indexOf("=");
      if (eq !== -1) {
        const key = cur.slice(2, eq);
        const val = cur.slice(eq + 1);
        if (ARRAY_FLAGS.has(key)) {
          flags[key] = [...(flags[key] || []), val];
        } else {
          flags[key] = val;
        }
      } else {
        const key = cur.slice(2);
        const next = argv[i + 1];
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else if (next !== undefined && !next.startsWith("-")) {
          if (ARRAY_FLAGS.has(key)) {
            flags[key] = [...(flags[key] || []), next];
          } else {
            flags[key] = next;
          }
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (cur === "-p" && argv[i + 1]) {
      flags.profile = argv[++i];
    } else if (cur === "-q") {
      flags.quiet = true;
    } else if (cur === "-h") {
      flags.help = true;
    } else {
      positionals.push(cur);
    }
  }
  return { command: positionals[0] || "", positionals: positionals.slice(1), flags };
}

function printHelp() {
  console.log(`Moltskin ${VERSION} — Open-source anti-detect Chromium (10 C++ patches)

Usage:
  moltskin install [--version 159.0.8154.113] [--force]
  moltskin kernels [--json]
  moltskin launch [--profile NAME] [--proxy URL] [--os auto|windows|macos|linux|android|ios] [--headless] [--url URL]
  moltskin version [--json]
`);
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (!command || command === "help" || flags.help) {
    printHelp();
    return 0;
  }

  if (command === "version") {
    let build = null;
    try {
      build = resolveKernel("");
    } catch {
      build = null;
    }
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            moltskin: VERSION,
            chromium: build ? build.version : null,
            binary: build ? build.binary : null,
            capabilities: build ? build.capabilities.size : 0,
            data_dir: defaultDataDir(),
          },
          null,
          2,
        ),
      );
      return 0;
    }
    console.log(`Moltskin ${VERSION}`);
    if (build) {
      console.log(`Chromium ${build.version} (${build.capabilities.size} native capabilities) — ${build.binary}`);
    } else {
      console.log("Chromium: not installed (run `npx moltskin install`)");
    }
    return 0;
  }

  if (command === "kernels") {
    const pkey = platformKey();
    const builds = discoverInstalledKernels();
    const catalog = loadCatalog();
    const items = catalog.map((item) => {
      const ver = String(item.version);
      const b = builds.get(ver);
      const dl = item.downloads?.[pkey] || {};
      return {
        version: ver,
        channel_label: item.channel_label || "Stable",
        installed: Boolean(b),
        capabilities: b ? b.capabilities.size : 0,
        download_available: Boolean(dl.url && dl.sha256),
        download_size_mb: Number(dl.size_mb || 0),
      };
    });
    if (flags.json) {
      console.log(JSON.stringify({ platform: pkey, kernels_dir: kernelsDir(), kernels: items }, null, 2));
      return 0;
    }
    console.log(`Platform:    ${pkey}`);
    console.log(`Kernels dir: ${kernelsDir()}\n`);
    for (const it of items) {
      const mark = it.installed ? "*" : "-";
      const st = it.installed
        ? `installed (${it.capabilities} caps)`
        : it.download_available
          ? `available (${it.download_size_mb} MB)`
          : "source-only";
      console.log(`  [${mark}] ${it.version.padEnd(14)}  ${it.channel_label.padEnd(22)}  ${st}`);
    }
    return 0;
  }

  if (command === "install") {
    const target = typeof flags.version === "string" ? flags.version : recommendedKernelVersion();
    const build = await installKernel(target, {
      force: Boolean(flags.force),
      showProgress: !flags.quiet,
    });
    console.log(`Moltskin Chromium ${build.version} ready (${build.capabilities.size} native capabilities)`);
    console.log(`Binary: ${build.binary}`);
    return 0;
  }

  if (command === "launch") {
    const browser = await launchBrowser({
      profile: typeof flags.profile === "string" ? flags.profile : undefined,
      proxy: typeof flags.proxy === "string" ? flags.proxy : "",
      osFamily: typeof flags.os === "string" ? flags.os : "auto",
      kernelVersion: typeof flags.kernel === "string" ? flags.kernel : "",
      headless: Boolean(flags.headless),
      language: typeof flags.language === "string" ? flags.language : "",
      timezone: typeof flags.timezone === "string" ? flags.timezone : "",
      windowSize: typeof flags["window-size"] === "string" ? flags["window-size"] : "",
      startupUrls: Array.isArray(flags.url)
        ? flags.url
        : typeof flags.url === "string"
          ? [flags.url]
          : [],
      badgeText: typeof flags.badge === "string" ? flags.badge : "",
      badgeColor: typeof flags["badge-color"] === "string" ? flags["badge-color"] : "",
      autoInstall: !flags["no-install"],
      showProgress: !flags.quiet,
    });

    if (flags.json) {
      console.log(
        JSON.stringify({
          pid: browser.pid,
          cdpUrl: browser.cdpUrl,
          wsUrl: browser.wsUrl,
          profileDir: browser.profileDir,
          chromiumVersion: browser.chromiumVersion,
          capabilities: browser.capabilities.size,
        }),
      );
    } else {
      console.log(`Moltskin Chromium ${browser.chromiumVersion} running (PID ${browser.pid})`);
      console.log(`  CDP URL: ${browser.cdpUrl}`);
      console.log(`  WS  URL: ${browser.wsUrl}`);
      console.log(`  Profile: ${browser.profileDir}`);
      console.log("Press Ctrl+C to stop.");
    }

    await new Promise((resolve) => {
      const stop = () => resolve();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      browser.process.once("exit", stop);
    });
    await browser.close();
    return 0;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  return 1;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`Error: ${err?.message || err}`);
    process.exit(1);
  },
);
