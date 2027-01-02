import { presentConnectionState } from "@t3tools/client-runtime/connection";
import {
  homeProjectScopeLookupKeys,
  homeProjectScopeStorageKey,
  type HomeProjectScope,
} from "@t3tools/client-runtime/state/home-project-scopes";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  buildProjectCollapsePatch,
  buildSidebarLayoutMigrationPatch,
  canAutoMigrateSidebarLayout,
  collapsedArrayToRecord,
  collapsedRecordToArray,
  createDebouncedCollapseSync,
  createSidebarLayoutMigrationCoordinator,
  createSidebarLayoutOptimisticOverlay,
  createSidebarSectionsOptimisticController,
  isEnvironmentCandidateSettling,
  nextSidebarLayoutTimestamp,
  prepareSidebarLayoutUpdatePatch,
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
import { environmentCatalog, environmentShell, environmentSnapshotAtom } from "./environments.ts";
import { DEFAULT_PREFERENCES, type Preferences } from "./preferences.logic.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "./server.ts";
import { environmentProjects } from "./threads.ts";

const NITRO_SIDEBAR_LAYOUT_DEFAULTS = {
  boringSidebarEnabled: DEFAULT_PREFERENCES.boringSidebarEnabled,
  projectGroupingMode: DEFAULT_PREFERENCES.projectGroupingMode,
  projectSortOrder: DEFAULT_PREFERENCES.projectSortOrder,
} as const;

const layoutOverlay = createSidebarLayoutOptimisticOverlay();
const migrationCoordinator = createSidebarLayoutMigrationCoordinator();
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

const nitroSidebarSyncAnchorCandidatesAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const candidates: SidebarSyncEnvironmentCandidate[] = [];
  for (const [environmentId, entry] of catalog.entries) {
    if (!entry.enabled || entry.unsupportedReason !== undefined) continue;
    const rawState = Option.getOrUndefined(
      AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))),
    );
    const connection =
      rawState !== undefined ? presentConnectionState(rawState) : { phase: "idle" as const };
    const configProjection = AsyncResult.getOrElse(
      get(serverEnvironment.configProjection({ environmentId, input: {} })),
      () => null,
    );
    const config = get(serverEnvironment.configValueAtom(environmentId));
    const hasLiveConfig = configProjection?.source === "live";
    const sessionState = get(environmentSession.sessionStateAtom(environmentId));
    candidates.push({
      environmentId,
      connected: connection.phase === "connected",
      hasConfig: config !== null,
      hasLiveConfig,
      settling: isEnvironmentCandidateSettling({
        unsupported: false,
        rawPhase: rawState?.phase,
        desired: rawState?.desired,
        attempt: rawState?.attempt,
        hasLiveConfig,
      }),
      supportsSidebarLayoutSync: config?.environment.capabilities.sidebarLayoutSync === true,
      canWriteSettings: sessionHasScope(sessionState, AuthSettingsWriteScope),
      alwaysOn: config?.environment.alwaysOn,
      settings: config?.settings ?? null,
    });
  }
  return { catalogReady: catalog.isReady, candidates };
}).pipe(Atom.withLabel("nitro:sidebar-sync-anchor-candidates"));

export const nitroSidebarSyncAnchorAtom = Atom.make((get): SidebarSyncAnchorSelection => {
  const { candidates } = get(nitroSidebarSyncAnchorCandidatesAtom);
  const preferredAnchor = get(preferencesAtom).sidebarSyncAnchorEnvironmentId;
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

function readServerLayoutForEnvironment(environmentId: EnvironmentId): SidebarLayoutSettings {
  return (
    appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId))?.sidebarLayout ??
    DEFAULT_SIDEBAR_LAYOUT_SETTINGS
  );
}

function canWriteLayoutToEnvironment(environmentId: EnvironmentId): boolean {
  const { candidates } = appAtomRegistry.get(nitroSidebarSyncAnchorCandidatesAtom);
  const candidate = candidates.find((entry) => entry.environmentId === environmentId);
  return (
    candidate !== undefined &&
    candidate.connected &&
    candidate.hasLiveConfig === true &&
    candidate.supportsSidebarLayoutSync &&
    candidate.canWriteSettings === true
  );
}

function canWriteAnchorLayout(
  anchor: SidebarSyncAnchorSelection,
): anchor is SidebarSyncAnchorSelection & { readonly environmentId: EnvironmentId } {
  if (
    anchor.environmentId === null ||
    !anchor.supportsSidebarLayoutSync ||
    !anchor.live ||
    !anchor.writable
  ) {
    return false;
  }
  const sessionState = appAtomRegistry.get(
    environmentSession.sessionStateAtom(anchor.environmentId),
  );
  return sessionHasScope(sessionState, AuthSettingsWriteScope);
}

function sendLayoutPatchToAnchor(
  patch: SidebarLayoutSettingsPatch,
  options?: { readonly targetEnvironmentId?: EnvironmentId | undefined },
): void {
  let targetEnvironmentId: EnvironmentId;
  if (options?.targetEnvironmentId !== undefined) {
    if (!canWriteLayoutToEnvironment(options.targetEnvironmentId)) return;
    targetEnvironmentId = options.targetEnvironmentId;
  } else {
    const anchor = appAtomRegistry.get(nitroSidebarSyncAnchorAtom);
    if (!canWriteAnchorLayout(anchor)) return;
    targetEnvironmentId = anchor.environmentId;
  }

  const currentServer = readServerLayoutForEnvironment(targetEnvironmentId);
  const loaded = appAtomRegistry.get(preferencesLoadedAtom);
  const prepared = prepareSidebarLayoutUpdatePatch({
    serverLayout: currentServer,
    patch,
    local: localSnapshotFromPreferences(readPreferences()),
    defaults: NITRO_SIDEBAR_LAYOUT_DEFAULTS,
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    localHydrated: loaded,
  });
  const overlayId = layoutOverlay.begin(prepared.overlayPatch, {
    environmentId: targetEnvironmentId,
    baseServer: currentServer,
  });
  void runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    {
      environmentId: targetEnvironmentId,
      input: { patch: prepared.serverSettingsPatch },
    },
    { reportFailure: false },
  ).then((result) => {
    if (AsyncResult.isSuccess(result)) {
      layoutOverlay.settle(overlayId, readServerLayoutForEnvironment(targetEnvironmentId));
    } else {
      layoutOverlay.fail(overlayId);
    }
  });
}

const pendingCollapseOverlayIdsByEnv = new Map<EnvironmentId, number[]>();

function takePendingCollapseOverlayIds(environmentId: EnvironmentId): number[] {
  const ids = pendingCollapseOverlayIdsByEnv.get(environmentId) ?? [];
  pendingCollapseOverlayIdsByEnv.delete(environmentId);
  return ids;
}

const debouncedCollapseSync = createDebouncedCollapseSync({
  onFlush: (targetEnvironmentId, delta) => {
    const oldIds = takePendingCollapseOverlayIds(targetEnvironmentId);
    const patch: SidebarLayoutSettingsPatch = {
      ...(delta.collapsedSections ? { collapsedSections: delta.collapsedSections } : {}),
      ...(delta.collapsedProjects ? { collapsedProjects: delta.collapsedProjects } : {}),
    };
    if (canWriteLayoutToEnvironment(targetEnvironmentId)) {
      sendLayoutPatchToAnchor(patch, { targetEnvironmentId });
    }
    for (const id of oldIds) layoutOverlay.fail(id);
  },
});

function localSnapshotFromPreferences(preferences: Preferences) {
  return {
    boringSidebarEnabled: preferences.boringSidebarEnabled,
    explicitBoringSidebarEnabled:
      preferences.boringSidebarEnabled !== DEFAULT_PREFERENCES.boringSidebarEnabled,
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
  const effectiveServerLayout = layoutOverlay.apply(rawServerLayout, anchor.environmentId);
  const resolved = resolveEffectiveSidebarLayout({
    serverLayout: effectiveServerLayout,
    anchorSupportsSync: anchor.supportsSidebarLayoutSync,
    serverAuthoritative: anchor.live && anchor.writable,
    syncCollapseState,
    local: localSnapshotFromPreferences(preferences),
    defaultBoringSidebarEnabled: DEFAULT_PREFERENCES.boringSidebarEnabled,
  });
  const sectionsConfig = pendingSections ?? normalizeSidebarProjectSections(rawServerSections);
  return {
    ...resolved,
    loaded,
    anchor,
    preferredAnchorEnvironmentId: preferences.sidebarSyncAnchorEnvironmentId,
    syncCollapseState,
    canEditSections: anchor.environmentId !== null && anchor.live && anchor.writable,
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
  const anchorEnvId = current.anchor.environmentId;
  debouncedCollapseSync.syncAnchor(anchorEnvId);
  const delta = { [sectionId]: nextCollapsed ? true : null };
  const overlayId = layoutOverlay.begin(
    { collapsedSections: delta },
    { environmentId: anchorEnvId, baseServer: readServerLayoutForEnvironment(anchorEnvId) },
  );
  const ids = pendingCollapseOverlayIdsByEnv.get(anchorEnvId) ?? [];
  ids.push(overlayId);
  pendingCollapseOverlayIdsByEnv.set(anchorEnvId, ids);
  debouncedCollapseSync.enqueue(anchorEnvId, { collapsedSections: delta });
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
  const anchorEnvId = current.anchor.environmentId;
  debouncedCollapseSync.syncAnchor(anchorEnvId);
  const delta = buildProjectCollapsePatch({
    storageKey,
    lookupKeys,
    otherStorageKeys,
    collapsed: nextCollapsed,
    currentCollapsedProjects: current.collapsedProjects,
  });
  const overlayId = layoutOverlay.begin(
    { collapsedProjects: delta },
    { environmentId: anchorEnvId, baseServer: readServerLayoutForEnvironment(anchorEnvId) },
  );
  const ids = pendingCollapseOverlayIdsByEnv.get(anchorEnvId) ?? [];
  ids.push(overlayId);
  pendingCollapseOverlayIdsByEnv.set(anchorEnvId, ids);
  debouncedCollapseSync.enqueue(anchorEnvId, { collapsedProjects: delta });
}

export function saveNitroSidebarProjectSections(next: SidebarProjectSectionsConfig): void {
  const anchor = appAtomRegistry.get(nitroSidebarSyncAnchorAtom);
  if (anchor.environmentId === null || !anchor.live || !anchor.writable) return;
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
  debouncedCollapseSync.syncAnchor(environmentId);
  void savePreferences({ sidebarSyncAnchorEnvironmentId: environmentId });
}

const nitroSidebarSyncTriggerAtom = Atom.make((get) => {
  const { catalogReady, candidates } = get(nitroSidebarSyncAnchorCandidatesAtom);
  const anchor = get(nitroSidebarSyncAnchorAtom);
  const layout = get(nitroSidebarSyncAnchorLayoutAtom);
  const loaded = get(preferencesLoadedAtom);
  const preferences = get(preferencesAtom);
  void get(layoutOverlayRevisionAtom);
  if (anchor.environmentId === null) {
    return {
      catalogReady,
      candidates,
      anchor,
      layout,
      loaded,
      preferences,
      sessionReady: false,
      shellLive: false,
      generation: null,
    };
  }
  const sessionState = get(environmentSession.sessionStateAtom(anchor.environmentId));
  const shellStatus = get(environmentShell.statusAtom(anchor.environmentId));
  const snapshot = get(environmentSnapshotAtom(anchor.environmentId));
  const generation = Option.match(
    AsyncResult.value(get(environmentCatalog.stateAtom(anchor.environmentId))),
    {
      onNone: () => null,
      onSome: (connection) => (connection.phase === "connected" ? connection.generation : null),
    },
  );
  return {
    catalogReady,
    candidates,
    anchor,
    layout,
    loaded,
    preferences,
    sessionReady: sessionHasScope(sessionState, AuthSettingsWriteScope),
    shellLive: shellStatus === "live" && snapshot !== null,
    generation,
  };
}).pipe(Atom.withLabel("nitro:sidebar-sync-trigger"));

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

let lastMirroredAnchorId: EnvironmentId | null = null;
let lastMirroredLayout: SidebarLayoutSettings | null = null;
let lastMirroredSyncCollapseState: boolean | null = null;
let lastObservedAnchorId: EnvironmentId | null = null;

function mirrorServerLayoutToNitroPreferences(
  environmentId: EnvironmentId,
  serverLayout: SidebarLayoutSettings,
  preferences: Preferences,
): void {
  if (!serverLayout.initialized) return;
  const hasPendingOverlay = layoutOverlay
    .getEntries()
    .some((entry) => entry.environmentId === environmentId);
  if (hasPendingOverlay) return;

  if (
    lastMirroredAnchorId === environmentId &&
    lastMirroredLayout !== null &&
    sameSidebarLayoutSettings(lastMirroredLayout, serverLayout) &&
    lastMirroredSyncCollapseState === preferences.sidebarSyncCollapseState
  ) {
    return;
  }
  lastMirroredAnchorId = environmentId;
  lastMirroredLayout = serverLayout;
  lastMirroredSyncCollapseState = preferences.sidebarSyncCollapseState;

  const patch: Record<string, unknown> = {};
  const effectiveBoring =
    serverLayout.boringSidebarEnabled ?? DEFAULT_PREFERENCES.boringSidebarEnabled;
  if (effectiveBoring !== preferences.boringSidebarEnabled) {
    patch.boringSidebarEnabled = effectiveBoring;
  }
  const effectiveGroupingMode =
    serverLayout.projectGroupingMode ?? DEFAULT_PREFERENCES.projectGroupingMode;
  if (effectiveGroupingMode !== preferences.projectGroupingMode) {
    patch.projectGroupingMode = effectiveGroupingMode;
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
  const effectiveSortOrder = serverLayout.projectSortOrder ?? DEFAULT_PREFERENCES.projectSortOrder;
  if (effectiveSortOrder !== preferences.projectSortOrder) {
    patch.projectSortOrder = effectiveSortOrder;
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
    catalogReady,
    candidates,
    anchor,
    layout: serverLayout,
    loaded,
    preferences,
    sessionReady,
    shellLive,
    generation,
  } = appAtomRegistry.get(nitroSidebarSyncTriggerAtom);

  if (anchor.environmentId !== lastObservedAnchorId) {
    debouncedCollapseSync.syncAnchor(anchor.environmentId);
    lastObservedAnchorId = anchor.environmentId;
  }

  if (anchor.environmentId === null || !anchor.supportsSidebarLayoutSync || !anchor.live) return;
  layoutOverlay.onServerUpdate(serverLayout, anchor.environmentId);
  if (!loaded) return;
  if (!anchor.writable || !sessionReady) return;

  if (serverLayout.initialized) {
    mirrorServerLayoutToNitroPreferences(anchor.environmentId, serverLayout, preferences);
    return;
  }

  if (!shellLive || generation === null) return;
  if (!canAutoMigrateSidebarLayout({ anchor, candidates, catalogReady })) return;
  if (!migrationCoordinator.shouldAttempt(anchor.environmentId, generation)) return;

  const targetEnvironmentId = anchor.environmentId;
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const migrationPatch = buildSidebarLayoutMigrationPatch({
    serverLayout,
    anchorSupportsSync: true,
    local: localSnapshotFromPreferences(preferences),
    defaults: NITRO_SIDEBAR_LAYOUT_DEFAULTS,
    projects,
    updatedAt: nextSidebarLayoutTimestamp(serverLayout.updatedAt),
  });
  if (migrationPatch === null) {
    migrationCoordinator.markNoOp(targetEnvironmentId, generation);
    return;
  }

  migrationCoordinator.begin(targetEnvironmentId, generation);
  void runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    {
      environmentId: targetEnvironmentId,
      input: { patch: { migrateSidebarLayout: migrationPatch } },
    },
    { reportFailure: false },
  ).then((result) => {
    if (AsyncResult.isSuccess(result)) {
      migrationCoordinator.markSucceeded(targetEnvironmentId, generation);
    } else {
      migrationCoordinator.markFailed(targetEnvironmentId, generation, reconcileNitroSidebarLayout);
    }
  });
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
    migrationCoordinator.dispose();
  };
}
