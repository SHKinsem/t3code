import { nextWhatsNewWatermark, resolveWhatsNewDecision } from "@t3tools/client-runtime/whats-new";
import { useEffect, useRef } from "react";

import { isElectron } from "~/env";
import {
  updateClientSettings,
  useClientSettings,
  useClientSettingsHydrated,
} from "~/hooks/useSettings";
import { useDesktopUpdateState, useRunningAppVersion } from "~/state/desktopUpdate";
import { openWhatsNewAuto } from "~/whatsNewStore";
import { WhatsNewDialog } from "./WhatsNewDialog";
import { WhatsNewSpotlightOverlay } from "./WhatsNewSpotlightOverlay";

/**
 * Evaluates incremental Mod release highlights once client settings have hydrated, silently
 * advancing the watermark for maintenance-only releases and opening the dialog for unread
 * highlights. Mounted inside the authenticated app shell (past first-run onboarding).
 */
export function WhatsNewHost({ autoCheckEnabled = true }: { readonly autoCheckEnabled?: boolean }) {
  const settingsHydrated = useClientSettingsHydrated();
  const lastSeenVersion = useClientSettings((settings) => settings.lastSeenModReleaseVersion);
  const desktopUpdateState = useDesktopUpdateState();
  const runningVersion = useRunningAppVersion();
  const handledTargetRef = useRef<string | null>(null);

  // On desktop wait for the native update bridge if APP_VERSION fell back to "0.0.0".
  const versionReady = !isElectron || desktopUpdateState !== null || runningVersion !== "0.0.0";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes persisted release watermark and auto-opens the incremental dialog once per release after hydration
  useEffect(() => {
    if (!autoCheckEnabled || !settingsHydrated || !versionReady) return;
    const decision = resolveWhatsNewDecision({
      currentVersion: runningVersion,
      lastSeenVersion,
    });
    if (decision.targetVersion === null || decision.action === "none") return;
    if (handledTargetRef.current === decision.targetVersion) return;
    handledTargetRef.current = decision.targetVersion;

    if (decision.action === "silent-advance") {
      const next = nextWhatsNewWatermark(lastSeenVersion, decision.targetVersion);
      if (next !== null) {
        void updateClientSettings({ lastSeenModReleaseVersion: next });
      }
      return;
    }

    openWhatsNewAuto(decision);
  }, [autoCheckEnabled, lastSeenVersion, runningVersion, settingsHydrated, versionReady]);

  return (
    <>
      <WhatsNewDialog />
      <WhatsNewSpotlightOverlay />
    </>
  );
}
