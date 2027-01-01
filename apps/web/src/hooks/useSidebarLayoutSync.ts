import { useAtomValue } from "@effect/atom-react";
import { presentConnectionState } from "@t3tools/client-runtime/connection";
import {
  buildProjectCollapsePatch,
  buildProjectGroupingOverridePatch,
  buildSidebarLayoutMigrationPatch,
  canAutoMigrateSidebarLayout,
  collapsedRecordToExpandedRecord,
  createDebouncedCollapseSync,
  createSidebarLayoutMigrationCoordinator,
  createSidebarLayoutOptimisticOverlay,
  expandedRecordToCollapsedRecord,
  isEnvironmentCandidateSettling,
  nextSidebarLayoutTimestamp,
  prepareSidebarLayoutUpdatePatch,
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
import { environmentShell, environmentSnapshotAtom } from "../state/shell";
import { serverEnvironment } from "../state/server";
import { environmentSession, sessionHasScope } from "../state/session";
import { useUiStateStore } from "../uiStateStore";
import {
  ensureClientSettingsHydrated,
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

const WEB_SIDEBAR_LAYOUT_DEFAULTS = {
  boringSidebarEnabled: DEFAULT_CLIENT_SETTINGS.boringSidebarEnabled,
  projectGroupingMode: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingMode,
  projectSortOrder: DEFAULT_CLIENT_SETTINGS.sidebarProjectSortOrder,
} as const;

const preferredAnchorEnvironmentIdAtom = Atom.make<EnvironmentId | null>(
  getClientSettings().sidebarSyncAnchorEnvironmentId,
).pipe(Atom.keepAlive, Atom.withLabel("web-sidebar-sync-anchor-preference"));

const sidebarLayoutOverlay = createSidebarLayoutOptimisticOverlay();
const migrationCoordinator = createSidebarLayoutMigrationCoordinator();

const sidebarSyncAnchorCandidatesAtom = Atom.make((get) => {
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
}).pipe(Atom.withLabel("web-sidebar-sync-anchor-candidates"));

export const sidebarSyncAnchorAtom = Atom.make((get): SidebarSyncAnchorSelection => {
  const { candidates } = get(sidebarSyncAnchorCandidatesAtom);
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

function readServerLayoutForEnvironment(environmentId: EnvironmentId): SidebarLayoutSettings {
  return (
    appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId))?.sidebarLayout ??
    DEFAULT_SIDEBAR_LAYOUT_SETTINGS
  );
}

function canWriteSidebarLayoutToEnvironment(environmentId: EnvironmentId): boolean {
  const { candidates } = appAtomRegistry.get(sidebarSyncAnchorCandidatesAtom);
  const candidate = candidates.find((entry) => entry.environmentId === environmentId);
  return (
    candidate !== undefined &&
    candidate.connected &&
    candidate.hasLiveConfig === true &&
    candidate.supportsSidebarLayoutSync &&
    candidate.canWriteSettings === true
  );
}

function canSendSidebarLayoutWrite(
  anchor: SidebarSyncAnchorSelection,
): anchor is SidebarSyncAnchorSelection & {
  readonly environmentId: EnvironmentId;
} {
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

function dispatchSidebarLayoutPatch(
  environmentId: EnvironmentId,
  patch: SidebarLayoutSettingsPatch,
  existingOverlayId?: number,
): void {
  if (!canWriteSidebarLayoutToEnvironment(environmentId)) {
    if (existingOverlayId !== undefined) sidebarLayoutOverlay.fail(existingOverlayId);
    return;
  }
  const currentServer = readServerLayoutForEnvironment(environmentId);
  const prepared = prepareSidebarLayoutUpdatePatch({
    serverLayout: currentServer,
    patch,
    local: readLocalSidebarLayoutSnapshot(),
    defaults: WEB_SIDEBAR_LAYOUT_DEFAULTS,
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    localHydrated: isClientSettingsHydrated(),
  });
  const overlayId = sidebarLayoutOverlay.begin(prepared.overlayPatch, {
    environmentId,
    baseServer: currentServer,
  });
  if (existingOverlayId !== undefined) {
    sidebarLayoutOverlay.fail(existingOverlayId);
  }
  void runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    {
      environmentId,
      input: { patch: prepared.serverSettingsPatch },
    },
    { reportFailure: false },
  ).then((result) => {
    if (AsyncResult.isSuccess(result)) {
      sidebarLayoutOverlay.settle(overlayId, readServerLayoutForEnvironment(environmentId));
    } else {
      sidebarLayoutOverlay.fail(overlayId);
    }
  });
}

function sendSidebarLayoutPatchToAnchor(
  patch: SidebarLayoutSettingsPatch,
  options?: { readonly targetEnvironmentId?: EnvironmentId | undefined },
): void {
  let targetEnvironmentId: EnvironmentId;
  if (options?.targetEnvironmentId !== undefined) {
    if (!canWriteSidebarLayoutToEnvironment(options.targetEnvironmentId)) return;
    targetEnvironmentId = options.targetEnvironmentId;
  } else {
    const anchor = appAtomRegistry.get(sidebarSyncAnchorAtom);
    if (!canSendSidebarLayoutWrite(anchor)) return;
    targetEnvironmentId = anchor.environmentId;
  }

  const currentServer = readServerLayoutForEnvironment(targetEnvironmentId);
  if (!currentServer.initialized && !isClientSettingsHydrated()) {
    const placeholderOverlayId = sidebarLayoutOverlay.begin(patch, {
      environmentId: targetEnvironmentId,
      baseServer: currentServer,
    });
    void ensureClientSettingsHydrated().then(
      () => {
        dispatchSidebarLayoutPatch(targetEnvironmentId, patch, placeholderOverlayId);
      },
      () => {
        sidebarLayoutOverlay.fail(placeholderOverlayId);
      },
    );
    return;
  }

  dispatchSidebarLayoutPatch(targetEnvironmentId, patch);
}

// Coalesce rapid collapse clicks per anchor into one sparse server patch while keeping UI instant.
const pendingCollapseOverlayIdsByEnv = new Map<EnvironmentId, number[]>();

function takePendingCollapseOverlayIds(environmentId: EnvironmentId): number[] {
  const ids = pendingCollapseOverlayIdsByEnv.get(environmentId) ?? [];
  pendingCollapseOverlayIdsByEnv.delete(environmentId);
  return ids;
}

const debouncedCollapseSync = createDebouncedCollapseSync({
  onFlush: (targetEnvironmentId, delta) => {
    const oldOverlayIds = takePendingCollapseOverlayIds(targetEnvironmentId);
    const patch: SidebarLayoutSettingsPatch = {
      ...(delta.collapsedSections ? { collapsedSections: delta.collapsedSections } : {}),
      ...(delta.collapsedProjects ? { collapsedProjects: delta.collapsedProjects } : {}),
    };
    if (canWriteSidebarLayoutToEnvironment(targetEnvironmentId)) {
      sendSidebarLayoutPatchToAnchor(patch, { targetEnvironmentId });
    }
    for (const id of oldOverlayIds) sidebarLayoutOverlay.fail(id);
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

export function readSidebarLayoutState(): WebSidebarLayoutState {
  const anchor = appAtomRegistry.get(sidebarSyncAnchorAtom);
  const rawServerLayout = appAtomRegistry.get(sidebarSyncAnchorLayoutAtom);
  const effectiveServerLayout = sidebarLayoutOverlay.apply(rawServerLayout, anchor.environmentId);
  const client = getClientSettings();
  const ui = useUiStateStore.getState();
  const local = readLocalSidebarLayoutSnapshot();
  const resolved = resolveEffectiveSidebarLayout({
    serverLayout: effectiveServerLayout,
    anchorSupportsSync: anchor.supportsSidebarLayoutSync,
    serverAuthoritative: anchor.live && anchor.writable,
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

  const effectiveServerLayout = sidebarLayoutOverlay.apply(rawServerLayout, anchor.environmentId);
  const resolved = resolveEffectiveSidebarLayout({
    serverLayout: effectiveServerLayout,
    anchorSupportsSync: anchor.supportsSidebarLayoutSync,
    serverAuthoritative: anchor.live && anchor.writable,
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

export function setSyncedBoringSidebarEnabled(enabled: boolean): Promise<void> {
  const persisted = persistClientSettingsPatch({ boringSidebarEnabled: enabled });
  sendSidebarLayoutPatchToAnchor({ boringSidebarEnabled: enabled });
  return persisted;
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
  debouncedCollapseSync.syncAnchor(anchor.environmentId);
  const delta = { [sectionId]: expanded ? null : true };
  const overlayId = sidebarLayoutOverlay.begin(
    { collapsedSections: delta },
    {
      environmentId: anchor.environmentId,
      baseServer: readServerLayoutForEnvironment(anchor.environmentId),
    },
  );
  const ids = pendingCollapseOverlayIdsByEnv.get(anchor.environmentId) ?? [];
  ids.push(overlayId);
  pendingCollapseOverlayIdsByEnv.set(anchor.environmentId, ids);
  debouncedCollapseSync.enqueue(anchor.environmentId, { collapsedSections: delta });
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
  debouncedCollapseSync.syncAnchor(anchor.environmentId);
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
  const overlayId = sidebarLayoutOverlay.begin(
    { collapsedProjects: delta },
    {
      environmentId: anchor.environmentId,
      baseServer: readServerLayoutForEnvironment(anchor.environmentId),
    },
  );
  const ids = pendingCollapseOverlayIdsByEnv.get(anchor.environmentId) ?? [];
  ids.push(overlayId);
  pendingCollapseOverlayIdsByEnv.set(anchor.environmentId, ids);
  debouncedCollapseSync.enqueue(anchor.environmentId, { collapsedProjects: delta });
}

export function setSidebarSyncAnchorPreference(environmentId: EnvironmentId | null): void {
  debouncedCollapseSync.syncAnchor(environmentId);
  appAtomRegistry.set(preferredAnchorEnvironmentIdAtom, environmentId);
  void persistClientSettingsPatch({ sidebarSyncAnchorEnvironmentId: environmentId });
}

let lastMirroredAnchorId: EnvironmentId | null = null;
let lastMirroredLayout: SidebarLayoutSettings | null = null;
let lastMirroredSyncCollapseState: boolean | null = null;
let lastObservedAnchorId: EnvironmentId | null = null;

function mirrorServerLayoutToLocalCache(
  environmentId: EnvironmentId,
  serverLayout: SidebarLayoutSettings,
): void {
  if (!serverLayout.initialized || !isClientSettingsHydrated()) return;
  const hasPendingOverlay = sidebarLayoutOverlay
    .getEntries()
    .some((entry) => entry.environmentId === environmentId);
  if (hasPendingOverlay) return;

  const client = getClientSettings();
  if (
    lastMirroredAnchorId === environmentId &&
    lastMirroredLayout !== null &&
    sameSidebarLayoutSettings(lastMirroredLayout, serverLayout) &&
    lastMirroredSyncCollapseState === client.sidebarSyncCollapseState
  ) {
    return;
  }
  lastMirroredAnchorId = environmentId;
  lastMirroredLayout = serverLayout;
  lastMirroredSyncCollapseState = client.sidebarSyncCollapseState;

  const clientPatch: { -readonly [K in keyof typeof client]?: (typeof client)[K] } = {};
  const effectiveBoring =
    serverLayout.boringSidebarEnabled ?? DEFAULT_CLIENT_SETTINGS.boringSidebarEnabled;
  if (effectiveBoring !== client.boringSidebarEnabled) {
    clientPatch.boringSidebarEnabled = effectiveBoring;
  }
  const effectiveGroupingMode =
    serverLayout.projectGroupingMode ?? DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingMode;
  if (effectiveGroupingMode !== client.sidebarProjectGroupingMode) {
    clientPatch.sidebarProjectGroupingMode = effectiveGroupingMode;
  }
  const effectiveSortOrder =
    serverLayout.projectSortOrder ?? DEFAULT_CLIENT_SETTINGS.sidebarProjectSortOrder;
  if (effectiveSortOrder !== client.sidebarProjectSortOrder) {
    clientPatch.sidebarProjectSortOrder = effectiveSortOrder;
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
  const { catalogReady, candidates } = get(sidebarSyncAnchorCandidatesAtom);
  const anchor = get(sidebarSyncAnchorAtom);
  const layout = get(sidebarSyncAnchorLayoutAtom);
  const primaryEnvironmentId = get(primaryEnvironmentIdAtom);
  const localEnvironmentId = get(localEnvironmentIdAtom);
  if (anchor.environmentId === null) {
    return {
      catalogReady,
      candidates,
      anchor,
      layout,
      primaryEnvironmentId,
      localEnvironmentId,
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
    primaryEnvironmentId,
    localEnvironmentId,
    sessionReady: sessionHasScope(sessionState, AuthSettingsWriteScope),
    shellLive: shellStatus === "live" && snapshot !== null,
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
    catalogReady,
    candidates,
    anchor,
    layout: serverLayout,
    primaryEnvironmentId,
    localEnvironmentId,
    sessionReady,
    shellLive,
    generation,
  } = appAtomRegistry.get(sidebarSyncMigrationTriggerAtom);

  if (anchor.environmentId !== lastObservedAnchorId) {
    debouncedCollapseSync.syncAnchor(anchor.environmentId);
    lastObservedAnchorId = anchor.environmentId;
  }

  if (anchor.environmentId === null || !anchor.supportsSidebarLayoutSync || !anchor.live) {
    return;
  }

  sidebarLayoutOverlay.onServerUpdate(serverLayout, anchor.environmentId);

  if (!anchor.writable || !sessionReady) {
    return;
  }

  if (serverLayout.initialized) {
    mirrorServerLayoutToLocalCache(anchor.environmentId, serverLayout);
    return;
  }

  if (!isClientSettingsHydrated() || !shellLive || generation === null) return;
  if (
    !canAutoMigrateSidebarLayout({
      anchor,
      candidates,
      primaryEnvironmentId,
      localEnvironmentId,
      catalogReady,
    })
  ) {
    return;
  }
  if (!migrationCoordinator.shouldAttempt(anchor.environmentId, generation)) return;

  const targetEnvironmentId = anchor.environmentId;
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const migrationPatch = buildSidebarLayoutMigrationPatch({
    serverLayout,
    anchorSupportsSync: true,
    local: readLocalSidebarLayoutSnapshot(),
    defaults: WEB_SIDEBAR_LAYOUT_DEFAULTS,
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
        reconcileSidebarLayoutWithAnchor,
      );
    }
  });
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
    sidebarLayoutOverlay.subscribe(reconcileSidebarLayoutWithAnchor),
  ];
  reconcileSidebarLayoutWithAnchor();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
    migrationCoordinator.dispose();
  };
}
