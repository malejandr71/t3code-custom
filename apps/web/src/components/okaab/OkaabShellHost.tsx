import { lazy, Suspense } from "react";

import { useOkaabWorkspaceState } from "../../okaab/okaabWorkspaceStore";
import { OkaabDualPillDock } from "./OkaabDualPillDock";

const LazyOkaabBrowserWorkspace = lazy(async () => {
  const mod = await import("./OkaabBrowserWorkspace");
  return { default: mod.OkaabBrowserWorkspace };
});

const LazyOkaabDecepticonWorkspace = lazy(async () => {
  const mod = await import("./OkaabDecepticonWorkspace");
  return { default: mod.OkaabDecepticonWorkspace };
});

export function OkaabShellHost() {
  const { mode, atmosphereEnabled } = useOkaabWorkspaceState();

  return (
    <div data-okaab-host="">
      {atmosphereEnabled ? <div className="okaab-atmosphere-backdrop" aria-hidden="true" /> : null}

      <OkaabDualPillDock />

      {mode === "browser" ? (
        <div className="fixed inset-0 z-40 flex h-dvh w-full overflow-hidden">
          <Suspense fallback={null}>
            <LazyOkaabBrowserWorkspace />
          </Suspense>
        </div>
      ) : null}

      {mode === "security" ? (
        <div className="fixed inset-0 z-40 flex h-dvh w-full overflow-hidden">
          <Suspense fallback={null}>
            <LazyOkaabDecepticonWorkspace />
          </Suspense>
        </div>
      ) : null}
    </div>
  );
}
