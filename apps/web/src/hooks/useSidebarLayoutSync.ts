import { useAtomValue } from "@effect/atom-react";
import { presentConnectionState } from "@t3tools/client-runtime/connection";
import {
  buildProjectCollapsePatch,
  buildProjectGroupingOverridePatch,
  buildSidebarLayoutMigrationPatch,
  collapsedRecordToExpandedRecord,
  createDebouncedCollapseSync,
  createSidebarLayoutOptimisticOverlay,
  expandedRecordToCollapsedRecord,
  reorderProjectOrder,
  resolveEffectiveSidebarLayout,
  sameSidebarLayoutSettings,
  sameSidebarProjectSectionsConfig,
  sameSidebarSyncAnchor,
  selectSidebarSyncAnchor,
  sidebarProjectLookupKeys,
  sidebarProjectStorageKey,
  type ResolvedSidebarLayout,
  type SidebarProjectKeyMember,
  type SidebarSyncAnchorSelection,
  type SidebarSyncEnvironmentCandidate,
} from "@t3tools/client-runtime/state/sidebar-layout-sync";
import type { ProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
  DEFAULT_SIDEBAR_PROJECT_SECTIONS,
  type SidebarLayoutSettings,
  type SidebarLayoutSettingsPatch,
  type SidebarProjectGroupingMode,
  type SidebarProjectSectionsConfig,
  type SidebarProjectSortOrder,
} from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Option from "effect/Option";
import { useSyncExternalStore } from "react";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry, subscribeAtomChanges } from "../rpc/atomRegistry";
import { localEnvironmentIdAtom, primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentProjects } from "../state/projects";
import { environmentSnapshotAtom } from "../state/shell";
import { serverEnvironment } from "../state/server";
import { environmentSession, sessionHasScope } from "../state/session";
import { useUiStateStore } from "../uiStateStore";
import {
  getClientSettings,
  isClientSettingsHydrated,
  persistClientSettingsPatch,
  persistClientSettingsUpdate,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
  useClientSettings,
} from "./useSettings";

const LEGACY_PROJECT_EXPANSION_DEFAULT_KEY = "legacy-project-expansion-default";
const IGNORED_LEGACY_EXPANSION_KEYS = new Set([LEGACY_PROJECT_EXPANSION_DEFAULT_KEY]);

const preferredAnchorEnvironmentIdAtom = Atom.make<EnvironmentId | null>(
  getClientSettings().sidebarSyncAnchorEnvironmentId,
).pipe(Atom.keepAlive, Atom.withLabel("web-sidebar-sync-anchor-preference"));

const sidebarLayoutOverlay = createSidebarLayoutOptimisticOverlay();

export const sidebarSyncAnchorAtom = Atom.make((get): SidebarSyncAnchorSelection => {
  const catalog = get(environmentCatalog.catalogValueAtom);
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
    primaryEnvironmentId: get(primaryEnvironmentIdAtom),
    localEnvironmentId: get(localEnvironmentIdAtom),
    preferredAnchorEnvironmentId: get(preferredAnchorEnvironmentIdAtom),
  });
}).pipe(Atom.withLabel("web-sidebar-sync-anchor"), Atom.withEquality(sameSidebarSyncAnchor));

export const sidebarSyncAnchorSectionsAtom = Atom.make((get): SidebarProjectSectionsConfig => {
  const anchor = get(sidebarSyncAnchorAtom);
  if (anchor.environmentId === null) return DEFAULT_SIDEBAR_PROJECT_SECTIONS;
  return (
    get(serverEnvironment.settingsValueAtom(anchor.environmentId))?.sidebarProjectSections ??
    DEFAULT_SIDEBAR_PROJECT_SECTIONS
  );
}).pipe(
  Atom.withLabel("web-sidebar-sync-anchor-sections"),
  Atom.withEquality(sameSidebarProjectSectionsConfig),
);

const sidebarSyncAnchorLayoutAtom = Atom.make((get): SidebarLayoutSettings => {
  const anchor = get(sidebarSyncAnchorAtom);
  if (anchor.environmentId === null) return DEFAULT_SIDEBAR_LAYOUT_SETTINGS;
  return (
    get(serverEnvironment.settingsValueAtom(anchor.environmentId))?.sidebarLayout ??
    DEFAULT_SIDEBAR_LAYOUT_SETTINGS
  );
}).pipe(
  Atom.withLabel("web-sidebar-sync-anchor-layout"),
  Atom.withEquality(sameSidebarLayoutSettings),
);

function canSendSidebarLayoutWrite(
  anchor: SidebarSyncAnchorSelection,
): anchor is SidebarSyncAnchorSelection & {
  readonly environmentId: EnvironmentId;
} {
  if (anchor.environmentId === null || !anchor.supportsSidebarLayoutSync || !anchor.writable) {
    return false;
  }
  const sessionState = appAtomRegistry.get(
    environmentSession.sessionStateAtom(anchor.environmentId),
  );
  return sessionHasScope(sessionState, AuthSettingsWriteScope);
}

function sendSidebarLayoutPatchToAnchor(
  patch: SidebarLayoutSettingsPatch,
  options?: { readonly overlayId?: number | undefined },
): void {
  const anchor = appAtomRegistry.get(sidebarSyncAnchorAtom);
  if (!canSendSidebarLayoutWrite(anchor)) {
    if (options?.overlayId !== undefined) sidebarLayoutOverlay.fail(options.overlayId);
    return;
  }
  const overlayId = options?.overlayId ?? sidebarLayoutOverlay.begin(patch);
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
      sidebarLayoutOverlay.settle(overlayId, appAtomRegistry.get(sidebarSyncAnchorLayoutAtom));
    } else {
      sidebarLayoutOverlay.fail(overlayId);
    }
  });
}

// Coalesce rapid collapse clicks per key into one sparse server patch while keeping UI instant.
let pendingCollapseOverlayIds: number[] = [];
const debouncedCollapseSync = createDebouncedCollapseSync({
  onFlush: (delta) => {
    const patch: SidebarLayoutSettingsPatch = {
      ...(delta.collapsedSections ? { collapsedSections: delta.collapsedSections } : {}),
      ...(delta.collapsedProjects ? { collapsedProjects: delta.collapsedProjects } : {}),
    };
    const mergedOverlayId = sidebarLayoutOverlay.begin(patch);
    const oldOverlayIds = pendingCollapseOverlayIds;
    pendingCollapseOverlayIds = [];
    for (const id of oldOverlayIds) sidebarLayoutOverlay.fail(id);
    sendSidebarLayoutPatchToAnchor(patch, { overlayId: mergedOverlayId });
  },
});

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("beforeunload", () => {
    debouncedCollapseSync.flush();
  });
  window.addEventListener("pagehide", () => {
    debouncedCollapseSync.flush();
  });
}

export interface WebSidebarLayoutState extends ResolvedSidebarLayout {
  readonly anchor: SidebarSyncAnchorSelection;
  readonly syncCollapseState: boolean;
  readonly sectionExpandedById: Readonly<Record<string, boolean>>;
  readonly projectExpandedById: Readonly<Record<string, boolean>>;
}

function readLocalSidebarLayoutSnapshot() {
  const client = getClientSettings();
  const ui = useUiStateStore.getState();
  return {
    boringSidebarEnabled: client.boringSidebarEnabled,
    projectGroupingMode: client.sidebarProjectGroupingMode,
    projectGroupingOverrides: client.sidebarProjectGroupingOverrides,
    projectSortOrder: client.sidebarProjectSortOrder,
    projectOrder: ui.projectOrder,
    collapsedSections: expandedRecordToCollapsedRecord(ui.sidebarSectionExpandedById),
    collapsedProjects: expandedRecordToCollapsedRecord(
      ui.projectExpandedById,
      IGNORED_LEGACY_EXPANSION_KEYS,
    ),
  };
}

function readSidebarLayoutState(): WebSidebarLayoutState {
  const anchor = appAtomRegistry.get(sidebarSyncAnchorAtom);
  const rawServerLayout = appAtomRegistry.get(sidebarSyncAnchorLayoutAtom);
  const effectiveServerLayout = sidebarLayoutOverlay.apply(rawServerLayout);
  const client = getClientSettings();
  const ui = useUiStateStore.getState();
  const local = readLocalSidebarLayoutSnapshot();
  const resolved = resolveEffectiveSidebarLayout({
    serverLayout: effectiveServerLayout,
    anchorSupportsSync: anchor.supportsSidebarLayoutSync,
    syncCollapseState: client.sidebarSyncCollapseState,
    local,
    defaultBoringSidebarEnabled: DEFAULT_CLIENT_SETTINGS.boringSidebarEnabled,
  });
  const useSyncedCollapse = resolved.source === "server" && client.sidebarSyncCollapseState;
  return {
    ...resolved,
    anchor,
    syncCollapseState: client.sidebarSyncCollapseState,
    sectionExpandedById: useSyncedCollapse
      ? collapsedRecordToExpandedRecord(resolved.collapsedSections)
      : ui.sidebarSectionExpandedById,
    projectExpandedById: useSyncedCollapse
      ? collapsedRecordToExpandedRecord(resolved.collapsedProjects)
      : ui.projectExpandedById,
  };
}

export function useSidebarLayout(): WebSidebarLayoutState {
  const anchor = useAtomValue(sidebarSyncAnchorAtom);
  const rawServerLayout = useAtomValue(sidebarSyncAnchorLayoutAtom);
  // Subscribe to optimistic patch queue changes.
  useSyncExternalStore(
    sidebarLayoutOverlay.subscribe,
    sidebarLayoutOverlay.getEntries,
    sidebarLayoutOverlay.getEntries,
  );
  const boringSidebarEnabled = useClientSettings((settings) => settings.boringSidebarEnabled);
  const projectGroupingMode = useClientSettings((settings) => settings.sidebarProjectGroupingMode);
  const projectGroupingOverrides = useClientSettings(
    (settings) => settings.sidebarProjectGroupingOverrides,
  );
  const projectSortOrder = useClientSettings((settings) => settings.sidebarProjectSortOrder);
  const syncCollapseState = useClientSettings((settings) => settings.sidebarSyncCollapseState);
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const sidebarSectionExpandedById = useUiStateStore((store) => store.sidebarSectionExpandedById);
  const projectExpandedById = useUiStateStore((store) => store.projectExpandedById);

  const effectiveServerLayout = sidebarLayoutOverlay.apply(rawServerLayout);
  const resolved = resolveEffectiveSidebarLayout({
    serverLayout: effectiveServerLayout,
    anchorSupportsSync: anchor.supportsSidebarLayoutSync,
    syncCollapseState,
    local: {
      boringSidebarEnabled,
      projectGroupingMode,
      projectGroupingOverrides,
      projectSortOrder,
      projectOrder,
      collapsedSections: expandedRecordToCollapsedRecord(sidebarSectionExpandedById),
      collapsedProjects: expandedRecordToCollapsedRecord(
        projectExpandedById,
        IGNORED_LEGACY_EXPANSION_KEYS,
      ),
    },
    defaultBoringSidebarEnabled: DEFAULT_CLIENT_SETTINGS.boringSidebarEnabled,
  });
  const useSyncedCollapse = resolved.source === "server" && syncCollapseState;
  return {
    ...resolved,
    anchor,
    syncCollapseState,
    sectionExpandedById: useSyncedCollapse
      ? collapsedRecordToExpandedRecord(resolved.collapsedSections)
      : sidebarSectionExpandedById,
    projectExpandedById: useSyncedCollapse
      ? collapsedRecordToExpandedRecord(resolved.collapsedProjects)
      : projectExpandedById,
  };
}

let cachedGroupingSettings: ProjectGroupingSettings | null = null;

function stableProjectGroupingSettings(
  mode: SidebarProjectGroupingMode,
  overrides: Record<string, SidebarProjectGroupingMode>,
): ProjectGroupingSettings {
  if (
    cachedGroupingSettings !== null &&
    cachedGroupingSettings.sidebarProjectGroupingMode === mode &&
    Object.keys(cachedGroupingSettings.sidebarProjectGroupingOverrides).length ===
      Object.keys(overrides).length &&
    Object.entries(overrides).every(
      ([key, value]) => cachedGroupingSettings!.sidebarProjectGroupingOverrides[key] === value,
    )
  ) {
    return cachedGroupingSettings;
  }
  cachedGroupingSettings = {
    sidebarProjectGroupingMode: mode,
    sidebarProjectGroupingOverrides: overrides,
  };
  return cachedGroupingSettings;
}

export function useSidebarProjectGroupingSettings(): ProjectGroupingSettings {
  const layout = useSidebarLayout();
  return stableProjectGroupingSettings(layout.projectGroupingMode, layout.projectGroupingOverrides);
}

export function setSyncedBoringSidebarEnabled(enabled: boolean): void {
  void persistClientSettingsPatch({ boringSidebarEnabled: enabled });
  sendSidebarLayoutPatchToAnchor({ boringSidebarEnabled: enabled });
}

export function setSyncedProjectGroupingMode(mode: SidebarProjectGroupingMode): void {
  void persistClientSettingsPatch({ sidebarProjectGroupingMode: mode });
  sendSidebarLayoutPatchToAnchor({ projectGroupingMode: mode });
}

export function setSyncedProjectGroupingOverride(input: {
  readonly member: {
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
    readonly repositoryIdentity?: SidebarProjectKeyMember["repositoryIdentity"];
  };
  readonly selection: SidebarProjectGroupingMode | "inherit";
}): Promise<void> {
  const currentLayout = readSidebarLayoutState();
  const overridePatch = buildProjectGroupingOverridePatch({
    member: input.member,
    selection: input.selection,
    currentOverrides: currentLayout.projectGroupingOverrides,
  });
  sendSidebarLayoutPatchToAnchor({ projectGroupingOverrides: overridePatch });
  return persistClientSettingsUpdate((current) => {
    const nextOverrides = { ...current.sidebarProjectGroupingOverrides };
    for (const [key, value] of Object.entries(overridePatch)) {
      if (value === null) delete nextOverrides[key];
      else nextOverrides[key] = value;
    }
    return { ...current, sidebarProjectGroupingOverrides: nextOverrides };
  }).then(() => undefined);
}

export function setSyncedProjectSortOrder(sortOrder: SidebarProjectSortOrder): void {
  void persistClientSettingsPatch({ sidebarProjectSortOrder: sortOrder });
  sendSidebarLayoutPatchToAnchor({ projectSortOrder: sortOrder });
}

export function reorderSyncedProjects<
  TGroup extends {
    readonly projectKey: string;
    readonly isScratch?: boolean | undefined;
    readonly memberProjects: ReadonlyArray<SidebarProjectKeyMember>;
  },
>(groups: readonly TGroup[], fromIndex: number, toIndex: number): void {
  if (fromIndex === toIndex || !groups[fromIndex] || !groups[toIndex]) return;
  const currentLayout = readSidebarLayoutState();
  const allStorageKeys = new Set(
    groups.map((group) =>
      sidebarProjectStorageKey({ key: group.projectKey, isScratch: group.isScratch }),
    ),
  );
  const nextOrder = reorderProjectOrder({
    currentOrder: currentLayout.projectOrder,
    groups,
    fromIndex,
    toIndex,
    getStorageKey: (group) =>
      sidebarProjectStorageKey({ key: group.projectKey, isScratch: group.isScratch }),
    getLookupKeys: (group) => {
      const ownStorageKey = sidebarProjectStorageKey({
        key: group.projectKey,
        isScratch: group.isScratch,
      });
      const otherStorageKeys = new Set(allStorageKeys);
      otherStorageKeys.delete(ownStorageKey);
      return sidebarProjectLookupKeys({
        key: group.projectKey,
        isScratch: group.isScratch,
        members: group.memberProjects,
        otherStorageKeys,
      });
    },
  });
  useUiStateStore.setState({ projectOrder: nextOrder });
  sendSidebarLayoutPatchToAnchor({ projectOrder: nextOrder });
}

export function setSyncedSectionExpanded(sectionId: string, expanded: boolean): void {
  useUiStateStore.getState().setSidebarSectionExpanded(sectionId, expanded);
  const anchor = appAtomRegistry.get(sidebarSyncAnchorAtom);
  if (!getClientSettings().sidebarSyncCollapseState || !canSendSidebarLayoutWrite(anchor)) {
    return;
  }
  const delta = { [sectionId]: expanded ? null : true };
  pendingCollapseOverlayIds.push(sidebarLayoutOverlay.begin({ collapsedSections: delta }));
  debouncedCollapseSync.enqueue({ collapsedSections: delta });
}

export function setSyncedProjectExpanded(input: {
  readonly group: {
    readonly projectKey: string;
    readonly isScratch?: boolean | undefined;
    readonly memberProjects: ReadonlyArray<SidebarProjectKeyMember>;
  };
  readonly legacyKeys: readonly string[];
  readonly otherStorageKeys?: ReadonlySet<string> | undefined;
  readonly expanded: boolean;
}): void {
  useUiStateStore.getState().setProjectExpanded(input.legacyKeys, input.expanded);
  const anchor = appAtomRegistry.get(sidebarSyncAnchorAtom);
  if (!getClientSettings().sidebarSyncCollapseState || !canSendSidebarLayoutWrite(anchor)) {
    return;
  }
  const storageKey = sidebarProjectStorageKey({
    key: input.group.projectKey,
    isScratch: input.group.isScratch,
  });
  const lookupKeys = sidebarProjectLookupKeys({
    key: input.group.projectKey,
    isScratch: input.group.isScratch,
    members: input.group.memberProjects,
    otherStorageKeys: input.otherStorageKeys,
  });
  const currentLayout = readSidebarLayoutState();
  const delta = buildProjectCollapsePatch({
    storageKey,
    lookupKeys,
    otherStorageKeys: input.otherStorageKeys,
    collapsed: !input.expanded,
    currentCollapsedProjects: currentLayout.collapsedProjects,
  });
  pendingCollapseOverlayIds.push(sidebarLayoutOverlay.begin({ collapsedProjects: delta }));
  debouncedCollapseSync.enqueue({ collapsedProjects: delta });
}

export function setSidebarSyncAnchorPreference(environmentId: EnvironmentId | null): void {
  appAtomRegistry.set(preferredAnchorEnvironmentIdAtom, environmentId);
  void persistClientSettingsPatch({ sidebarSyncAnchorEnvironmentId: environmentId });
}

const attemptedMigrationGenerations = new Map<EnvironmentId, number>();

function mirrorServerLayoutToLocalCache(serverLayout: SidebarLayoutSettings): void {
  if (!serverLayout.initialized || !isClientSettingsHydrated()) return;
  const client = getClientSettings();
  const clientPatch: { -readonly [K in keyof typeof client]?: (typeof client)[K] } = {};
  if (
    serverLayout.boringSidebarEnabled !== null &&
    serverLayout.boringSidebarEnabled !== client.boringSidebarEnabled
  ) {
    clientPatch.boringSidebarEnabled = serverLayout.boringSidebarEnabled;
  }
  if (
    serverLayout.projectGroupingMode !== null &&
    serverLayout.projectGroupingMode !== client.sidebarProjectGroupingMode
  ) {
    clientPatch.sidebarProjectGroupingMode = serverLayout.projectGroupingMode;
  }
  if (
    serverLayout.projectSortOrder !== null &&
    serverLayout.projectSortOrder !== client.sidebarProjectSortOrder
  ) {
    clientPatch.sidebarProjectSortOrder = serverLayout.projectSortOrder;
  }
  const overridesChanged =
    Object.keys(serverLayout.projectGroupingOverrides).length !==
      Object.keys(client.sidebarProjectGroupingOverrides).length ||
    Object.entries(serverLayout.projectGroupingOverrides).some(
      ([key, value]) => client.sidebarProjectGroupingOverrides[key] !== value,
    );
  if (overridesChanged) {
    clientPatch.sidebarProjectGroupingOverrides = { ...serverLayout.projectGroupingOverrides };
  }
  if (Object.keys(clientPatch).length > 0) {
    void persistClientSettingsPatch(clientPatch);
  }

  const ui = useUiStateStore.getState();
  const uiPatch: Partial<typeof ui> = {};
  const orderChanged =
    serverLayout.projectOrder.length !== ui.projectOrder.length ||
    serverLayout.projectOrder.some((key, index) => ui.projectOrder[index] !== key);
  if (orderChanged) {
    uiPatch.projectOrder = [...serverLayout.projectOrder];
  }
  if (client.sidebarSyncCollapseState) {
    const nextSectionExpanded = collapsedRecordToExpandedRecord(serverLayout.collapsedSections);
    const sectionChanged =
      Object.keys(nextSectionExpanded).length !==
        Object.keys(ui.sidebarSectionExpandedById).length ||
      Object.entries(nextSectionExpanded).some(
        ([key, value]) => ui.sidebarSectionExpandedById[key] !== value,
      );
    if (sectionChanged) {
      uiPatch.sidebarSectionExpandedById = nextSectionExpanded;
    }
    const nextProjectExpanded = collapsedRecordToExpandedRecord(serverLayout.collapsedProjects);
    const projectChanged =
      Object.keys(nextProjectExpanded).length !== Object.keys(ui.projectExpandedById).length ||
      Object.entries(nextProjectExpanded).some(
        ([key, value]) => ui.projectExpandedById[key] !== value,
      );
    if (projectChanged) {
      uiPatch.projectExpandedById = nextProjectExpanded;
    }
  }
  if (Object.keys(uiPatch).length > 0) {
    useUiStateStore.setState(uiPatch);
  }
}

const sidebarSyncMigrationTriggerAtom = Atom.make((get) => {
  const anchor = get(sidebarSyncAnchorAtom);
  const layout = get(sidebarSyncAnchorLayoutAtom);
  if (anchor.environmentId === null) {
    return { anchor, layout, sessionReady: false, snapshotReady: false, generation: null };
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
    sessionReady: sessionHasScope(sessionState, AuthSettingsWriteScope),
    snapshotReady: snapshot !== null,
    generation,
  };
}).pipe(Atom.withLabel("web-sidebar-sync-migration-trigger"));

function reconcileSidebarLayoutWithAnchor(): void {
  const client = getClientSettings();
  if (
    appAtomRegistry.get(preferredAnchorEnvironmentIdAtom) !== client.sidebarSyncAnchorEnvironmentId
  ) {
    appAtomRegistry.set(preferredAnchorEnvironmentIdAtom, client.sidebarSyncAnchorEnvironmentId);
  }
  const {
    anchor,
    layout: serverLayout,
    sessionReady,
    snapshotReady,
    generation,
  } = appAtomRegistry.get(sidebarSyncMigrationTriggerAtom);
  if (anchor.environmentId === null || !anchor.supportsSidebarLayoutSync) return;
  sidebarLayoutOverlay.onServerUpdate(serverLayout);

  if (serverLayout.initialized) {
    mirrorServerLayoutToLocalCache(serverLayout);
    return;
  }

  if (!isClientSettingsHydrated() || !anchor.writable || !sessionReady || !snapshotReady) return;
  if (generation === null) return;
  if (attemptedMigrationGenerations.get(anchor.environmentId) === generation) return;

  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const migrationPatch = buildSidebarLayoutMigrationPatch({
    serverLayout,
    anchorSupportsSync: true,
    local: readLocalSidebarLayoutSnapshot(),
    defaults: {
      boringSidebarEnabled: DEFAULT_CLIENT_SETTINGS.boringSidebarEnabled,
      projectGroupingMode: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingMode,
      projectSortOrder: DEFAULT_CLIENT_SETTINGS.sidebarProjectSortOrder,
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
 * Starts cross-device sidebar layout synchronization: migrates existing local preferences
 * once when connecting to an uninitialized capable anchor, and mirrors live server updates
 * back into local storage as offline first-paint cache.
 */
export function startSidebarLayoutSync(): () => void {
  const unsubscribes = [
    subscribeAtomChanges(sidebarSyncMigrationTriggerAtom, reconcileSidebarLayoutWithAnchor),
    subscribeClientSettings(reconcileSidebarLayoutWithAnchor),
    subscribeClientSettingsHydration(reconcileSidebarLayoutWithAnchor),
  ];
  reconcileSidebarLayoutWithAnchor();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
