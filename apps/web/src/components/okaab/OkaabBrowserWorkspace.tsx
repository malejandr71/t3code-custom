/* oxlint-disable t3code/no-untranslated-copy -- Okaab Code bilingual Arabic/English Moltskin Browser workspace. */
import {
  CheckCircle2Icon,
  DownloadIcon,
  ExternalLinkIcon,
  GlobeIcon,
  PlayIcon,
  RefreshCwIcon,
  SquareIcon,
  TerminalIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useOkaabWorkspaceState } from "../../okaab/okaabWorkspaceStore";
import { Button } from "../ui/button";

interface MoltskinStatus {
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

export function OkaabBrowserWorkspace() {
  const { browserSubMode, uiLang } = useOkaabWorkspaceState();
  const isAr = uiLang === "ar";
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [status, setStatus] = useState<MoltskinStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [installingKernel, setInstallingKernel] = useState(false);
  const [kernelMessage, setKernelMessage] = useState<string | null>(null);
  const [frameNonce, setFrameNonce] = useState(0);

  const reloadStatus = async () => {
    try {
      const res = await fetch("/api/okaab/moltskin/status");
      if (!res.ok) return;
      const data = (await res.json()) as MoltskinStatus;
      setStatus(data);
    } catch {
      // Ignore transient network failures.
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probe Moltskin daemon status and auto-start on workspace mount
  useEffect(() => {
    let cancelled = false;
    const bootstrap = async () => {
      try {
        const res = await fetch("/api/okaab/moltskin/status");
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as MoltskinStatus;
        if (cancelled) return;
        setStatus(data);
        if (data.installed && !data.running) {
          setBusy(true);
          const startRes = await fetch("/api/okaab/moltskin/start", { method: "POST" });
          if (startRes.ok && !cancelled) {
            setStatus((await startRes.json()) as MoltskinStatus);
            setFrameNonce((n) => n + 1);
          }
          if (!cancelled) setBusy(false);
        }
      } catch {
        if (!cancelled) setBusy(false);
      }
    };
    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forward Row-2 Browser pill navigation to embedded Moltskin iframe
  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage({ type: "okaab:moltskin:navigate", page: browserSubMode }, "*");
  }, [browserSubMode]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forward UI language changes to embedded Moltskin iframe
  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage({ type: "okaab:moltskin:lang", lang: uiLang }, "*");
  }, [uiLang]);

  const handleStart = async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/okaab/moltskin/start", { method: "POST" });
      if (res.ok) {
        setStatus((await res.json()) as MoltskinStatus);
        setFrameNonce((n) => n + 1);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/okaab/moltskin/stop", { method: "POST" });
      if (res.ok) {
        setStatus((await res.json()) as MoltskinStatus);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleInstallKernel = async () => {
    setInstallingKernel(true);
    setKernelMessage(null);
    try {
      const res = await fetch("/api/okaab/moltskin/install-kernel", { method: "POST" });
      const data = (await res.json()) as { ok?: boolean; output?: string };
      setKernelMessage(data.output || (data.ok ? "Kernel ready" : "Install failed"));
      await reloadStatus();
    } finally {
      setInstallingKernel(false);
    }
  };

  const iframeSrc =
    browserSubMode === "workbench"
      ? `/api/okaab/moltskin-ui/workbench.html?lang=${uiLang}&v=${frameNonce}`
      : `/api/okaab/moltskin-ui/?lang=${uiLang}&v=${frameNonce}#/${browserSubMode}`;

  return (
    <section
      dir={isAr ? "rtl" : "ltr"}
      className="okaab-workspace-frame relative flex h-full min-h-0 w-full flex-col gap-2 px-3 pb-3"
      aria-label={isAr ? "متصفح عُقاب المضاد للكشف" : "Okaab Anti-Detect Browser"}
    >
      <div className="okaab-glass-card flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs text-foreground">
        <div className="flex flex-wrap items-center gap-2">
          <span className="okaab-accent-gold inline-flex items-center gap-1.5 font-semibold">
            <GlobeIcon className="size-4" />
            <span>
              {isAr ? "متصفح عُقاب المضاد للكشف (Moltskin)" : "Okaab Anti-Detect Browser (Moltskin)"}
            </span>
          </span>

          <span className="okaab-badge" data-tone={status?.running ? "ok" : "warn"}>
            <CheckCircle2Icon className="size-3" />
            <span>
              {status?.running
                ? isAr
                  ? `يعمل على المنفذ ${status.port}`
                  : `Running on :${status.port}`
                : busy
                  ? isAr
                    ? "جاري التشغيل..."
                    : "Starting..."
                  : isAr
                    ? "متوقف"
                    : "Stopped"}
            </span>
          </span>

          {status?.kernelInstalled ? (
            <span className="okaab-badge" data-tone="info">
              <span>{isAr ? "نواة Chromium 159 جاهزة" : "Chromium 159 Kernel Ready"}</span>
            </span>
          ) : null}

          <span className="okaab-badge" data-tone="violet">
            <TerminalIcon className="size-3" />
            <span>
              {isAr
                ? "MCP متصل بجميع المزودين (+72 أداة)"
                : "MCP Live Across All Providers (72+ tools)"}
            </span>
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {!status?.running ? (
            <Button size="xs" variant="default" disabled={busy} onClick={() => void handleStart()}>
              <PlayIcon className="size-3" />
              <span>{isAr ? "تشغيل المحرك" : "Start Engine"}</span>
            </Button>
          ) : (
            <Button size="xs" variant="outline" disabled={busy} onClick={() => void handleStop()}>
              <SquareIcon className="size-3" />
              <span>{isAr ? "إيقاف" : "Stop"}</span>
            </Button>
          )}

          {status && !status.kernelInstalled ? (
            <Button
              size="xs"
              variant="secondary"
              disabled={installingKernel}
              onClick={() => void handleInstallKernel()}
            >
              <DownloadIcon className="size-3" />
              <span>
                {installingKernel
                  ? isAr
                    ? "جاري تحميل Chromium 159..."
                    : "Installing Kernel..."
                  : isAr
                    ? "تثبيت نواة Chromium 159"
                    : "Install Chromium 159"}
              </span>
            </Button>
          ) : null}

          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              void reloadStatus();
              setFrameNonce((n) => n + 1);
            }}
            aria-label={isAr ? "تحديث الواجهة" : "Refresh panel"}
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>

          {status?.running ? (
            <a
              href={iframeSrc}
              target="_blank"
              rel="noreferrer"
              className="okaab-badge hover:opacity-90"
            >
              <ExternalLinkIcon className="size-3" />
              <span>{isAr ? "فتح في نافذة مستقلة" : "Pop out"}</span>
            </a>
          ) : null}
        </div>
      </div>

      {kernelMessage ? (
        <div className="okaab-glass-card whitespace-pre-wrap px-3 py-2 text-xs text-foreground">
          {kernelMessage}
        </div>
      ) : null}

      <div className="okaab-glass-panel relative min-h-0 flex-1 overflow-hidden">
        {status?.running ? (
          // oxlint-disable-next-line react/iframe-missing-sandbox -- first-party loopback Moltskin control panel proxied on same origin needs localStorage and scripts
          <iframe
            ref={iframeRef}
            key={frameNonce}
            src={iframeSrc}
            title={isAr ? "لوحة تحكم متصفح عُقاب" : "Okaab Anti-Detect Browser Panel"}
            className="h-full w-full border-0 bg-transparent"
            onLoad={() => {
              const win = iframeRef.current?.contentWindow;
              if (!win) return;
              win.postMessage({ type: "okaab:moltskin:lang", lang: uiLang }, "*");
              if (browserSubMode !== "workbench") {
                win.postMessage({ type: "okaab:moltskin:navigate", page: browserSubMode }, "*");
              }
            }}
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-4 p-8 text-center text-foreground">
            <GlobeIcon className="okaab-accent-gold size-12 opacity-85" />
            <div className="max-w-lg space-y-1.5">
              <h2 className="text-base font-semibold text-foreground">
                {busy
                  ? isAr
                    ? "جاري تشغيل محرك متصفح عُقاب المضاد للكشف..."
                    : "Starting Okaab Anti-Detect Browser Engine..."
                  : isAr
                    ? "محرك متصفح عُقاب (Moltskin) متوقف حالياً"
                    : "Okaab Anti-Detect Browser Engine is Stopped"}
              </h2>
              <p className="text-xs text-muted-foreground">
                {status?.lastError
                  ? status.lastError
                  : isAr
                    ? "يدعم عزل البروفايلات، البصمة الحقيقية، البروكسيات، الخزنة، الإضافات، المجدول، والتحكم الكامل عبر MCP لجميع المزودين."
                    : "Full anti-detect Chromium 159 profile isolation, proxies, vault, extensions, schedules, and 72+ MCP automation tools."}
              </p>
            </div>
            <Button size="sm" disabled={busy} onClick={() => void handleStart()}>
              <PlayIcon className="size-3.5" />
              <span>{isAr ? "تشغيل متصفح عُقاب الآن" : "Launch Okaab Browser"}</span>
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
