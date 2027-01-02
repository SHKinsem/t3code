import { useAtomValue } from "@effect/atom-react";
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
import { useSyncExternalStore } from "react";

import { environmentCatalog } from "../connection/catalog";
import { resolveBoringSidebarEnabled, type Preferences } from "../persistence/mobile-preferences";
import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { mobileProjectGroupingModePatch } from "./project-grouping.logic";
import { environmentProjects } from "./projects";
import { serverEnvironment } from "./server";
import { environmentSession, sessionHasScope } from "./session";
import { environmentShell, environmentSnapshotAtom } from "./shell";

const DEFAULT_MOBILE_BORING_SIDEBAR_ENABLED = true;
const MOBILE_SIDEBAR_LAYOUT_DEFAULTS = {
  boringSidebarEnabled: DEFAULT_MOBILE_BORING_SIDEBAR_ENABLED,
  projectGroupingMode: "repository" as const,
  projectSortOrder: "updated_at" as const,
} as const;

const layoutOverlay = createSidebarLayoutOptimisticOverlay();
const migrationCoordinator = createSidebarLayoutMigrationCoordinator();
const layoutOverlayRevisionAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-sidebar-layout-overlay-revision"),
);
layoutOverlay.subscribe(() => {
  appAtomRegistry.set(
    layoutOverlayRevisionAtom,
    appAtomRegistry.get(layoutOverlayRevisionAtom) + 1,
  );
});

const mobileSidebarSyncAnchorCandidatesAtom = Atom.make((get) => {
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
}).pipe(Atom.withLabel("mobile-sidebar-sync-anchor-candidates"));

export const mobileSidebarSyncAnchorAtom = Atom.make((get): SidebarSyncAnchorSelection => {
  const { candidates } = get(mobileSidebarSyncAnchorCandidatesAtom);
  const prefsResult = get(mobilePreferencesAtom);
  const preferredAnchor = AsyncResult.isSuccess(prefsResult)
    ? (prefsResult.value.sidebarSyncAnchorEnvironmentId ?? null)
    : null;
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

function readServerLayoutForEnvironment(environmentId: EnvironmentId): SidebarLayoutSettings {
  return (
    appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId))?.sidebarLayout ??
    DEFAULT_SIDEBAR_LAYOUT_SETTINGS
  );
}

function canWriteLayoutToEnvironment(environmentId: EnvironmentId): boolean {
  const { candidates } = appAtomRegistry.get(mobileSidebarSyncAnchorCandidatesAtom);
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
    const anchor = appAtomRegistry.get(mobileSidebarSyncAnchorAtom);
    if (!canWriteAnchorLayout(anchor)) return;
    targetEnvironmentId = anchor.environmentId;
  }

  const currentServer = readServerLayoutForEnvironment(targetEnvironmentId);
  const prefsResult = appAtomRegistry.get(mobilePreferencesAtom);
  const loaded = AsyncResult.isSuccess(prefsResult);
  const local = localSnapshotFromPreferences(loaded ? prefsResult.value : {});
  const prepared = prepareSidebarLayoutUpdatePatch({
    serverLayout: currentServer,
    patch,
    local,
    defaults: MOBILE_SIDEBAR_LAYOUT_DEFAULTS,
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
    boringSidebarEnabled: resolveBoringSidebarEnabled(preferences),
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
  const effectiveServerLayout = layoutOverlay.apply(
    input.rawServerLayout,
    input.anchor.environmentId,
  );
  const resolved = resolveEffectiveSidebarLayout({
    serverLayout: effectiveServerLayout,
    anchorSupportsSync: input.anchor.supportsSidebarLayoutSync,
    serverAuthoritative: input.anchor.live && input.anchor.writable,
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
  void get(layoutOverlayRevisionAtom);
  const preferences: Preferences = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value
    : {};
  const effectiveServerLayout = layoutOverlay.apply(rawServerLayout, anchor.environmentId);
  const resolved = resolveEffectiveSidebarLayout({
    serverLayout: effectiveServerLayout,
    anchorSupportsSync: anchor.supportsSidebarLayoutSync,
    serverAuthoritative: anchor.live && anchor.writable,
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

export function saveMobileSidebarProjectSections(next: SidebarProjectSectionsConfig): void {
  const anchor = appAtomRegistry.get(mobileSidebarSyncAnchorAtom);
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

export function setMobileSidebarSyncCollapseState(enabled: boolean): void {
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
    sidebarSyncCollapseState: enabled,
  });
}

export function setMobileSidebarSyncAnchor(environmentId: EnvironmentId | null): void {
  debouncedCollapseSync.syncAnchor(environmentId);
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
    sidebarSyncAnchorEnvironmentId: environmentId,
  });
}

const mobileSidebarSyncTriggerAtom = Atom.make((get) => {
  const { catalogReady, candidates } = get(mobileSidebarSyncAnchorCandidatesAtom);
  const anchor = get(mobileSidebarSyncAnchorAtom);
  const layout = get(mobileSidebarSyncAnchorLayoutAtom);
  const preferencesResult = get(mobilePreferencesAtom);
  void get(layoutOverlayRevisionAtom);
  if (anchor.environmentId === null) {
    return {
      catalogReady,
      candidates,
      anchor,
      layout,
      preferencesResult,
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
    preferencesResult,
    sessionReady: sessionHasScope(sessionState, AuthSettingsWriteScope),
    shellLive: shellStatus === "live" && snapshot !== null,
    generation,
  };
}).pipe(Atom.withLabel("mobile-sidebar-sync-trigger"));

function sameStringList(left: readonly string[] | undefined, right: readonly string[]): boolean {
  if (!left) return right.length === 0;
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

let lastMirroredAnchorId: EnvironmentId | null = null;
let lastMirroredLayout: SidebarLayoutSettings | null = null;
let lastMirroredSyncCollapseState: boolean | null = null;
let lastObservedAnchorId: EnvironmentId | null = null;

function mirrorServerLayoutToMobilePreferences(
  environmentId: EnvironmentId,
  serverLayout: SidebarLayoutSettings,
  preferences: Preferences,
): void {
  if (!serverLayout.initialized) return;
  const hasPendingOverlay = layoutOverlay
    .getEntries()
    .some((entry) => entry.environmentId === environmentId);
  if (hasPendingOverlay) return;

  const syncCollapseState = preferences.sidebarSyncCollapseState !== false;
  if (
    lastMirroredAnchorId === environmentId &&
    lastMirroredLayout !== null &&
    sameSidebarLayoutSettings(lastMirroredLayout, serverLayout) &&
    lastMirroredSyncCollapseState === syncCollapseState
  ) {
    return;
  }
  lastMirroredAnchorId = environmentId;
  lastMirroredLayout = serverLayout;
  lastMirroredSyncCollapseState = syncCollapseState;

  const patch: Record<string, unknown> = {};
  const effectiveBoring =
    serverLayout.boringSidebarEnabled ?? DEFAULT_MOBILE_BORING_SIDEBAR_ENABLED;
  if (
    serverLayout.boringSidebarEnabled !== null
      ? serverLayout.boringSidebarEnabled !== preferences.boringSidebarEnabled
      : resolveBoringSidebarEnabled(preferences) !== effectiveBoring
  ) {
    patch.boringSidebarEnabled = effectiveBoring;
  }
  const currentMode =
    preferences.projectGroupingMode ??
    (preferences.projectGroupingEnabled === false ? "separate" : "repository");
  const effectiveMode =
    serverLayout.projectGroupingMode ?? MOBILE_SIDEBAR_LAYOUT_DEFAULTS.projectGroupingMode;
  if (effectiveMode !== currentMode) {
    Object.assign(patch, mobileProjectGroupingModePatch(effectiveMode));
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
  const effectiveSort =
    serverLayout.projectSortOrder ?? MOBILE_SIDEBAR_LAYOUT_DEFAULTS.projectSortOrder;
  if (effectiveSort !== currentSort) {
    patch.projectSortOrder = effectiveSort;
  }
  if (!sameStringList(preferences.projectOrder, serverLayout.projectOrder)) {
    patch.projectOrder = [...serverLayout.projectOrder];
  }
  if (syncCollapseState) {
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
    catalogReady,
    candidates,
    anchor,
    layout: serverLayout,
    preferencesResult,
    sessionReady,
    shellLive,
    generation,
  } = appAtomRegistry.get(mobileSidebarSyncTriggerAtom);

  if (anchor.environmentId !== lastObservedAnchorId) {
    debouncedCollapseSync.syncAnchor(anchor.environmentId);
    lastObservedAnchorId = anchor.environmentId;
  }

  if (anchor.environmentId === null || !anchor.supportsSidebarLayoutSync || !anchor.live) return;
  layoutOverlay.onServerUpdate(serverLayout, anchor.environmentId);
  if (!AsyncResult.isSuccess(preferencesResult)) return;
  if (!anchor.writable || !sessionReady) return;

  if (serverLayout.initialized) {
    mirrorServerLayoutToMobilePreferences(
      anchor.environmentId,
      serverLayout,
      preferencesResult.value,
    );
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
    local: localSnapshotFromPreferences(preferencesResult.value),
    defaults: MOBILE_SIDEBAR_LAYOUT_DEFAULTS,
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
      migrationCoordinator.markFailed(
        targetEnvironmentId,
        generation,
        reconcileMobileSidebarLayout,
      );
    }
  });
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
    migrationCoordinator.dispose();
  };
}
