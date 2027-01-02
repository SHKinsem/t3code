import { whatsNewCopy } from "@t3tools/client-runtime/whats-new";
import { useLocation } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  dismissWhatsNewSpotlight,
  useWhatsNewStore,
  type WhatsNewSpotlightRequest,
} from "~/whatsNewStore";
import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";
import { toastManager } from "../ui/toast";
import { computeSpotlightLayout, type SpotlightLayout } from "./spotlightGeometry.logic";

const DEFAULT_RESOLVE_TIMEOUT_MS = 900;

interface ResolvedSpotlight {
  readonly requestId: number;
  readonly layout: SpotlightLayout;
}

function querySpotlightTarget(doc: Document, anchor: string): HTMLElement | null {
  const escaped =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(anchor)
      : anchor.replaceAll('"', '\\"');
  return doc.querySelector<HTMLElement>(`[data-whats-new-target="${escaped}"]`);
}

function measureSpotlight(view: Window, target: HTMLElement): SpotlightLayout | null {
  if (!target.isConnected) return null;
  const rect = target.getBoundingClientRect();
  return computeSpotlightLayout({
    rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    viewportWidth: view.innerWidth,
    viewportHeight: view.innerHeight,
  });
}

function showFallbackToast(request: WhatsNewSpotlightRequest): void {
  toastManager.add({
    type: "info",
    title: request.title,
    description: request.fallbackHint,
  });
}

/**
 * Static frosted-glass 4-block spotlight overlay + coachmark card.
 * Keeps the target cutout 100% crisp and interactive, uses T3's `dialog-backdrop` preset with
 * zero continuous GPU animations, and degrades cleanly to a toast if the anchor never mounts.
 */
export function WhatsNewSpotlightOverlay({
  resolveTimeoutMs = DEFAULT_RESOLVE_TIMEOUT_MS,
}: {
  readonly resolveTimeoutMs?: number;
}) {
  const spotlight = useWhatsNewStore((state) => state.spotlight);
  const pathname = useLocation({ select: (location) => location.pathname });
  const ownerWindow = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const m = useMessages();
  const [resolved, setResolved] = useState<ResolvedSpotlight | null>(null);
  const resolvedRequestIdRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes DOM anchor mounting, tracks viewport resize/scroll geometry, and wires Esc/target-click dismissal
  useEffect(() => {
    if (spotlight === null) {
      resolvedRequestIdRef.current = null;
      return;
    }

    // Navigating away from the highlighted page clears the spotlight silently.
    if (
      spotlight.targetPath !== undefined &&
      pathname !== spotlight.targetPath &&
      resolvedRequestIdRef.current === spotlight.requestId
    ) {
      resolvedRequestIdRef.current = null;
      dismissWhatsNewSpotlight();
      return;
    }

    const doc = ownerWindow.document;
    let active = true;
    let attachedTarget: HTMLElement | null = null;
    let observer: MutationObserver | null = null;
    let timeoutId: number | null = null;

    const cleanupTracking = () => {
      if (timeoutId !== null) {
        ownerWindow.clearTimeout(timeoutId);
        timeoutId = null;
      }
      observer?.disconnect();
      observer = null;
      ownerWindow.removeEventListener("resize", updatePosition);
      ownerWindow.removeEventListener("scroll", updatePosition, true);
      ownerWindow.removeEventListener("keydown", handleKeyDown, true);
      doc.removeEventListener("pointerdown", handleTargetPointerDown, true);
    };

    const dismiss = () => {
      if (!active) return;
      active = false;
      cleanupTracking();
      setResolved(null);
      dismissWhatsNewSpotlight();
    };

    const degradeToToast = () => {
      if (!active) return;
      active = false;
      cleanupTracking();
      setResolved(null);
      dismissWhatsNewSpotlight();
      showFallbackToast(spotlight);
    };

    const updatePosition = () => {
      if (!active || attachedTarget === null) return;
      const layout = measureSpotlight(ownerWindow, attachedTarget);
      if (layout === null) {
        dismiss();
        return;
      }
      setResolved({ requestId: spotlight.requestId, layout });
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };

    const handleTargetPointerDown = (event: PointerEvent) => {
      if (attachedTarget === null) return;
      const node = event.target;
      // Clicking the real target control lets the click proceed while clearing the overlay.
      if (node instanceof Node && attachedTarget.contains(node)) {
        dismiss();
      }
    };

    const attach = (target: HTMLElement) => {
      if (!active) return;
      observer?.disconnect();
      observer = null;
      if (timeoutId !== null) {
        ownerWindow.clearTimeout(timeoutId);
        timeoutId = null;
      }
      attachedTarget = target;
      if (typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ behavior: "instant", block: "center" });
      }
      const layout = measureSpotlight(ownerWindow, target);
      if (layout === null) {
        degradeToToast();
        return;
      }
      resolvedRequestIdRef.current = spotlight.requestId;
      setResolved({ requestId: spotlight.requestId, layout });
      ownerWindow.addEventListener("resize", updatePosition);
      ownerWindow.addEventListener("scroll", updatePosition, true);
      ownerWindow.addEventListener("keydown", handleKeyDown, true);
      doc.addEventListener("pointerdown", handleTargetPointerDown, true);
    };

    const tryFind = () => {
      if (!active) return false;
      const candidate = querySpotlightTarget(doc, spotlight.anchor);
      if (candidate === null) return false;
      attach(candidate);
      return true;
    };

    // Wait for the destination route if navigation is still settling.
    if (spotlight.targetPath === undefined || pathname === spotlight.targetPath) {
      if (!tryFind() && doc.body) {
        observer = new MutationObserver(() => {
          tryFind();
        });
        observer.observe(doc.body, { childList: true, subtree: true, attributes: true });
      }
    }

    if (attachedTarget === null) {
      timeoutId = ownerWindow.setTimeout(() => {
        if (!tryFind()) {
          degradeToToast();
        }
      }, resolveTimeoutMs);
    }

    return () => {
      active = false;
      cleanupTracking();
    };
  }, [ownerWindow, pathname, resolveTimeoutMs, spotlight]);

  const activeLayout =
    spotlight !== null && resolved !== null && resolved.requestId === spotlight.requestId
      ? resolved.layout
      : null;

  if (spotlight === null || activeLayout === null) {
    return null;
  }

  const mountNode = portalContainer ?? ownerWindow.document.body;
  if (!mountNode) return null;

  return createPortal(
    <div
      data-slot="whats-new-spotlight"
      data-spotlight-anchor={spotlight.anchor}
      className="pointer-events-none fixed inset-0 z-[75] [-webkit-app-region:no-drag]"
    >
      {activeLayout.scrims.map((scrim) => (
        <div
          key={scrim.side}
          data-slot="whats-new-spotlight-scrim"
          data-spotlight-side={scrim.side}
          aria-hidden="true"
          className="dialog-backdrop pointer-events-auto fixed cursor-pointer"
          style={{
            left: `${scrim.left}px`,
            top: `${scrim.top}px`,
            width: `${scrim.width}px`,
            height: `${scrim.height}px`,
          }}
          onClick={dismissWhatsNewSpotlight}
        />
      ))}

      <div
        data-slot="whats-new-spotlight-ring"
        aria-hidden="true"
        className="pointer-events-none fixed rounded-xl border-2 border-ring ring-4 ring-ring/20"
        style={{
          left: `${activeLayout.cutout.left}px`,
          top: `${activeLayout.cutout.top}px`,
          width: `${activeLayout.cutout.width}px`,
          height: `${activeLayout.cutout.height}px`,
        }}
      />

      <div
        data-slot="whats-new-spotlight-coachmark"
        role="dialog"
        aria-label={m(whatsNewCopy.spotlightAriaLabel)}
        className="pointer-events-auto fixed z-[76] rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-lg"
        style={{
          left: `${activeLayout.coachmark.left}px`,
          top: `${activeLayout.coachmark.top}px`,
          width: `${activeLayout.coachmark.width}px`,
        }}
      >
        <div className="flex items-start justify-between gap-2">
          <strong className="text-sm font-semibold text-foreground">{spotlight.title}</strong>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={m(whatsNewCopy.closeSpotlight)}
            onClick={dismissWhatsNewSpotlight}
          >
            <XIcon />
          </Button>
        </div>
        <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{spotlight.body}</p>
        <div className="mt-3 flex items-center justify-between gap-3">
          <span className="text-2xs text-muted-foreground">
            {m(whatsNewCopy.spotlightDismissHint)}
          </span>
          <Button size="xs" onClick={dismissWhatsNewSpotlight}>
            {m(whatsNewCopy.gotIt)}
          </Button>
        </div>
      </div>
    </div>,
    mountNode,
  );
}
