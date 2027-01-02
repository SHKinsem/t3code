import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../../lib/storage";

export type CoordinatorBoardScope = "coordinator" | "project";

export interface StoredCoordinatorBinding {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface PendingCoordinatorBindingEntry {
  readonly token: number;
  readonly binding: StoredCoordinatorBinding | null;
}

interface CoordinatorHubStoreState {
  coordinatorByProjectKey: Record<string, StoredCoordinatorBinding>;
  /**
   * In-memory optimistic binding writes while `server.updateSettings` is in flight.
   * Never persisted to localStorage so a fresh load always honors server state first.
   */
  pendingCoordinatorByProjectKey: Record<string, PendingCoordinatorBindingEntry>;
  preferredProviderInstanceId: string | null;
  boardOpenByProjectKey: Record<string, boolean>;
  boardScopeByProjectKey: Record<string, CoordinatorBoardScope>;
  boardWidthPx: number;
  quickLaunchDraftByProjectKey: Record<string, string>;
  /** In-memory thread keys launched via the Coordinator Hub quick-launch composer per project. */
  quickLaunchedThreadKeysByProjectKey: Record<string, ReadonlyArray<string>>;
  setProjectCoordinator: (projectKey: string, threadRef: ScopedThreadRef) => void;
  clearProjectCoordinator: (projectKey: string) => void;
  setPendingProjectCoordinator: (
    projectKey: string,
    threadRef: ScopedThreadRef | null,
    token: number,
  ) => void;
  clearPendingProjectCoordinator: (projectKey: string, token: number) => void;
  setPreferredProviderInstanceId: (instanceId: string | null) => void;
  setBoardOpen: (projectKey: string, open: boolean) => void;
  setBoardScope: (projectKey: string, scope: CoordinatorBoardScope) => void;
  setBoardWidthPx: (widthPx: number) => void;
  setQuickLaunchDraft: (projectKey: string, prompt: string) => void;
  recordQuickLaunchedThread: (projectKey: string, threadRef: ScopedThreadRef) => void;
}

const COORDINATOR_HUB_STORAGE_KEY = "t3code:coordinator-hub:v1";
export const DEFAULT_COORDINATOR_BOARD_WIDTH_PX = 420;
const MIN_BOARD_WIDTH_PX = 320;
const MAX_BOARD_WIDTH_PX = 820;

export function clampCoordinatorBoardWidth(widthPx: number): number {
  if (!Number.isFinite(widthPx)) return DEFAULT_COORDINATOR_BOARD_WIDTH_PX;
  return Math.max(MIN_BOARD_WIDTH_PX, Math.min(MAX_BOARD_WIDTH_PX, Math.round(widthPx)));
}

export const useCoordinatorHubStore = create<CoordinatorHubStoreState>()(
  persist(
    (set) => ({
      coordinatorByProjectKey: {},
      pendingCoordinatorByProjectKey: {},
      preferredProviderInstanceId: null,
      boardOpenByProjectKey: {},
      boardScopeByProjectKey: {},
      boardWidthPx: DEFAULT_COORDINATOR_BOARD_WIDTH_PX,
      quickLaunchDraftByProjectKey: {},
      quickLaunchedThreadKeysByProjectKey: {},
      setProjectCoordinator: (projectKey, threadRef) =>
        set((state) => {
          const environmentId = EnvironmentId.make(threadRef.environmentId);
          const threadId = ThreadId.make(threadRef.threadId);
          const existing = state.coordinatorByProjectKey[projectKey];
          if (existing?.environmentId === environmentId && existing.threadId === threadId) {
            return state;
          }
          return {
            coordinatorByProjectKey: {
              ...state.coordinatorByProjectKey,
              [projectKey]: {
                environmentId,
                threadId,
              },
            },
          };
        }),
      clearProjectCoordinator: (projectKey) =>
        set((state) => {
          if (!(projectKey in state.coordinatorByProjectKey)) return state;
          const { [projectKey]: _removed, ...rest } = state.coordinatorByProjectKey;
          return { coordinatorByProjectKey: rest };
        }),
      setPendingProjectCoordinator: (projectKey, threadRef, token) =>
        set((state) => ({
          pendingCoordinatorByProjectKey: {
            ...state.pendingCoordinatorByProjectKey,
            [projectKey]: {
              token,
              binding:
                threadRef === null
                  ? null
                  : {
                      environmentId: EnvironmentId.make(threadRef.environmentId),
                      threadId: ThreadId.make(threadRef.threadId),
                    },
            },
          },
        })),
      clearPendingProjectCoordinator: (projectKey, token) =>
        set((state) => {
          const current = state.pendingCoordinatorByProjectKey[projectKey];
          if (current === undefined || current.token !== token) return state;
          const { [projectKey]: _removed, ...rest } = state.pendingCoordinatorByProjectKey;
          return { pendingCoordinatorByProjectKey: rest };
        }),
      setPreferredProviderInstanceId: (instanceId) =>
        set({ preferredProviderInstanceId: instanceId }),
      setBoardOpen: (projectKey, open) =>
        set((state) => ({
          boardOpenByProjectKey: {
            ...state.boardOpenByProjectKey,
            [projectKey]: open,
          },
        })),
      setBoardScope: (projectKey, scope) =>
        set((state) => ({
          boardScopeByProjectKey: {
            ...state.boardScopeByProjectKey,
            [projectKey]: scope,
          },
        })),
      setBoardWidthPx: (widthPx) => set({ boardWidthPx: clampCoordinatorBoardWidth(widthPx) }),
      setQuickLaunchDraft: (projectKey, prompt) =>
        set((state) => {
          const existing = state.quickLaunchDraftByProjectKey[projectKey] ?? "";
          if (existing === prompt) return state;
          if (prompt.length === 0) {
            if (!(projectKey in state.quickLaunchDraftByProjectKey)) return state;
            const { [projectKey]: _removed, ...rest } = state.quickLaunchDraftByProjectKey;
            return { quickLaunchDraftByProjectKey: rest };
          }
          return {
            quickLaunchDraftByProjectKey: {
              ...state.quickLaunchDraftByProjectKey,
              [projectKey]: prompt,
            },
          };
        }),
      recordQuickLaunchedThread: (projectKey, threadRef) =>
        set((state) => {
          const key = scopedThreadKey(threadRef);
          const existing = state.quickLaunchedThreadKeysByProjectKey[projectKey] ?? [];
          if (existing.includes(key)) return state;
          return {
            quickLaunchedThreadKeysByProjectKey: {
              ...state.quickLaunchedThreadKeysByProjectKey,
              [projectKey]: [...existing, key],
            },
          };
        }),
    }),
    {
      name: COORDINATOR_HUB_STORAGE_KEY,
      version: 1,
      partialize: (state) => ({
        coordinatorByProjectKey: state.coordinatorByProjectKey,
        preferredProviderInstanceId: state.preferredProviderInstanceId,
        boardOpenByProjectKey: state.boardOpenByProjectKey,
        boardScopeByProjectKey: state.boardScopeByProjectKey,
        boardWidthPx: state.boardWidthPx,
        quickLaunchDraftByProjectKey: state.quickLaunchDraftByProjectKey,
      }),
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
    },
  ),
);
