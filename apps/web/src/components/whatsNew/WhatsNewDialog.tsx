import {
  nextWhatsNewWatermark,
  whatsNewCopy,
  whatsNewFreshTitle,
  whatsNewUpgradeSubtitle,
  whatsNewUpgradeSubtitleWithSilent,
  whatsNewWatermarkNotice,
  type WhatsNewHighlight,
} from "@t3tools/client-runtime/whats-new";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";

import { getClientSettings, updateClientSettings } from "~/hooks/useSettings";
import { closeWhatsNewDialog, startWhatsNewSpotlight, useWhatsNewStore } from "~/whatsNewStore";
import { DialogWindow } from "../DialogWindow";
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

function acknowledgeWatermark(targetVersion: string | null): void {
  const next = nextWhatsNewWatermark(getClientSettings().lastSeenModReleaseVersion, targetVersion);
  if (next !== null) {
    void updateClientSettings({ lastSeenModReleaseVersion: next });
  }
}

export function WhatsNewDialog() {
  const dialog = useWhatsNewStore((state) => state.dialog);
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();

  const handleClose = (shouldAcknowledge: boolean) => {
    if (shouldAcknowledge) {
      acknowledgeWatermark(dialog.targetVersion);
    }
    closeWhatsNewDialog();
  };

  const handleShowMe = (item: WhatsNewHighlight) => {
    const action = item.action;
    if (!action) return;
    acknowledgeWatermark(dialog.targetVersion);
    closeWhatsNewDialog();
    void navigate({ to: action.destination.webPath });
    if (action.spotlightAnchor) {
      startWhatsNewSpotlight({
        anchor: action.spotlightAnchor,
        targetPath: action.destination.webPath,
        title: m(action.coachmarkTitle),
        body: m(action.coachmarkBody),
        fallbackHint: m(action.fallbackHint),
      });
    }
  };

  const title =
    dialog.mode === "fresh" && dialog.targetVersion
      ? m(whatsNewFreshTitle(dialog.targetVersion))
      : dialog.mode === "upgrade"
        ? gt`What's New · ${plural(
            { count: dialog.releases.length },
            {
              one: part`${{ count: dialog.releases.length }} unread release`,
              other: part`${{ count: dialog.releases.length }} unread releases`,
            },
          )}`
        : m(whatsNewCopy.title);

  const description =
    dialog.mode === "fresh"
      ? m(whatsNewCopy.freshSubtitle)
      : dialog.mode === "upgrade" && dialog.previousVersion && dialog.targetVersion
        ? dialog.skippedSilentCount > 0
          ? m(whatsNewUpgradeSubtitleWithSilent(dialog.previousVersion, dialog.targetVersion))
          : m(whatsNewUpgradeSubtitle(dialog.previousVersion, dialog.targetVersion))
        : m(whatsNewCopy.historySubtitle);

  return (
    <DialogWindow open={dialog.open} onWindowClosed={() => handleClose(dialog.source === "auto")}>
      <Dialog
        open={dialog.open}
        onOpenChange={(open) => {
          if (!open) handleClose(dialog.source === "auto");
        }}
      >
        <DialogPopup className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>

          <DialogPanel className="max-h-[60vh]">
            {dialog.releases.map((release, releaseIndex) => (
              <section
                key={release.version}
                className={
                  releaseIndex > 0 ? "space-y-2 border-t border-border/60 pt-4" : "space-y-2"
                }
              >
                <div className="flex items-baseline justify-between gap-2">
                  <span className="font-mono text-xs font-semibold text-foreground">
                    {release.version}
                  </span>
                  <span className="text-2xs text-muted-foreground">{release.date}</span>
                </div>
                <div className="space-y-2">
                  {release.items.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-start justify-between gap-3 rounded-lg border border-border/60 bg-card/55 px-3 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-foreground">{m(item.title)}</p>
                        <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                          {m(item.description)}
                        </p>
                      </div>
                      {item.action ? (
                        <Button size="xs" variant="outline" onClick={() => handleShowMe(item)}>
                          {m(whatsNewCopy.showMe)}
                        </Button>
                      ) : null}
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </DialogPanel>

          <DialogFooter className="items-center">
            {dialog.source === "auto" && dialog.targetVersion ? (
              <span className="me-auto text-xs text-muted-foreground">
                {m(whatsNewWatermarkNotice(dialog.targetVersion))}
              </span>
            ) : null}
            <Button onClick={() => handleClose(true)}>{m(whatsNewCopy.gotIt)}</Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </DialogWindow>
  );
}
