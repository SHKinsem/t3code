import {
  resolveWhatsNewHistory,
  type WhatsNewDecision,
  type WhatsNewRelease,
  type WhatsNewSettingsWebPath,
} from "@t3tools/client-runtime/whats-new";
import { create } from "zustand";

export interface WhatsNewDialogState {
  readonly open: boolean;
  readonly source: "auto" | "manual";
  readonly mode: "fresh" | "upgrade" | "history";
  readonly targetVersion: string | null;
  readonly previousVersion: string | null;
  readonly releases: ReadonlyArray<WhatsNewRelease>;
  readonly skippedSilentCount: number;
}

export interface WhatsNewSpotlightRequest {
  readonly requestId: number;
  readonly anchor: string;
  readonly targetPath?: WhatsNewSettingsWebPath;
  readonly title: string;
  readonly body: string;
  readonly fallbackHint: string;
}

interface WhatsNewStoreState {
  readonly dialog: WhatsNewDialogState;
  readonly spotlight: WhatsNewSpotlightRequest | null;
}

const CLOSED_DIALOG: WhatsNewDialogState = {
  open: false,
  source: "manual",
  mode: "history",
  targetVersion: null,
  previousVersion: null,
  releases: [],
  skippedSilentCount: 0,
};

let nextSpotlightRequestId = 0;

export const useWhatsNewStore = create<WhatsNewStoreState>(() => ({
  dialog: CLOSED_DIALOG,
  spotlight: null,
}));

export function openWhatsNewAuto(decision: WhatsNewDecision): void {
  if (decision.action !== "show" || decision.releases.length === 0) return;
  useWhatsNewStore.setState({
    dialog: {
      open: true,
      source: "auto",
      mode: decision.mode === "fresh" ? "fresh" : "upgrade",
      targetVersion: decision.targetVersion,
      previousVersion: decision.previousVersion,
      releases: decision.releases,
      skippedSilentCount: decision.skippedSilentCount,
    },
    spotlight: null,
  });
}

export function openWhatsNewHistory(currentVersion?: string | null): void {
  const releases = resolveWhatsNewHistory({ currentVersion });
  useWhatsNewStore.setState({
    dialog: {
      open: true,
      source: "manual",
      mode: "history",
      targetVersion: releases[0]?.version ?? null,
      previousVersion: null,
      releases,
      skippedSilentCount: 0,
    },
    spotlight: null,
  });
}

export function closeWhatsNewDialog(): void {
  useWhatsNewStore.setState((state) => ({
    dialog: { ...state.dialog, open: false },
  }));
}

export function startWhatsNewSpotlight(request: Omit<WhatsNewSpotlightRequest, "requestId">): void {
  nextSpotlightRequestId += 1;
  useWhatsNewStore.setState({
    spotlight: {
      ...request,
      requestId: nextSpotlightRequestId,
    },
  });
}

export function dismissWhatsNewSpotlight(): void {
  useWhatsNewStore.setState((state) => (state.spotlight === null ? state : { spotlight: null }));
}

export function __resetWhatsNewStoreForTests(): void {
  nextSpotlightRequestId = 0;
  useWhatsNewStore.setState({
    dialog: CLOSED_DIALOG,
    spotlight: null,
  });
}
