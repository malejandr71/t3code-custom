// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-timers -- Process lifecycle manager and HTTP reverse-proxy for the local Moltskin Anti-Detect Browser daemon.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const DEFAULT_MOLTSKIN_PORT = Number(
  process.env.OKAAB_MOLTSKIN_PORT || process.env.MOLTSKIN_PORT || 18765,
);
const MOLTSKIN_HOST = "127.0.0.1";

export interface MoltskinStatusSnapshot {
  readonly installed: boolean;
  readonly running: boolean;
  readonly binaryPath: string | null;
  readonly mcpBinaryPath: string | null;
  readonly vendorRoot: string | null;
  readonly dataDir: string;
  readonly port: number;
  readonly url: string;
  readonly proxyUiUrl: string;
  readonly pid: number | null;
  readonly kernelInstalled: boolean;
  readonly kernelInfo: string | null;
  readonly lastError: string | null;
}

interface ManagedDaemon {
  proc: NodeChildProcess.ChildProcess | null;
  port: number;
  dataDir: string;
  lastError: string | null;
  starting: Promise<MoltskinStatusSnapshot> | null;
}

const daemonState: ManagedDaemon = {
  proc: null,
  port: DEFAULT_MOLTSKIN_PORT,
  dataDir: "",
  lastError: null,
  starting: null,
};

function homeDir(): string {
  return process.env.T3CODE_REAL_HOME || process.env.HOME || NodeOS.homedir();
}

export function resolveMoltskinDataDir(baseDir: string): string {
  const explicit = process.env.MOLTSKIN_DATA_DIR?.trim();
  if (explicit) return explicit;
  const sharedRuntimeData = NodePath.join(
    homeDir(),
    ".local",
    "opt",
    "okaab-runtimes",
    "moltskin-data",
  );
  if (NodeFS.existsSync(NodePath.join(sharedRuntimeData, "kernels"))) {
    return sharedRuntimeData;
  }
  return NodePath.join(baseDir, "okaab", "moltskin-data");
}

export function findMoltskinVendorRoot(): string | null {
  const candidates = [
    process.env.OKAAB_MOLTSKIN_ROOT,
    NodePath.resolve(process.cwd(), "vendor", "moltskin"),
    NodePath.resolve(process.cwd(), "..", "..", "vendor", "moltskin"),
    "/run/media/okaab/Storage/Okaab Code/vendor/moltskin",
    NodePath.join(homeDir(), ".local", "opt", "t3code-src", "vendor", "moltskin"),
  ].filter((v): v is string => Boolean(v && v.trim().length > 0));

  for (const dir of candidates) {
    if (NodeFS.existsSync(NodePath.join(dir, "moltskin", "cli.py"))) {
      return dir;
    }
  }
  return null;
}

export function findMoltskinBinary(
  name: "moltskin" | "moltskin-mcp" | "moltskin-browser" = "moltskin",
): string | null {
  const home = homeDir();
  const vendorRoot = findMoltskinVendorRoot();
  const candidates = [
    NodePath.join(home, ".local", "opt", "okaab-runtimes", "moltskin-venv", "bin", name),
    ...(vendorRoot ? [NodePath.join(vendorRoot, ".venv", "bin", name)] : []),
    NodePath.join(home, ".local", "bin", name),
    `/usr/local/bin/${name}`,
  ];
  for (const candidate of candidates) {
    try {
      if (NodeFS.existsSync(candidate) && NodeFS.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Skip unreadable candidates.
    }
  }
  return null;
}

function moltskinBaseUrl(): string {
  return `http://${MOLTSKIN_HOST}:${daemonState.port}`;
}

async function probeMoltskinHealth(timeoutMs = 1200): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${moltskinBaseUrl()}/api/v1/health`, {
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function readMoltskinApiToken(dataDir: string): Promise<string> {
  try {
    return (await NodeFSP.readFile(NodePath.join(dataDir, "api.token"), "utf8")).trim();
  } catch {
    return "";
  }
}

function detectKernelInfo(
  binaryPath: string | null,
  dataDir: string,
): { installed: boolean; info: string | null } {
  if (!binaryPath) return { installed: false, info: null };
  try {
    const res = NodeChildProcess.spawnSync(binaryPath, ["version"], {
      timeout: 3000,
      encoding: "utf8",
      env: { ...process.env, MOLTSKIN_DATA_DIR: dataDir },
    });
    const out = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
    if (!out) return { installed: false, info: null };
    const installed =
      /chromium|159|158|156|installed|kernel/i.test(out) && !/not installed/i.test(out);
    return { installed, info: out.split("\n").slice(0, 3).join(" · ") };
  } catch {
    return { installed: false, info: null };
  }
}

export async function getMoltskinStatus(baseDir: string): Promise<MoltskinStatusSnapshot> {
  const dataDir = resolveMoltskinDataDir(baseDir);
  const binaryPath = findMoltskinBinary("moltskin");
  const mcpBinaryPath = findMoltskinBinary("moltskin-mcp");
  const vendorRoot = findMoltskinVendorRoot();
  const running = await probeMoltskinHealth(1000);
  const kernel = detectKernelInfo(binaryPath, dataDir);
  return {
    installed: binaryPath !== null,
    running,
    binaryPath,
    mcpBinaryPath,
    vendorRoot,
    dataDir,
    port: daemonState.port,
    url: moltskinBaseUrl(),
    proxyUiUrl: "/api/okaab/moltskin-ui/",
    pid: daemonState.proc?.pid ?? null,
    kernelInstalled: kernel.installed,
    kernelInfo: kernel.info,
    lastError: daemonState.lastError,
  };
}

export async function startMoltskinDaemon(baseDir: string): Promise<MoltskinStatusSnapshot> {
  if (daemonState.starting) {
    return daemonState.starting;
  }

  const run = (async () => {
    const dataDir = resolveMoltskinDataDir(baseDir);
    daemonState.dataDir = dataDir;
    await NodeFSP.mkdir(dataDir, { recursive: true });

    if (await probeMoltskinHealth(800)) {
      daemonState.lastError = null;
      return getMoltskinStatus(baseDir);
    }

    const binaryPath = findMoltskinBinary("moltskin");
    if (!binaryPath) {
      daemonState.lastError =
        "Moltskin runtime not found. Install via uv venv ~/.local/opt/okaab-runtimes/moltskin-venv.";
      return getMoltskinStatus(baseDir);
    }

    if (daemonState.proc && daemonState.proc.exitCode === null) {
      try {
        daemonState.proc.kill("SIGTERM");
      } catch {
        // Ignore stale handle.
      }
      daemonState.proc = null;
    }

    daemonState.lastError = null;
    const child = NodeChildProcess.spawn(
      binaryPath,
      ["serve", "--host", MOLTSKIN_HOST, "--port", String(daemonState.port)],
      {
        cwd: findMoltskinVendorRoot() ?? dataDir,
        env: {
          ...process.env,
          MOLTSKIN_DATA_DIR: dataDir,
          MOLTSKIN_PORT: String(daemonState.port),
          MOLTSKIN_MANAGER_URL: moltskinBaseUrl(),
          PYTHONUNBUFFERED: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    daemonState.proc = child;

    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-2000);
    });
    child.on("exit", (code, signal) => {
      if (daemonState.proc === child) {
        daemonState.proc = null;
      }
      if (code && code !== 0) {
        daemonState.lastError = stderrTail.trim() || `Moltskin exited (${code ?? signal})`;
      }
    });

    const deadline = Date.now() + 18_000;
    while (Date.now() < deadline) {
      if (await probeMoltskinHealth(600)) {
        daemonState.lastError = null;
        return getMoltskinStatus(baseDir);
      }
      if (child.exitCode !== null) {
        daemonState.lastError = stderrTail.trim() || `Moltskin exited (${child.exitCode})`;
        break;
      }
      await new Promise((r) => setTimeout(r, 300));
    }

    if (!daemonState.lastError && !(await probeMoltskinHealth(500))) {
      daemonState.lastError = stderrTail.trim() || "Timed out waiting for Moltskin daemon.";
    }
    return getMoltskinStatus(baseDir);
  })();

  daemonState.starting = run;
  try {
    return await run;
  } finally {
    if (daemonState.starting === run) {
      daemonState.starting = null;
    }
  }
}

export async function stopMoltskinDaemon(baseDir: string): Promise<MoltskinStatusSnapshot> {
  if (daemonState.proc && daemonState.proc.exitCode === null) {
    try {
      daemonState.proc.kill("SIGTERM");
    } catch {
      // Ignore already exited.
    }
    daemonState.proc = null;
  }
  await new Promise((r) => setTimeout(r, 350));
  return getMoltskinStatus(baseDir);
}

export async function installMoltskinKernel(
  baseDir: string,
): Promise<{ ok: boolean; output: string }> {
  const binaryPath = findMoltskinBinary("moltskin");
  if (!binaryPath) {
    return { ok: false, output: "Moltskin binary not found." };
  }
  const dataDir = resolveMoltskinDataDir(baseDir);
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(binaryPath, ["install"], {
      env: { ...process.env, MOLTSKIN_DATA_DIR: dataDir, PYTHONUNBUFFERED: "1" },
    });
    let output = "";
    child.stdout.on("data", (c: Buffer) => {
      output = `${output}${c.toString("utf8")}`.slice(-8000);
    });
    child.stderr.on("data", (c: Buffer) => {
      output = `${output}${c.toString("utf8")}`.slice(-8000);
    });
    child.on("close", (code) => {
      resolve({ ok: code === 0, output: output.trim() });
    });
    child.on("error", (err) => {
      resolve({ ok: false, output: err.message });
    });
  });
}

const OKAAB_MOLTSKIN_SHIM = `<script>
(function () {
  var PREFIX = "/api/okaab/moltskin-ui";
  try {
    var params = new URLSearchParams(window.location.search);
    var requestedLang = params.get("lang");
    if (requestedLang === "ar" || requestedLang === "en") {
      localStorage.setItem("moltskin_ui_lang", requestedLang);
    } else if (!localStorage.getItem("moltskin_ui_lang")) {
      localStorage.setItem("moltskin_ui_lang", "ar");
    }
    if (!localStorage.getItem("moltskin_ui_mode")) {
      localStorage.setItem("moltskin_ui_mode", "dark");
    }
    if (!localStorage.getItem("moltskin_ui_accent")) {
      localStorage.setItem("moltskin_ui_accent", "amber");
    }
  } catch (_) {}

  function rewriteUrl(url) {
    if (typeof url !== "string") return url;
    if (url.startsWith(PREFIX + "/") || url === PREFIX) return url;
    if (url.startsWith("/") && !url.startsWith("//")) return PREFIX + url;
    return url;
  }

  var origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function (input, init) {
      if (typeof input === "string") {
        input = rewriteUrl(input);
      } else if (input instanceof Request) {
        var u = new URL(input.url, window.location.origin);
        if (u.origin === window.location.origin && !u.pathname.startsWith(PREFIX + "/")) {
          input = new Request(PREFIX + u.pathname + u.search, input);
        }
      }
      return origFetch.call(this, input, init);
    };
  }

  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var args = Array.prototype.slice.call(arguments);
    if (typeof url === "string") args[1] = rewriteUrl(url);
    return origOpen.apply(this, args);
  };

  if (typeof window.EventSource === "function") {
    var OrigES = window.EventSource;
    window.EventSource = function (url, cfg) {
      return new OrigES(rewriteUrl(String(url)), cfg);
    };
    window.EventSource.prototype = OrigES.prototype;
  }

  window.addEventListener("message", function (ev) {
    var data = ev && ev.data;
    if (!data || typeof data !== "object") return;
    if (data.type === "okaab:moltskin:navigate" && typeof data.page === "string") {
      if (data.page === "workbench") {
        window.location.href = PREFIX + "/workbench.html";
      } else {
        if (window.location.pathname.endsWith("/workbench.html")) {
          window.location.href = PREFIX + "/#/" + data.page;
        } else {
          window.location.hash = "#/" + data.page;
          var link = document.querySelector('a[data-page="' + data.page + '"]');
          if (link) link.click();
        }
      }
    } else if (data.type === "okaab:moltskin:lang" && typeof data.lang === "string") {
      try {
        localStorage.setItem("moltskin_ui_lang", data.lang);
      } catch (_) {}
      if (window.MoltskinI18n && typeof window.MoltskinI18n.setLang === "function") {
        window.MoltskinI18n.setLang(data.lang);
      }
    }
  });
})();
</script>
<style>
  html, body {
    background: transparent !important;
  }
  .shell {
    background: rgba(16, 20, 25, 0.72) !important;
  }
</style>`;

function rewriteMoltskinHtml(html: string): string {
  const withPrefixedAssets = html.replace(
    /\b(href|src)=("|')\/(?!\/|api\/okaab\/moltskin-ui\/)([^"']*)\2/gi,
    (_m, attr, quote, rest) => `${attr}=${quote}/api/okaab/moltskin-ui/${rest}${quote}`,
  );
  if (withPrefixedAssets.includes("<head>")) {
    return withPrefixedAssets.replace("<head>", `<head>\n${OKAAB_MOLTSKIN_SHIM}`);
  }
  return `${OKAAB_MOLTSKIN_SHIM}\n${withPrefixedAssets}`;
}

export async function proxyMoltskinRequest(input: {
  readonly baseDir: string;
  readonly method: string;
  readonly subPath: string;
  readonly search: string;
  readonly headers: Record<string, string | undefined>;
  readonly body: Uint8Array | null;
}): Promise<{
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array;
}> {
  const dataDir = resolveMoltskinDataDir(input.baseDir);
  if (!(await probeMoltskinHealth(600))) {
    await startMoltskinDaemon(input.baseDir);
  }

  const normalizedPath = input.subPath.startsWith("/") ? input.subPath : `/${input.subPath}`;
  const targetUrl = `${moltskinBaseUrl()}${normalizedPath}${input.search}`;
  const forwardHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers)) {
    if (!v) continue;
    const lk = k.toLowerCase();
    if (
      lk === "host" ||
      lk === "connection" ||
      lk === "content-length" ||
      lk === "accept-encoding" ||
      lk === "origin" ||
      lk === "referer"
    ) {
      continue;
    }
    forwardHeaders[k] = v;
  }

  if (!forwardHeaders.authorization && !forwardHeaders.Authorization) {
    const token = await readMoltskinApiToken(dataDir);
    if (token) {
      forwardHeaders.Authorization = `Bearer ${token}`;
    }
  }

  try {
    const response = await fetch(targetUrl, {
      method: input.method,
      headers: forwardHeaders,
      ...(input.body &&
      input.body.byteLength > 0 &&
      input.method !== "GET" &&
      input.method !== "HEAD"
        ? { body: Buffer.from(input.body) }
        : {}),
      redirect: "manual",
    });

    const contentType = response.headers.get("content-type") || "application/octet-stream";
    const respHeaders: Record<string, string> = {
      "content-type": contentType,
      "cache-control": "no-store",
    };
    const location = response.headers.get("location");
    if (location) {
      respHeaders.location = location.startsWith("/")
        ? `/api/okaab/moltskin-ui${location}`
        : location;
    }

    const rawBytes = new Uint8Array(await response.arrayBuffer());
    if (contentType.includes("text/html")) {
      const rewritten = rewriteMoltskinHtml(Buffer.from(rawBytes).toString("utf8"));
      return {
        status: response.status,
        headers: respHeaders,
        body: new Uint8Array(Buffer.from(rewritten, "utf8")),
      };
    }

    return {
      status: response.status,
      headers: respHeaders,
      body: rawBytes,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      status: 503,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: new Uint8Array(
        Buffer.from(
          JSON.stringify({
            ok: false,
            error: `Moltskin daemon unavailable: ${msg}`,
            lastError: daemonState.lastError,
          }),
          "utf8",
        ),
      ),
    };
  }
}
