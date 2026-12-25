import { T, useGT } from "gt-react";
import { CheckIcon, ChevronDownIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

/** A step's outcome: the page to approve on (null: already signed in), or why it failed. */
export type McpSignInStep<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly message: string };

type SignIn =
  | { readonly phase: "starting" }
  | { readonly phase: "ready" | "finishing"; readonly url: string }
  | { readonly phase: "failed"; readonly url: string | null; readonly message: string };

function isSilentWaitingPollError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("waiting for browser sign-in") ||
    lower.includes("isn't an address") ||
    lower.includes("paste the whole address") ||
    lower.includes("couldn't finish the sign-in")
  );
}

/**
 * One-click browser sign-in for an MCP server: opens the approval page and captures the
 * localhost callback automatically (like Claude Code / Codex / Antigravity). Keeps a collapsible
 * paste-back fallback for remote/SSH environments where the browser runs on another machine.
 */
export function useMcpSignInDialog(
  options: {
    readonly server: string;
    readonly start: () => Promise<McpSignInStep<string | null>>;
    readonly complete: (callbackUrl: string) => Promise<McpSignInStep<unknown>>;
  } | null,
) {
  const gt = useGT();
  const formId = useId();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [signIn, setSignIn] = useState<SignIn | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [showManualFallback, setShowManualFallback] = useState(false);
  // Counts attempts, so a result that lands after a close or a restart changes nothing.
  const attempt = useRef(0);
  // A second thread may report the same failure while the browser is open.
  const [active, setActive] = useState<typeof options>(null);

  const close = () => {
    attempt.current += 1;
    setSignIn(null);
    setActive(null);
    setShowManualFallback(false);
  };
  const done = (server: string) => {
    close();
    toastManager.add({ type: "success", title: gt`Signed in to ${{ server }}` });
  };
  const begin = async () => {
    const flow = active ?? options;
    if (!flow) return;
    const current = ++attempt.current;
    setActive(flow);
    setSignIn({ phase: "starting" });
    setCallbackUrl("");
    setShowManualFallback(false);
    const result = await flow.start();
    if (current !== attempt.current) return;
    if (!result.ok) {
      setSignIn({ phase: "failed", url: null, message: result.message });
    } else if (result.value === null) {
      done(flow.server);
    } else {
      setSignIn({ phase: "ready", url: result.value });
      void ensureLocalApi().shell.openExternal(result.value);
    }
  };
  const finish = async (url: string) => {
    if (!active) return;
    const current = attempt.current;
    setSignIn({ phase: "finishing", url });
    const result = await active.complete(callbackUrl.trim());
    if (current !== attempt.current) return;
    if (!result.ok) {
      setSignIn({ phase: "failed", url, message: result.message });
    } else {
      done(active.server);
    }
  };
  useEffect(() => {
    if (!active || signIn?.phase !== "ready" || callbackUrl.trim().length > 0) return;
    const current = attempt.current;
    const currentUrl = signIn.url;
    let cancelled = false;
    let inFlight = false;
    const poll = () => {
      if (cancelled || inFlight || current !== attempt.current) return;
      inFlight = true;
      void active
        .complete("")
        .then((result) => {
          if (cancelled || current !== attempt.current) return;
          if (result.ok) {
            done(active.server);
          } else if (!isSilentWaitingPollError(result.message)) {
            setSignIn({ phase: "failed", url: currentUrl, message: result.message });
          }
        })
        .finally(() => {
          inFlight = false;
        });
    };
    const timer = window.setInterval(poll, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [active, signIn?.phase, signIn?.phase === "ready" ? signIn.url : null, callbackUrl]);
  const url = signIn !== null && signIn.phase !== "starting" ? signIn.url : null;

  const dialog = active && (
    <Dialog
      open={signIn !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`Sign in to ${{ server: active.server }}`}</DialogTitle>
          <DialogDescription>
            <T>
              Approve access in your browser. T3 Code captures the callback automatically and
              connects right away.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {signIn?.phase === "starting" ? (
            <p className="inline-flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner size="sm" tone="muted" />
              <T>Starting the sign-in…</T>
            </p>
          ) : null}
          {url !== null ? (
            <form
              id={formId}
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void finish(url);
              }}
            >
              {signIn?.phase === "ready" || signIn?.phase === "finishing" ? (
                <div className="flex items-center gap-2.5 rounded-lg border border-border/60 bg-muted/35 px-3 py-2.5 text-sm text-muted-foreground">
                  <Spinner size="sm" tone="muted" />
                  <span>
                    {signIn.phase === "finishing" ? (
                      <T>Finishing sign-in…</T>
                    ) : (
                      <T>Waiting for approval in your browser…</T>
                    )}
                  </span>
                </div>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void ensureLocalApi().shell.openExternal(url)}
                >
                  <ExternalLinkIcon aria-hidden />
                  <T>Open sign-in page</T>
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => copyToClipboard(url)}>
                  {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                  <T>Copy link</T>
                </Button>
              </div>
              <div className="grid gap-2">
                <button
                  type="button"
                  onClick={() => setShowManualFallback((prev) => !prev)}
                  className="inline-flex w-fit cursor-pointer items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                >
                  <ChevronDownIcon
                    aria-hidden
                    className={`size-3.5 transition-transform ${showManualFallback ? "rotate-0" : "-rotate-90"}`}
                  />
                  <T>Using another machine? Paste callback address manually</T>
                </button>
                {showManualFallback ? (
                  <label className="grid gap-1.5 text-xs text-muted-foreground">
                    <T>Callback address</T>
                    <Input
                      // Browsers can hide `http://`, which the environment adds back.
                      inputMode="url"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="http://127.0.0.1:.../callback?code=..."
                      value={callbackUrl}
                      maxLength={16_384}
                      disabled={signIn?.phase === "finishing"}
                      onChange={(event) => setCallbackUrl(event.target.value)}
                    />
                  </label>
                ) : null}
              </div>
            </form>
          ) : null}
          {signIn?.phase === "failed" ? (
            <p role="alert" className="mt-3 text-sm text-destructive-foreground">
              {signIn.message}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={close}>
            <T>Cancel</T>
          </Button>
          {signIn?.phase === "failed" ? (
            <Button onClick={() => void begin()}>
              <T>Try again</T>
            </Button>
          ) : showManualFallback && callbackUrl.trim().length > 0 ? (
            <Button
              type="submit"
              form={formId}
              disabled={url === null || signIn?.phase === "finishing"}
            >
              <T>Finish sign-in</T>
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );

  return { begin, dialog };
}
