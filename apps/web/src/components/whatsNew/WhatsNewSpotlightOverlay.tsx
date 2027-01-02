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

function querySpotlightCandidates(doc: Document, anchor: string): ReadonlyArray<HTMLElement> {
  const escaped =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(anchor)
      : anchor.replaceAll('"', '\\"');
  return [...doc.querySelectorAll<HTMLElement>(`[data-whats-new-target="${escaped}"]`)];
}

function isVisibleSpotlightCandidate(view: Window, target: HTMLElement): boolean {
  if (!target.isConnected) return false;
  const style = view.getComputedStyle(target);
  if (
    style.display === "none" ||
    style.visibility === "hidden" ||
    style.visibility === "collapse"
  ) {
    return false;
  }
  const rect = target.getBoundingClientRect();
  return (
    Number.isFinite(rect.width) && Number.isFinite(rect.height) && rect.width > 0 && rect.height > 0
  );
}

function querySpotlightTarget(view: Window, doc: Document, anchor: string): HTMLElement | null {
  for (const candidate of querySpotlightCandidates(doc, anchor)) {
    if (isVisibleSpotlightCandidate(view, candidate)) {
      return candidate;
    }
  }
  return null;
}

function measureSpotlight(view: Window, target: HTMLElement): SpotlightLayout | null {
  if (!isVisibleSpotlightCandidate(view, target)) return null;
  const rect = target.getBoundingClientRect();
  return computeSpotlightLayout({
    rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    viewportWidth: view.innerWidth,
    viewportHeight: view.innerHeight,
  });
}

function sameSpotlightLayout(left: SpotlightLayout, right: SpotlightLayout): boolean {
  if (
    left.cutout.left !== right.cutout.left ||
    left.cutout.top !== right.cutout.top ||
    left.cutout.width !== right.cutout.width ||
    left.cutout.height !== right.cutout.height ||
    left.coachmark.left !== right.coachmark.left ||
    left.coachmark.top !== right.coachmark.top ||
    left.coachmark.width !== right.coachmark.width
  ) {
    return false;
  }
  for (let i = 0; i < left.scrims.length; i += 1) {
    const a = left.scrims[i];
    const b = right.scrims[i];
    if (
      !a ||
      !b ||
      a.left !== b.left ||
      a.top !== b.top ||
      a.width !== b.width ||
      a.height !== b.height
    ) {
      return false;
    }
  }
  return true;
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
    const windowResizeObserver = (
      ownerWindow as Window & { ResizeObserver?: typeof ResizeObserver }
    ).ResizeObserver;
    const ResizeObserverCtor =
      typeof windowResizeObserver === "function"
        ? windowResizeObserver
        : typeof ResizeObserver === "function"
          ? ResizeObserver
          : null;
    let active = true;
    let attachedTarget: HTMLElement | null = null;
    let committedLayout: SpotlightLayout | null = null;
    let listenersAttached = false;
    let bodyObserver: MutationObserver | null = null;
    let targetAttrObserver: MutationObserver | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let timeoutId: number | null = null;

    const cleanupTracking = () => {
      if (timeoutId !== null) {
        ownerWindow.clearTimeout(timeoutId);
        timeoutId = null;
      }
      bodyObserver?.disconnect();
      bodyObserver = null;
      targetAttrObserver?.disconnect();
      targetAttrObserver = null;
      resizeObserver?.disconnect();
      resizeObserver = null;
      if (listenersAttached) {
        listenersAttached = false;
        ownerWindow.removeEventListener("resize", reconcileAttachedTarget);
        ownerWindow.removeEventListener("scroll", reconcileAttachedTarget, true);
        ownerWindow.removeEventListener("keydown", handleKeyDown, true);
        doc.removeEventListener("pointerdown", handleTargetPointerDown, true);
      }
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

    const commitLayout = (layout: SpotlightLayout) => {
      if (committedLayout !== null && sameSpotlightLayout(committedLayout, layout)) {
        return;
      }
      committedLayout = layout;
      setResolved({ requestId: spotlight.requestId, layout });
    };

    const isSpotlightInternalMutation = (records: ReadonlyArray<MutationRecord>): boolean => {
      const overlay = doc.querySelector('[data-slot="whats-new-spotlight"]');
      if (overlay === null) return false;
      return records.every((record) => overlay.contains(record.target));
    };

    const bindTargetObservers = (target: HTMLElement) => {
      resizeObserver?.disconnect();
      resizeObserver = null;
      targetAttrObserver?.disconnect();
      targetAttrObserver = null;

      if (ResizeObserverCtor !== null) {
        const nextResizeObserver = new ResizeObserverCtor(() => {
          reconcileAttachedTarget();
        });
        nextResizeObserver.observe(target);
        resizeObserver = nextResizeObserver;
      }

      targetAttrObserver = new MutationObserver(() => {
        reconcileAttachedTarget();
      });
      targetAttrObserver.observe(target, {
        attributes: true,
        attributeFilter: ["style", "class", "hidden", "data-whats-new-target"],
      });
    };

    const rebindTarget = (target: HTMLElement, scrollFirst: boolean): boolean => {
      if (scrollFirst && typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ behavior: "instant", block: "center" });
      }
      let layout = measureSpotlight(ownerWindow, target);
      if (layout === null && !scrollFirst && typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ behavior: "instant", block: "center" });
        layout = measureSpotlight(ownerWindow, target);
      }
      if (layout === null) return false;
      attachedTarget = target;
      bindTargetObservers(target);
      commitLayout(layout);
      return true;
    };

    const reconcileAttachedTarget = () => {
      if (!active || attachedTarget === null) return;
      const stillMatching =
        attachedTarget.isConnected &&
        attachedTarget.getAttribute("data-whats-new-target") === spotlight.anchor;

      if (!stillMatching) {
        const replacement = querySpotlightTarget(ownerWindow, doc, spotlight.anchor);
        if (replacement !== null && rebindTarget(replacement, false)) {
          return;
        }
        dismiss();
        return;
      }

      const layout = measureSpotlight(ownerWindow, attachedTarget);
      if (layout === null) {
        const replacement = querySpotlightTarget(ownerWindow, doc, spotlight.anchor);
        if (
          replacement !== null &&
          replacement !== attachedTarget &&
          rebindTarget(replacement, false)
        ) {
          return;
        }
        dismiss();
        return;
      }

      commitLayout(layout);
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

    const observePendingCandidates = () => {
      if (ResizeObserverCtor === null || !active || attachedTarget !== null) return;
      resizeObserver?.disconnect();
      const pending = querySpotlightCandidates(doc, spotlight.anchor);
      if (pending.length === 0) {
        resizeObserver = null;
        return;
      }
      const nextResizeObserver = new ResizeObserverCtor(() => {
        tryFind();
      });
      for (const candidate of pending) {
        nextResizeObserver.observe(candidate);
      }
      resizeObserver = nextResizeObserver;
    };

    const attach = (target: HTMLElement) => {
      if (!active) return false;
      bodyObserver?.disconnect();
      bodyObserver = null;
      resizeObserver?.disconnect();
      resizeObserver = null;
      if (timeoutId !== null) {
        ownerWindow.clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (!rebindTarget(target, true)) {
        degradeToToast();
        return false;
      }
      resolvedRequestIdRef.current = spotlight.requestId;
      if (!listenersAttached) {
        listenersAttached = true;
        ownerWindow.addEventListener("resize", reconcileAttachedTarget);
        ownerWindow.addEventListener("scroll", reconcileAttachedTarget, true);
        ownerWindow.addEventListener("keydown", handleKeyDown, true);
        doc.addEventListener("pointerdown", handleTargetPointerDown, true);
      }
      if (doc.body) {
        bodyObserver = new MutationObserver((records) => {
          if (isSpotlightInternalMutation(records)) return;
          reconcileAttachedTarget();
        });
        bodyObserver.observe(doc.body, { childList: true, subtree: true });
      }
      return true;
    };

    const tryFind = () => {
      if (!active || attachedTarget !== null) return false;
      const candidate = querySpotlightTarget(ownerWindow, doc, spotlight.anchor);
      if (candidate === null) {
        observePendingCandidates();
        return false;
      }
      return attach(candidate);
    };

    // Wait for the destination route if navigation is still settling.
    if (spotlight.targetPath === undefined || pathname === spotlight.targetPath) {
      if (!tryFind() && doc.body) {
        bodyObserver = new MutationObserver(() => {
          tryFind();
        });
        bodyObserver.observe(doc.body, { childList: true, subtree: true, attributes: true });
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
