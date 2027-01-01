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

import { onAppStateChange } from "../platform/deviceSignals.ts";
import { environmentCatalog, environmentSnapshotAtom } from "./environments.ts";
import type { Preferences } from "./preferences.logic.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "./server.ts";
import { environmentProjects } from "./threads.ts";

const DEFAULT_NITRO_BORING_SIDEBAR_ENABLED = false;

const layoutOverlay = createSidebarLayoutOptimisticOverlay();
const layoutOverlayRevisionAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:sidebar-layout-overlay-revision"),
);
layoutOverlay.subscribe(() => {
  appAtomRegistry.set(
    layoutOverlayRevisionAtom,
    appAtomRegistry.get(layoutOverlayRevisionAtom) + 1,
  );
});

export const nitroSidebarSyncAnchorAtom = Atom.make((get): SidebarSyncAnchorSelection => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const preferredAnchor = get(preferencesAtom).sidebarSyncAnchorEnvironmentId;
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
}).pipe(Atom.withLabel("nitro:sidebar-sync-anchor"), Atom.withEquality(sameSidebarSyncAnchor));

export const nitroSidebarSyncAnchorSectionsAtom = Atom.make((get): SidebarProjectSectionsConfig => {
  const anchor = get(nitroSidebarSyncAnchorAtom);
  if (anchor.environmentId === null) return DEFAULT_SIDEBAR_PROJECT_SECTIONS;
  return (
    get(serverEnvironment.settingsValueAtom(anchor.environmentId))?.sidebarProjectSections ??
    DEFAULT_SIDEBAR_PROJECT_SECTIONS
  );
}).pipe(
  Atom.withLabel("nitro:sidebar-sync-anchor-sections"),
  Atom.withEquality(sameSidebarProjectSectionsConfig),
);

export const nitroSidebarSyncAnchorLayoutAtom = Atom.make((get): SidebarLayoutSettings => {
  const anchor = get(nitroSidebarSyncAnchorAtom);
  if (anchor.environmentId === null) return DEFAULT_SIDEBAR_LAYOUT_SETTINGS;
  return (
    get(serverEnvironment.settingsValueAtom(anchor.environmentId))?.sidebarLayout ??
    DEFAULT_SIDEBAR_LAYOUT_SETTINGS
  );
}).pipe(
  Atom.withLabel("nitro:sidebar-sync-anchor-layout"),
  Atom.withEquality(sameSidebarLayoutSettings),
);

const pendingSectionsAtom = Atom.make<SidebarProjectSectionsConfig | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:sidebar-sections-pending"),
);

const sectionsOptimisticController = createSidebarSectionsOptimisticController({
  readServerConfig: () => appAtomRegistry.get(nitroSidebarSyncAnchorSectionsAtom),
  subscribeServerConfig: (listener) => {
    let initial = true;
    return appAtomRegistry.subscribe(
      nitroSidebarSyncAnchorSectionsAtom,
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

sectionsOptimisticController.subscribe(() => {
  appAtomRegistry.set(
    pendingSectionsAtom,
    sectionsOptimisticController.getSnapshot().pendingConfig,
  );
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
  const anchor = appAtomRegistry.get(nitroSidebarSyncAnchorAtom);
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
      layoutOverlay.settle(overlayId, appAtomRegistry.get(nitroSidebarSyncAnchorLayoutAtom));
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
    boringSidebarEnabled: preferences.boringSidebarEnabled,
    explicitBoringSidebarEnabled:
      preferences.boringSidebarEnabled !== DEFAULT_NITRO_BORING_SIDEBAR_ENABLED,
    projectGroupingMode: preferences.projectGroupingMode,
    projectGroupingOverrides: preferences.projectGroupingOverrides,
    projectSortOrder: preferences.projectSortOrder,
    projectOrder: preferences.projectOrder,
    collapsedSections: collapsedArrayToRecord(preferences.threadListCollapsedSections),
    collapsedProjects: collapsedArrayToRecord(preferences.threadListCollapsedProjectFolders),
  };
}

export interface NitroSidebarLayoutState extends ResolvedSidebarLayout {
  readonly loaded: boolean;
  readonly anchor: SidebarSyncAnchorSelection;
  readonly preferredAnchorEnvironmentId: EnvironmentId | null;
  readonly syncCollapseState: boolean;
  readonly canEditSections: boolean;
  readonly sectionsConfig: SidebarProjectSectionsConfig;
  readonly collapsedSectionIdSet: ReadonlySet<string>;
  readonly collapsedProjectKeySet: ReadonlySet<string>;
}

export const nitroSidebarLayoutAtom = Atom.make((get): NitroSidebarLayoutState => {
  const loaded = get(preferencesLoadedAtom);
  const preferences = get(preferencesAtom);
  const anchor = get(nitroSidebarSyncAnchorAtom);
  const rawServerLayout = get(nitroSidebarSyncAnchorLayoutAtom);
  const rawServerSections = get(nitroSidebarSyncAnchorSectionsAtom);
  // Subscribe to optimistic overlay revisions.
  void get(layoutOverlayRevisionAtom);
  const pendingSections = get(pendingSectionsAtom);
  const syncCollapseState = preferences.sidebarSyncCollapseState;
  const effectiveServerLayout = layoutOverlay.apply(rawServerLayout);
  const resolved = resolveEffectiveSidebarLayout({
    serverLayout: effectiveServerLayout,
    anchorSupportsSync: anchor.supportsSidebarLayoutSync,
    syncCollapseState,
    local: localSnapshotFromPreferences(preferences),
    defaultBoringSidebarEnabled: DEFAULT_NITRO_BORING_SIDEBAR_ENABLED,
  });
  const sectionsConfig = pendingSections ?? normalizeSidebarProjectSections(rawServerSections);
  return {
    ...resolved,
    loaded,
    anchor,
    preferredAnchorEnvironmentId: preferences.sidebarSyncAnchorEnvironmentId,
    syncCollapseState,
    canEditSections: anchor.environmentId !== null && anchor.writable,
    sectionsConfig,
    collapsedSectionIdSet: new Set(collapsedRecordToArray(resolved.collapsedSections)),
    collapsedProjectKeySet: new Set(collapsedRecordToArray(resolved.collapsedProjects)),
  };
}).pipe(Atom.withLabel("nitro:sidebar-layout"));

export function readNitroSidebarLayout(): NitroSidebarLayoutState {
  return appAtomRegistry.get(nitroSidebarLayoutAtom);
}

export function setNitroSyncedBoringSidebarEnabled(enabled: boolean): void {
  void savePreferences({ boringSidebarEnabled: enabled });
  sendLayoutPatchToAnchor({ boringSidebarEnabled: enabled });
}

export function setNitroSyncedProjectGroupingMode(mode: SidebarProjectGroupingMode): void {
  void savePreferences({ projectGroupingMode: mode });
  sendLayoutPatchToAnchor({ projectGroupingMode: mode });
}

export function setNitroSyncedProjectSortOrder(sortOrder: SidebarProjectSortOrder): void {
  void savePreferences({ projectSortOrder: sortOrder });
  sendLayoutPatchToAnchor({ projectSortOrder: sortOrder });
}

export function reorderNitroSyncedProjects(
  scopes: ReadonlyArray<HomeProjectScope>,
  fromIndex: number,
  toIndex: number,
): void {
  if (fromIndex === toIndex || !scopes[fromIndex] || !scopes[toIndex]) return;
  const current = readNitroSidebarLayout();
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
  void savePreferences({ projectOrder: nextOrder });
  sendLayoutPatchToAnchor({ projectOrder: nextOrder });
}

export function toggleNitroSyncedSection(sectionId: string): void {
  const current = readNitroSidebarLayout();
  const nextCollapsed = !current.collapsedSectionIdSet.has(sectionId);
  const next = new Set(readPreferences().threadListCollapsedSections);
  if (nextCollapsed) next.add(sectionId);
  else next.delete(sectionId);
  void savePreferences({ threadListCollapsedSections: [...next] });
  if (!current.syncCollapseState || !canWriteAnchorLayout(current.anchor)) return;
  const delta = { [sectionId]: nextCollapsed ? true : null };
  pendingCollapseOverlayIds.push(layoutOverlay.begin({ collapsedSections: delta }));
  debouncedCollapseSync.enqueue({ collapsedSections: delta });
}

export function toggleNitroSyncedProjectFolder(
  scope: HomeProjectScope,
  otherStorageKeys?: ReadonlySet<string>,
): void {
  const current = readNitroSidebarLayout();
  const storageKey = homeProjectScopeStorageKey(scope);
  const lookupKeys = homeProjectScopeLookupKeys(scope, otherStorageKeys);
  const currentlyCollapsed = resolveProjectCollapsed(current.collapsedProjects, lookupKeys);
  const nextCollapsed = !currentlyCollapsed;
  const next = new Set(readPreferences().threadListCollapsedProjectFolders);
  if (nextCollapsed) {
    next.add(storageKey);
  } else {
    for (const key of lookupKeys) {
      if (!otherStorageKeys?.has(key) || key === storageKey) next.delete(key);
    }
  }
  void savePreferences({ threadListCollapsedProjectFolders: [...next] });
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

export function saveNitroSidebarProjectSections(next: SidebarProjectSectionsConfig): void {
  const anchor = appAtomRegistry.get(nitroSidebarSyncAnchorAtom);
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

export function setNitroSidebarSyncCollapseState(enabled: boolean): void {
  void savePreferences({ sidebarSyncCollapseState: enabled });
}

export function setNitroSidebarSyncAnchor(environmentId: EnvironmentId | null): void {
  void savePreferences({ sidebarSyncAnchorEnvironmentId: environmentId });
}

const attemptedMigrationGenerations = new Map<EnvironmentId, number>();

const nitroSidebarSyncTriggerAtom = Atom.make((get) => {
  const anchor = get(nitroSidebarSyncAnchorAtom);
  const layout = get(nitroSidebarSyncAnchorLayoutAtom);
  const loaded = get(preferencesLoadedAtom);
  const preferences = get(preferencesAtom);
  if (anchor.environmentId === null) {
    return {
      anchor,
      layout,
      loaded,
      preferences,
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
    loaded,
    preferences,
    sessionReady: sessionHasScope(sessionState, AuthSettingsWriteScope),
    snapshotReady: snapshot !== null,
    generation,
  };
}).pipe(Atom.withLabel("nitro:sidebar-sync-trigger"));

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function mirrorServerLayoutToNitroPreferences(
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
  if (
    serverLayout.projectGroupingMode !== null &&
    serverLayout.projectGroupingMode !== preferences.projectGroupingMode
  ) {
    patch.projectGroupingMode = serverLayout.projectGroupingMode;
  }
  const overridesChanged =
    Object.keys(serverLayout.projectGroupingOverrides).length !==
      Object.keys(preferences.projectGroupingOverrides).length ||
    Object.entries(serverLayout.projectGroupingOverrides).some(
      ([key, value]) => preferences.projectGroupingOverrides[key] !== value,
    );
  if (overridesChanged) {
    patch.projectGroupingOverrides = { ...serverLayout.projectGroupingOverrides };
  }
  if (
    serverLayout.projectSortOrder !== null &&
    serverLayout.projectSortOrder !== preferences.projectSortOrder
  ) {
    patch.projectSortOrder = serverLayout.projectSortOrder;
  }
  if (!sameStringList(preferences.projectOrder, serverLayout.projectOrder)) {
    patch.projectOrder = [...serverLayout.projectOrder];
  }
  if (preferences.sidebarSyncCollapseState) {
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
    void savePreferences(patch as Partial<Preferences>);
  }
}

function reconcileNitroSidebarLayout(): void {
  const {
    anchor,
    layout: serverLayout,
    loaded,
    preferences,
    sessionReady,
    snapshotReady,
    generation,
  } = appAtomRegistry.get(nitroSidebarSyncTriggerAtom);
  if (anchor.environmentId === null || !anchor.supportsSidebarLayoutSync) return;
  layoutOverlay.onServerUpdate(serverLayout);
  if (!loaded) return;

  if (serverLayout.initialized) {
    mirrorServerLayoutToNitroPreferences(serverLayout, preferences);
    return;
  }

  if (!anchor.writable || !sessionReady || !snapshotReady || generation === null) return;
  if (attemptedMigrationGenerations.get(anchor.environmentId) === generation) return;

  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const migrationPatch = buildSidebarLayoutMigrationPatch({
    serverLayout,
    anchorSupportsSync: true,
    local: localSnapshotFromPreferences(preferences),
    defaults: {
      boringSidebarEnabled: DEFAULT_NITRO_BORING_SIDEBAR_ENABLED,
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

/**
 * Installs cross-device sidebar sync on apps/mobile-nitro: one-time local migration, live
 * server->preferences.json offline cache mirror, and immediate collapse-sync flush on background.
 */
export function installNitroSidebarLayoutSync(): () => void {
  const unsubscribeAtom = appAtomRegistry.subscribe(
    nitroSidebarSyncTriggerAtom,
    reconcileNitroSidebarLayout,
    { immediate: true },
  );
  const stopAppState = onAppStateChange((state) => {
    if (state !== "active") {
      debouncedCollapseSync.flush();
    }
  });
  return () => {
    unsubscribeAtom();
    stopAppState();
  };
}
