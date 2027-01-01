import { useAtomValue } from "@effect/atom-react";
import { presentConnectionState } from "@t3tools/client-runtime/connection";
import {
  homeProjectScopeLookupKeys,
  homeProjectScopeStorageKey,
  type HomeProjectScope,
} from "@t3tools/client-runtime/state/home-project-scopes";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import {
  buildProjectCollapsePatch,
  buildSidebarLayoutMigrationPatch,
  collapsedArrayToRecord,
  collapsedRecordToArray,
  createDebouncedCollapseSync,
  createSidebarLayoutOptimisticOverlay,
  createSidebarSectionsOptimisticController,
  reorderProjectOrder,
  resolveEffectiveSidebarLayout,
  resolveProjectCollapsed,
  sameSidebarLayoutSettings,
  sameSidebarProjectSectionsConfig,
  sameSidebarSyncAnchor,
  selectSidebarSyncAnchor,
  type ResolvedSidebarLayout,
  type SidebarSyncAnchorSelection,
  type SidebarSyncEnvironmentCandidate,
} from "@t3tools/client-runtime/state/sidebar-layout-sync";
import { normalizeSidebarProjectSections } from "@t3tools/client-runtime/state/sidebar-project-sections";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
  DEFAULT_SIDEBAR_PROJECT_SECTIONS,
  type SidebarLayoutSettings,
  type SidebarLayoutSettingsPatch,
  type SidebarProjectGroupingMode,
  type SidebarProjectSectionsConfig,
  type SidebarProjectSortOrder,
} from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useSyncExternalStore } from "react";

import { environmentCatalog } from "../connection/catalog";
import type { Preferences } from "../persistence/mobile-preferences";
import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { mobileProjectGroupingModePatch } from "./project-grouping.logic";
import { environmentProjects } from "./projects";
import { serverEnvironment } from "./server";
import { environmentSession, sessionHasScope } from "./session";
import { environmentSnapshotAtom } from "./shell";

const DEFAULT_MOBILE_BORING_SIDEBAR_ENABLED = false;

const layoutOverlay = createSidebarLayoutOptimisticOverlay();

export const mobileSidebarSyncAnchorAtom = Atom.make((get): SidebarSyncAnchorSelection => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const prefsResult = get(mobilePreferencesAtom);
  const preferredAnchor = AsyncResult.isSuccess(prefsResult)
    ? (prefsResult.value.sidebarSyncAnchorEnvironmentId ?? null)
    : null;
  const candidates: SidebarSyncEnvironmentCandidate[] = [];
  for (const [environmentId, entry] of catalog.entries) {
    const rawState = Option.getOrUndefined(
      AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))),
    );
    const connection =
      entry.unsupportedReason !== undefined
        ? { phase: "unsupported" as const }
        : rawState !== undefined
          ? presentConnectionState(rawState)
          : { phase: "idle" as const };
    const config = get(serverEnvironment.configValueAtom(environmentId));
    const sessionState = get(environmentSession.sessionStateAtom(environmentId));
    candidates.push({
      environmentId,
      connected: connection.phase === "connected",
      hasConfig: config !== null,
      supportsSidebarLayoutSync: config?.environment.capabilities.sidebarLayoutSync === true,
      canWriteSettings: !sessionDeniesScope(sessionState, AuthSettingsWriteScope),
      alwaysOn: config?.environment.alwaysOn,
      settings: config?.settings ?? null,
    });
  }
  return selectSidebarSyncAnchor({
    candidates,
    preferredAnchorEnvironmentId: preferredAnchor,
  });
}).pipe(Atom.withLabel("mobile-sidebar-sync-anchor"), Atom.withEquality(sameSidebarSyncAnchor));

export const mobileSidebarSyncAnchorSectionsAtom = Atom.make(
  (get): SidebarProjectSectionsConfig => {
    const anchor = get(mobileSidebarSyncAnchorAtom);
    if (anchor.environmentId === null) return DEFAULT_SIDEBAR_PROJECT_SECTIONS;
    return (
      get(serverEnvironment.settingsValueAtom(anchor.environmentId))?.sidebarProjectSections ??
      DEFAULT_SIDEBAR_PROJECT_SECTIONS
    );
  },
).pipe(
  Atom.withLabel("mobile-sidebar-sync-anchor-sections"),
  Atom.withEquality(sameSidebarProjectSectionsConfig),
);

export const mobileSidebarSyncAnchorLayoutAtom = Atom.make((get): SidebarLayoutSettings => {
  const anchor = get(mobileSidebarSyncAnchorAtom);
  if (anchor.environmentId === null) return DEFAULT_SIDEBAR_LAYOUT_SETTINGS;
  return (
    get(serverEnvironment.settingsValueAtom(anchor.environmentId))?.sidebarLayout ??
    DEFAULT_SIDEBAR_LAYOUT_SETTINGS
  );
}).pipe(
  Atom.withLabel("mobile-sidebar-sync-anchor-layout"),
  Atom.withEquality(sameSidebarLayoutSettings),
);

const sectionsOptimisticController = createSidebarSectionsOptimisticController({
  readServerConfig: () => appAtomRegistry.get(mobileSidebarSyncAnchorSectionsAtom),
  subscribeServerConfig: (listener) => {
    let initial = true;
    return appAtomRegistry.subscribe(
      mobileSidebarSyncAnchorSectionsAtom,
      (value) => {
        if (initial) {
          initial = false;
          return;
        }
        listener(value);
      },
      { immediate: true },
    );
  },
});

function canWriteAnchorLayout(
  anchor: SidebarSyncAnchorSelection,
): anchor is SidebarSyncAnchorSelection & { readonly environmentId: EnvironmentId } {
  if (anchor.environmentId === null || !anchor.supportsSidebarLayoutSync || !anchor.writable) {
    return false;
  }
  const sessionState = appAtomRegistry.get(
    environmentSession.sessionStateAtom(anchor.environmentId),
  );
  return sessionHasScope(sessionState, AuthSettingsWriteScope);
}

function sendLayoutPatchToAnchor(
  patch: SidebarLayoutSettingsPatch,
  options?: { readonly overlayId?: number | undefined },
): void {
  const anchor = appAtomRegistry.get(mobileSidebarSyncAnchorAtom);
  if (!canWriteAnchorLayout(anchor)) {
    if (options?.overlayId !== undefined) layoutOverlay.fail(options.overlayId);
    return;
  }
  const overlayId = options?.overlayId ?? layoutOverlay.begin(patch);
  const stampedPatch: SidebarLayoutSettingsPatch = {
    ...patch,
    updatedAt: patch.updatedAt ?? new Date().toISOString(),
  };
  void runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    {
      environmentId: anchor.environmentId,
      input: { patch: { sidebarLayout: stampedPatch } },
    },
    { reportFailure: false },
  ).then((result) => {
    if (AsyncResult.isSuccess(result)) {
      layoutOverlay.settle(overlayId, appAtomRegistry.get(mobileSidebarSyncAnchorLayoutAtom));
    } else {
      layoutOverlay.fail(overlayId);
    }
  });
}

let pendingCollapseOverlayIds: number[] = [];
const debouncedCollapseSync = createDebouncedCollapseSync({
  onFlush: (delta) => {
    const patch: SidebarLayoutSettingsPatch = {
      ...(delta.collapsedSections ? { collapsedSections: delta.collapsedSections } : {}),
      ...(delta.collapsedProjects ? { collapsedProjects: delta.collapsedProjects } : {}),
    };
    const mergedOverlayId = layoutOverlay.begin(patch);
    const oldIds = pendingCollapseOverlayIds;
    pendingCollapseOverlayIds = [];
    for (const id of oldIds) layoutOverlay.fail(id);
    sendLayoutPatchToAnchor(patch, { overlayId: mergedOverlayId });
  },
});

function localSnapshotFromPreferences(preferences: Preferences) {
  return {
    boringSidebarEnabled: preferences.boringSidebarEnabled === true,
    explicitBoringSidebarEnabled: typeof preferences.boringSidebarEnabled === "boolean",
    projectGroupingMode:
      preferences.projectGroupingMode ??
      (preferences.projectGroupingEnabled === false ? "separate" : "repository"),
    projectGroupingOverrides: preferences.projectGroupingOverrides ?? {},
    projectSortOrder: preferences.projectSortOrder ?? "updated_at",
    projectOrder: preferences.projectOrder ?? [],
    collapsedSections: collapsedArrayToRecord(preferences.threadListCollapsedSections ?? []),
    collapsedProjects: collapsedArrayToRecord(preferences.threadListCollapsedProjectFolders ?? []),
  };
}

export interface MobileSidebarLayoutState extends ResolvedSidebarLayout {
  readonly loaded: boolean;
  readonly anchor: SidebarSyncAnchorSelection;
  readonly preferredAnchorEnvironmentId: EnvironmentId | null;
  readonly syncCollapseState: boolean;
  readonly sectionsConfig: SidebarProjectSectionsConfig;
  readonly collapsedSectionIdSet: ReadonlySet<string>;
  readonly collapsedProjectKeySet: ReadonlySet<string>;
}

function buildMobileSidebarLayoutState(input: {
  readonly preferencesResult: Atom.Type<typeof mobilePreferencesAtom>;
  readonly anchor: SidebarSyncAnchorSelection;
  readonly rawServerLayout: SidebarLayoutSettings;
  readonly rawServerSections: SidebarProjectSectionsConfig;
  readonly pendingSections: SidebarProjectSectionsConfig | null;
}): MobileSidebarLayoutState {
  const loaded = AsyncResult.isSuccess(input.preferencesResult);
  const preferences: Preferences = loaded ? input.preferencesResult.value : {};
  const syncCollapseState = preferences.sidebarSyncCollapseState !== false;
  const effectiveServerLayout = layoutOverlay.apply(input.rawServerLayout);
  const resolved = resolveEffectiveSidebarLayout({
    serverLayout: effectiveServerLayout,
    anchorSupportsSync: input.anchor.supportsSidebarLayoutSync,
    syncCollapseState,
    local: localSnapshotFromPreferences(preferences),
    defaultBoringSidebarEnabled: DEFAULT_MOBILE_BORING_SIDEBAR_ENABLED,
  });
  const sectionsConfig =
    input.pendingSections ?? normalizeSidebarProjectSections(input.rawServerSections);
  return {
    ...resolved,
    loaded,
    anchor: input.anchor,
    preferredAnchorEnvironmentId: preferences.sidebarSyncAnchorEnvironmentId ?? null,
    syncCollapseState,
    sectionsConfig,
    collapsedSectionIdSet: new Set(collapsedRecordToArray(resolved.collapsedSections)),
    collapsedProjectKeySet: new Set(collapsedRecordToArray(resolved.collapsedProjects)),
  };
}

export const mobileProjectGroupingSettingsAtom = Atom.make((get) => {
  const preferencesResult = get(mobilePreferencesAtom);
  const anchor = get(mobileSidebarSyncAnchorAtom);
  const rawServerLayout = get(mobileSidebarSyncAnchorLayoutAtom);
  const preferences: Preferences = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value
    : {};
  const resolved = resolveEffectiveSidebarLayout({
    serverLayout: rawServerLayout,
    anchorSupportsSync: anchor.supportsSidebarLayoutSync,
    syncCollapseState: preferences.sidebarSyncCollapseState !== false,
    local: localSnapshotFromPreferences(preferences),
    defaultBoringSidebarEnabled: DEFAULT_MOBILE_BORING_SIDEBAR_ENABLED,
  });
  return {
    sidebarProjectGroupingMode: resolved.projectGroupingMode,
    sidebarProjectGroupingOverrides: resolved.projectGroupingOverrides,
  };
}).pipe(Atom.withLabel("mobile-project-grouping-settings"));

export function readMobileSidebarLayout(): MobileSidebarLayoutState {
  return buildMobileSidebarLayoutState({
    preferencesResult: appAtomRegistry.get(mobilePreferencesAtom),
    anchor: appAtomRegistry.get(mobileSidebarSyncAnchorAtom),
    rawServerLayout: appAtomRegistry.get(mobileSidebarSyncAnchorLayoutAtom),
    rawServerSections: appAtomRegistry.get(mobileSidebarSyncAnchorSectionsAtom),
    pendingSections: sectionsOptimisticController.getSnapshot().pendingConfig,
  });
}

export function useMobileSidebarLayout(): MobileSidebarLayoutState {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const anchor = useAtomValue(mobileSidebarSyncAnchorAtom);
  const rawServerLayout = useAtomValue(mobileSidebarSyncAnchorLayoutAtom);
  const rawServerSections = useAtomValue(mobileSidebarSyncAnchorSectionsAtom);
  useSyncExternalStore(layoutOverlay.subscribe, layoutOverlay.getEntries, layoutOverlay.getEntries);
  const pendingSections = useSyncExternalStore(
    sectionsOptimisticController.subscribe,
    () => sectionsOptimisticController.getSnapshot().pendingConfig,
    () => null,
  );
  return buildMobileSidebarLayoutState({
    preferencesResult,
    anchor,
    rawServerLayout,
    rawServerSections,
    pendingSections,
  });
}

export function setMobileSyncedBoringSidebarEnabled(enabled: boolean): void {
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, { boringSidebarEnabled: enabled });
  sendLayoutPatchToAnchor({ boringSidebarEnabled: enabled });
}

export function setMobileSyncedProjectGroupingMode(mode: SidebarProjectGroupingMode): void {
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, mobileProjectGroupingModePatch(mode));
  sendLayoutPatchToAnchor({ projectGroupingMode: mode });
}

export function setMobileSyncedProjectSortOrder(sortOrder: SidebarProjectSortOrder): void {
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, { projectSortOrder: sortOrder });
  sendLayoutPatchToAnchor({ projectSortOrder: sortOrder });
}

export function reorderMobileSyncedProjects(
  scopes: ReadonlyArray<HomeProjectScope>,
  fromIndex: number,
  toIndex: number,
): void {
  if (fromIndex === toIndex || !scopes[fromIndex] || !scopes[toIndex]) return;
  const current = readMobileSidebarLayout();
  const allStorageKeys = new Set(scopes.map(homeProjectScopeStorageKey));
  const nextOrder = reorderProjectOrder({
    currentOrder: current.projectOrder,
    groups: scopes,
    fromIndex,
    toIndex,
    getStorageKey: homeProjectScopeStorageKey,
    getLookupKeys: (scope) => {
      const own = homeProjectScopeStorageKey(scope);
      const others = new Set(allStorageKeys);
      others.delete(own);
      return homeProjectScopeLookupKeys(scope, others);
    },
  });
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, { projectOrder: nextOrder });
  sendLayoutPatchToAnchor({ projectOrder: nextOrder });
}

export function toggleMobileSyncedSection(sectionId: string): void {
  const current = readMobileSidebarLayout();
  if (!current.loaded) return;
  const nextCollapsed = !current.collapsedSectionIdSet.has(sectionId);
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
    transform: (prefs) => {
      const next = new Set(prefs.threadListCollapsedSections ?? []);
      if (nextCollapsed) next.add(sectionId);
      else next.delete(sectionId);
      return { threadListCollapsedSections: [...next] };
    },
  });
  if (!current.syncCollapseState || !canWriteAnchorLayout(current.anchor)) return;
  const delta = { [sectionId]: nextCollapsed ? true : null };
  pendingCollapseOverlayIds.push(layoutOverlay.begin({ collapsedSections: delta }));
  debouncedCollapseSync.enqueue({ collapsedSections: delta });
}

export function toggleMobileSyncedProjectFolder(
  scope: HomeProjectScope,
  otherStorageKeys?: ReadonlySet<string>,
): void {
  const current = readMobileSidebarLayout();
  if (!current.loaded) return;
  const storageKey = homeProjectScopeStorageKey(scope);
  const lookupKeys = homeProjectScopeLookupKeys(scope, otherStorageKeys);
  const currentlyCollapsed = resolveProjectCollapsed(current.collapsedProjects, lookupKeys);
  const nextCollapsed = !currentlyCollapsed;
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
    transform: (prefs) => {
      const next = new Set(prefs.threadListCollapsedProjectFolders ?? []);
      if (nextCollapsed) {
        next.add(storageKey);
      } else {
        for (const key of lookupKeys) {
          if (!otherStorageKeys?.has(key) || key === storageKey) next.delete(key);
        }
      }
      return { threadListCollapsedProjectFolders: [...next] };
    },
  });
  if (!current.syncCollapseState || !canWriteAnchorLayout(current.anchor)) return;
  const delta = buildProjectCollapsePatch({
    storageKey,
    lookupKeys,
    otherStorageKeys,
    collapsed: nextCollapsed,
    currentCollapsedProjects: current.collapsedProjects,
  });
  pendingCollapseOverlayIds.push(layoutOverlay.begin({ collapsedProjects: delta }));
  debouncedCollapseSync.enqueue({ collapsedProjects: delta });
}

export function saveMobileSidebarProjectSections(next: SidebarProjectSectionsConfig): void {
  const anchor = appAtomRegistry.get(mobileSidebarSyncAnchorAtom);
  if (anchor.environmentId === null || !anchor.writable) return;
  const sessionState = appAtomRegistry.get(
    environmentSession.sessionStateAtom(anchor.environmentId),
  );
  if (!sessionHasScope(sessionState, AuthSettingsWriteScope)) return;
  const { seq, normalized } = sectionsOptimisticController.beginSave(next);
  void runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    {
      environmentId: anchor.environmentId,
      input: { patch: { sidebarProjectSections: normalized } },
    },
    { reportFailure: false },
  ).then((result) => {
    if (AsyncResult.isSuccess(result)) sectionsOptimisticController.markSaved(seq);
    else sectionsOptimisticController.markFailed(seq);
  });
}

export function setMobileSidebarSyncCollapseState(enabled: boolean): void {
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
    sidebarSyncCollapseState: enabled,
  });
}

export function setMobileSidebarSyncAnchor(environmentId: EnvironmentId | null): void {
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
    sidebarSyncAnchorEnvironmentId: environmentId,
  });
}

const attemptedMigrationGenerations = new Map<EnvironmentId, number>();

const mobileSidebarSyncTriggerAtom = Atom.make((get) => {
  const anchor = get(mobileSidebarSyncAnchorAtom);
  const layout = get(mobileSidebarSyncAnchorLayoutAtom);
  const preferencesResult = get(mobilePreferencesAtom);
  if (anchor.environmentId === null) {
    return {
      anchor,
      layout,
      preferencesResult,
      sessionReady: false,
      snapshotReady: false,
      generation: null,
    };
  }
  const sessionState = get(environmentSession.sessionStateAtom(anchor.environmentId));
  const snapshot = get(environmentSnapshotAtom(anchor.environmentId));
  const generation = Option.match(
    AsyncResult.value(get(environmentCatalog.stateAtom(anchor.environmentId))),
    {
      onNone: () => null,
      onSome: (connection) => (connection.phase === "connected" ? connection.generation : null),
    },
  );
  return {
    anchor,
    layout,
    preferencesResult,
    sessionReady: sessionHasScope(sessionState, AuthSettingsWriteScope),
    snapshotReady: snapshot !== null,
    generation,
  };
}).pipe(Atom.withLabel("mobile-sidebar-sync-trigger"));

function sameStringList(left: readonly string[] | undefined, right: readonly string[]): boolean {
  if (!left) return right.length === 0;
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function mirrorServerLayoutToMobilePreferences(
  serverLayout: SidebarLayoutSettings,
  preferences: Preferences,
): void {
  if (!serverLayout.initialized) return;
  const patch: Record<string, unknown> = {};
  if (
    serverLayout.boringSidebarEnabled !== null &&
    serverLayout.boringSidebarEnabled !== preferences.boringSidebarEnabled
  ) {
    patch.boringSidebarEnabled = serverLayout.boringSidebarEnabled;
  }
  const currentMode =
    preferences.projectGroupingMode ??
    (preferences.projectGroupingEnabled === false ? "separate" : "repository");
  if (
    serverLayout.projectGroupingMode !== null &&
    serverLayout.projectGroupingMode !== currentMode
  ) {
    Object.assign(patch, mobileProjectGroupingModePatch(serverLayout.projectGroupingMode));
  }
  const currentOverrides = preferences.projectGroupingOverrides ?? {};
  const overridesChanged =
    Object.keys(serverLayout.projectGroupingOverrides).length !==
      Object.keys(currentOverrides).length ||
    Object.entries(serverLayout.projectGroupingOverrides).some(
      ([key, value]) => currentOverrides[key] !== value,
    );
  if (overridesChanged) {
    patch.projectGroupingOverrides = { ...serverLayout.projectGroupingOverrides };
  }
  const currentSort = preferences.projectSortOrder ?? "updated_at";
  if (serverLayout.projectSortOrder !== null && serverLayout.projectSortOrder !== currentSort) {
    patch.projectSortOrder = serverLayout.projectSortOrder;
  }
  if (!sameStringList(preferences.projectOrder, serverLayout.projectOrder)) {
    patch.projectOrder = [...serverLayout.projectOrder];
  }
  if (preferences.sidebarSyncCollapseState !== false) {
    const nextCollapsedSections = collapsedRecordToArray(serverLayout.collapsedSections);
    if (!sameStringList(preferences.threadListCollapsedSections, nextCollapsedSections)) {
      patch.threadListCollapsedSections = nextCollapsedSections;
    }
    const nextCollapsedProjects = collapsedRecordToArray(serverLayout.collapsedProjects);
    if (!sameStringList(preferences.threadListCollapsedProjectFolders, nextCollapsedProjects)) {
      patch.threadListCollapsedProjectFolders = nextCollapsedProjects;
    }
  }
  if (Object.keys(patch).length > 0) {
    void runAtomCommand(appAtomRegistry, saveMobilePreferences, patch as Partial<Preferences>);
  }
}

function reconcileMobileSidebarLayout(): void {
  const {
    anchor,
    layout: serverLayout,
    preferencesResult,
    sessionReady,
    snapshotReady,
    generation,
  } = appAtomRegistry.get(mobileSidebarSyncTriggerAtom);
  if (anchor.environmentId === null || !anchor.supportsSidebarLayoutSync) return;
  layoutOverlay.onServerUpdate(serverLayout);
  if (!AsyncResult.isSuccess(preferencesResult)) return;

  if (serverLayout.initialized) {
    mirrorServerLayoutToMobilePreferences(serverLayout, preferencesResult.value);
    return;
  }

  if (!anchor.writable || !sessionReady || !snapshotReady || generation === null) return;
  if (attemptedMigrationGenerations.get(anchor.environmentId) === generation) return;

  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const migrationPatch = buildSidebarLayoutMigrationPatch({
    serverLayout,
    anchorSupportsSync: true,
    local: localSnapshotFromPreferences(preferencesResult.value),
    defaults: {
      boringSidebarEnabled: DEFAULT_MOBILE_BORING_SIDEBAR_ENABLED,
      projectGroupingMode: "repository",
      projectSortOrder: "updated_at",
    },
    projects,
    updatedAt: new Date().toISOString(),
  });
  attemptedMigrationGenerations.set(anchor.environmentId, generation);
  if (migrationPatch === null) return;

  void runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    {
      environmentId: anchor.environmentId,
      input: { patch: { migrateSidebarLayout: migrationPatch } },
    },
    { reportFailure: false },
  );
}

export function flushMobileSidebarCollapseSync(): void {
  debouncedCollapseSync.flush();
}

/**
 * Installs cross-device sidebar sync on apps/mobile: one-time local migration and live
 * server->SQLite offline cache mirror. Background collapse flush is triggered from App.tsx.
 */
export function installMobileSidebarLayoutSync(): () => void {
  const unsubscribeAtom = appAtomRegistry.subscribe(
    mobileSidebarSyncTriggerAtom,
    reconcileMobileSidebarLayout,
    { immediate: true },
  );
  return () => {
    unsubscribeAtom();
  };
}
