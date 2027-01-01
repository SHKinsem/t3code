// oxlint-disable effecttsgo/global-timers -- UI debounce and optimistic fallback timers run outside an Effect runtime.
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import {
  DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
  DEFAULT_SIDEBAR_PROJECT_SECTIONS,
  SIDEBAR_PROJECT_ORDER_MAX_COUNT,
  type ServerSettings,
  type SidebarLayoutSettings,
  type SidebarLayoutSettingsPatch,
  type SidebarProjectGroupingMode,
  type SidebarProjectSectionsConfig,
  type SidebarProjectSortOrder,
} from "@t3tools/contracts/settings";
import { applySidebarLayoutPatch } from "@t3tools/shared/serverSettings";

import type { EnvironmentProject } from "./models.ts";
import {
  derivePhysicalProjectKey,
  deriveRepositoryScopedKey,
  deriveStableProjectGroupingOverrideKey,
} from "./projectGrouping.ts";
import { normalizeProjectPathForComparison } from "./projects.ts";
import { normalizeSidebarProjectSections } from "./sidebarProjectSections.ts";

const LEGACY_PROJECT_CWD_PREFERENCE_PREFIX = "legacy-project-cwd:";
const SCRATCH_PROJECT_STORAGE_KEY = "\0no-project";
const DEFAULT_COLLAPSE_SYNC_DEBOUNCE_MS = 500;
const OPTIMISTIC_SYNC_TIMEOUT_MS = 4_000;

export function legacyProjectCwdKey(cwd: string): string {
  return `${LEGACY_PROJECT_CWD_PREFERENCE_PREFIX}${normalizeProjectPathForComparison(cwd)}`;
}

export interface SidebarSyncEnvironmentCandidate {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly hasConfig: boolean;
  readonly supportsSidebarLayoutSync: boolean;
  readonly canWriteSettings?: boolean;
  readonly alwaysOn?: boolean | undefined;
  readonly settings: Pick<ServerSettings, "sidebarLayout" | "sidebarProjectSections"> | null;
}

export interface SidebarSyncAnchorSelection {
  readonly environmentId: EnvironmentId | null;
  readonly supportsSidebarLayoutSync: boolean;
  readonly writable: boolean;
  readonly explicit: boolean;
}

function hasPersistedSidebarSyncData(
  settings: Pick<ServerSettings, "sidebarLayout" | "sidebarProjectSections"> | null,
): boolean {
  if (settings === null) return false;
  return (
    settings.sidebarLayout.initialized ||
    settings.sidebarProjectSections.sections.length > 0 ||
    Object.keys(settings.sidebarProjectSections.projectSectionByKey).length > 0
  );
}

function compareAnchorPriority(
  left: SidebarSyncEnvironmentCandidate,
  right: SidebarSyncEnvironmentCandidate,
): number {
  const leftInit = left.settings?.sidebarLayout.initialized === true ? 1 : 0;
  const rightInit = right.settings?.sidebarLayout.initialized === true ? 1 : 0;
  if (leftInit !== rightInit) return rightInit - leftInit;

  const leftUpdated = left.settings?.sidebarLayout.updatedAt ?? "";
  const rightUpdated = right.settings?.sidebarLayout.updatedAt ?? "";
  if (leftUpdated !== rightUpdated) return rightUpdated.localeCompare(leftUpdated);

  const leftSections = (left.settings?.sidebarProjectSections.sections.length ?? 0) > 0 ? 1 : 0;
  const rightSections = (right.settings?.sidebarProjectSections.sections.length ?? 0) > 0 ? 1 : 0;
  if (leftSections !== rightSections) return rightSections - leftSections;

  const leftWritable = left.canWriteSettings !== false ? 1 : 0;
  const rightWritable = right.canWriteSettings !== false ? 1 : 0;
  if (leftWritable !== rightWritable) return rightWritable - leftWritable;

  const leftAlwaysOn = left.alwaysOn !== false ? 1 : 0;
  const rightAlwaysOn = right.alwaysOn !== false ? 1 : 0;
  if (leftAlwaysOn !== rightAlwaysOn) return rightAlwaysOn - leftAlwaysOn;

  return left.environmentId.localeCompare(right.environmentId);
}

/**
 * Picks one deterministic authoritative environment for cross-device sidebar sync.
 * Priority: explicit preference -> primary -> local host -> connected capable server
 * (preferring initialized / latest updatedAt / writable / alwaysOn / deterministic ID)
 * -> connected legacy server -> cached offline fallback.
 */
export function sameSidebarSyncAnchor(
  left: SidebarSyncAnchorSelection,
  right: SidebarSyncAnchorSelection,
): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.supportsSidebarLayoutSync === right.supportsSidebarLayoutSync &&
    left.writable === right.writable &&
    left.explicit === right.explicit
  );
}

export function selectSidebarSyncAnchor(input: {
  readonly candidates: ReadonlyArray<SidebarSyncEnvironmentCandidate>;
  readonly primaryEnvironmentId?: EnvironmentId | null | undefined;
  readonly localEnvironmentId?: EnvironmentId | null | undefined;
  readonly preferredAnchorEnvironmentId?: EnvironmentId | null | undefined;
}): SidebarSyncAnchorSelection {
  const byId = new Map(
    input.candidates.map((candidate) => [candidate.environmentId, candidate] as const),
  );
  const toSelection = (
    candidate: SidebarSyncEnvironmentCandidate,
    explicit: boolean,
  ): SidebarSyncAnchorSelection => ({
    environmentId: candidate.environmentId,
    supportsSidebarLayoutSync: candidate.supportsSidebarLayoutSync,
    writable: candidate.connected && candidate.hasConfig && candidate.canWriteSettings !== false,
    explicit,
  });

  if (input.preferredAnchorEnvironmentId) {
    const preferred = byId.get(input.preferredAnchorEnvironmentId);
    if (preferred && (preferred.hasConfig || preferred.connected)) {
      return toSelection(preferred, true);
    }
  }

  if (input.primaryEnvironmentId) {
    const primary = byId.get(input.primaryEnvironmentId);
    if (primary) {
      return toSelection(primary, false);
    }
  }

  if (input.localEnvironmentId) {
    const local = byId.get(input.localEnvironmentId);
    if (local && (local.hasConfig || local.connected)) {
      return toSelection(local, false);
    }
  }

  const connectedCapable = input.candidates.filter(
    (candidate) =>
      candidate.connected && candidate.hasConfig && candidate.supportsSidebarLayoutSync,
  );
  if (connectedCapable.length > 0) {
    const sorted = [...connectedCapable].sort(compareAnchorPriority);
    return toSelection(sorted[0]!, false);
  }

  const connectedLegacy = input.candidates.filter(
    (candidate) => candidate.connected && candidate.hasConfig,
  );
  if (connectedLegacy.length > 0) {
    const sorted = [...connectedLegacy].sort(compareAnchorPriority);
    return toSelection(sorted[0]!, false);
  }

  const cachedCapable = input.candidates.filter(
    (candidate) =>
      candidate.hasConfig &&
      candidate.supportsSidebarLayoutSync &&
      hasPersistedSidebarSyncData(candidate.settings),
  );
  if (cachedCapable.length > 0) {
    const sorted = [...cachedCapable].sort(compareAnchorPriority);
    return toSelection(sorted[0]!, false);
  }

  const cachedAny = input.candidates.filter((candidate) => candidate.hasConfig);
  if (cachedAny.length > 0) {
    const sorted = [...cachedAny].sort(compareAnchorPriority);
    return toSelection(sorted[0]!, false);
  }

  return {
    environmentId: null,
    supportsSidebarLayoutSync: false,
    writable: false,
    explicit: false,
  };
}

function sameStringArray(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function sameFlatRecord<Value>(
  left: Readonly<Record<string, Value>>,
  right: Readonly<Record<string, Value>>,
): boolean {
  if (left === right) return true;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || left[key] !== right[key]) return false;
  }
  return true;
}

export function sameSidebarProjectSectionsConfig(
  left: SidebarProjectSectionsConfig,
  right: SidebarProjectSectionsConfig,
): boolean {
  if (left === right) return true;
  if (left.sections.length !== right.sections.length) return false;
  for (let index = 0; index < left.sections.length; index += 1) {
    const a = left.sections[index]!;
    const b = right.sections[index]!;
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.parentId !== b.parentId ||
      a.order !== b.order ||
      a.color !== b.color ||
      a.icon !== b.icon
    ) {
      return false;
    }
  }
  return sameFlatRecord(left.projectSectionByKey, right.projectSectionByKey);
}

export function sameSidebarLayoutSettings(
  left: SidebarLayoutSettings,
  right: SidebarLayoutSettings,
): boolean {
  if (left === right) return true;
  return (
    left.initialized === right.initialized &&
    left.updatedAt === right.updatedAt &&
    left.boringSidebarEnabled === right.boringSidebarEnabled &&
    left.projectGroupingMode === right.projectGroupingMode &&
    left.projectSortOrder === right.projectSortOrder &&
    sameStringArray(left.projectOrder, right.projectOrder) &&
    sameFlatRecord(left.projectGroupingOverrides, right.projectGroupingOverrides) &&
    sameFlatRecord(left.collapsedSections, right.collapsedSections) &&
    sameFlatRecord(left.collapsedProjects, right.collapsedProjects)
  );
}

export interface SidebarProjectKeyMember {
  readonly environmentId: EnvironmentId;
  readonly id?: ProjectId | undefined;
  readonly workspaceRoot: string;
  readonly physicalProjectKey?: string | undefined;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
  readonly isScratch?: boolean | undefined;
}

export function sidebarProjectStorageKey(input: {
  readonly key: string;
  readonly isScratch?: boolean | undefined;
}): string {
  return input.isScratch ? SCRATCH_PROJECT_STORAGE_KEY : input.key;
}

/**
 * Ordered lookup keys for matching a project group's manual order or collapse state across
 * machines, OS path conventions, grouping-mode switches, and legacy localStorage entries.
 */
export function sidebarProjectLookupKeys(input: {
  readonly key: string;
  readonly isScratch?: boolean | undefined;
  readonly members: ReadonlyArray<SidebarProjectKeyMember>;
  readonly otherStorageKeys?: ReadonlySet<string> | undefined;
}): string[] {
  const storageKey = sidebarProjectStorageKey(input);
  const keys: string[] = [];
  const add = (value: string | null | undefined, allowOwnedByOther = false) => {
    if (!value || value.length === 0 || keys.includes(value)) return;
    if (!allowOwnedByOther && value !== storageKey && input.otherStorageKeys?.has(value)) return;
    keys.push(value);
  };

  add(storageKey, true);
  if (input.key !== storageKey) add(input.key);

  for (const member of input.members) {
    const physicalKey =
      member.physicalProjectKey ??
      derivePhysicalProjectKey({
        environmentId: member.environmentId,
        workspaceRoot: member.workspaceRoot,
      });
    add(physicalKey);
  }
  for (const member of input.members) {
    if (!member.repositoryIdentity) continue;
    const repoProject = {
      workspaceRoot: member.workspaceRoot,
      repositoryIdentity: member.repositoryIdentity,
    };
    add(deriveRepositoryScopedKey(repoProject, "repository_path"));
    add(deriveRepositoryScopedKey(repoProject, "repository"));
  }
  for (const member of input.members) {
    add(legacyProjectCwdKey(member.workspaceRoot));
  }
  return keys;
}

export function resolveProjectCollapsed(
  collapsedProjects: Readonly<Record<string, boolean>>,
  lookupKeys: ReadonlyArray<string>,
): boolean {
  for (const key of lookupKeys) {
    const value = collapsedProjects[key];
    if (value !== undefined) return value === true;
  }
  return false;
}

/**
 * Produces a sparse per-key `collapsedProjects` delta for toggling a single project folder.
 * Expanding also clears any matched legacy alias keys so stale physical keys cannot keep it closed.
 */
export function buildProjectCollapsePatch(input: {
  readonly storageKey: string;
  readonly lookupKeys: ReadonlyArray<string>;
  readonly otherStorageKeys?: ReadonlySet<string> | undefined;
  readonly collapsed: boolean;
  readonly currentCollapsedProjects: Readonly<Record<string, boolean>>;
}): Record<string, boolean | null> {
  const delta: Record<string, boolean | null> = {
    [input.storageKey]: input.collapsed ? true : null,
  };
  for (const alias of input.lookupKeys) {
    if (alias === input.storageKey) continue;
    if (input.otherStorageKeys?.has(alias)) continue;
    if (input.currentCollapsedProjects[alias] === true) {
      delta[alias] = null;
    }
  }
  return delta;
}

export function collapsedRecordToExpandedRecord(
  collapsed: Readonly<Record<string, boolean>>,
): Record<string, boolean> {
  const expanded: Record<string, boolean> = {};
  for (const [key, isCollapsed] of Object.entries(collapsed)) {
    if (isCollapsed === true) expanded[key] = false;
  }
  return expanded;
}

export function expandedRecordToCollapsedRecord(
  expanded: Readonly<Record<string, boolean>>,
  ignoredKeys?: ReadonlySet<string>,
): Record<string, boolean> {
  const collapsed: Record<string, boolean> = {};
  for (const [key, isExpanded] of Object.entries(expanded)) {
    if (key.length === 0 || ignoredKeys?.has(key)) continue;
    if (isExpanded === false) collapsed[key] = true;
  }
  return collapsed;
}

export function collapsedRecordToArray(collapsed: Readonly<Record<string, boolean>>): string[] {
  return Object.entries(collapsed)
    .filter(([key, value]) => key.length > 0 && value === true)
    .map(([key]) => key);
}

export function collapsedArrayToRecord(keys: ReadonlyArray<string>): Record<string, boolean> {
  const collapsed: Record<string, boolean> = {};
  for (const rawKey of keys) {
    const key = rawKey.trim();
    if (key.length > 0) collapsed[key] = true;
  }
  return collapsed;
}

/**
 * Sorts project groups in manual order using multi-key fallback matching (canonical repo key,
 * physical key, legacy cwd key) while preserving relative order for groups absent from `preferredOrder`.
 */
export function orderProjectGroupsManually<TGroup>(input: {
  readonly groups: ReadonlyArray<TGroup>;
  readonly preferredOrder: ReadonlyArray<string>;
  readonly getLookupKeys: (group: TGroup) => ReadonlyArray<string>;
}): TGroup[] {
  const { groups, preferredOrder, getLookupKeys } = input;
  if (groups.length < 2 || preferredOrder.length === 0) return [...groups];

  const indexesByKey = new Map<string, number[]>();
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index]!;
    for (const key of new Set(getLookupKeys(group))) {
      const existing = indexesByKey.get(key);
      if (existing) existing.push(index);
      else indexesByKey.set(key, [index]);
    }
  }

  const emitted = new Set<number>();
  const ordered: TGroup[] = [];
  for (const key of preferredOrder) {
    const match = indexesByKey.get(key)?.find((candidate) => !emitted.has(candidate));
    if (match === undefined) continue;
    emitted.add(match);
    ordered.push(groups[match]!);
  }
  for (let index = 0; index < groups.length; index += 1) {
    if (!emitted.has(index)) ordered.push(groups[index]!);
  }
  return ordered;
}

/**
 * Reorders `groups[fromIndex]` to `toIndex` and produces a canonical cross-device `projectOrder` array.
 * Loaded groups are stored under their stable logical key while offline/unloaded keys keep their saved slots.
 */
export function reorderProjectOrder<TGroup>(input: {
  readonly currentOrder: ReadonlyArray<string>;
  readonly groups: ReadonlyArray<TGroup>;
  readonly fromIndex: number;
  readonly toIndex: number;
  readonly getStorageKey: (group: TGroup) => string;
  readonly getLookupKeys: (group: TGroup) => ReadonlyArray<string>;
}): string[] {
  const { currentOrder, groups, fromIndex, toIndex, getStorageKey, getLookupKeys } = input;
  const dragged = groups[fromIndex];
  if (fromIndex === toIndex || !dragged || !groups[toIndex]) {
    return [...currentOrder];
  }

  const reorderedGroups = [...groups];
  reorderedGroups.splice(fromIndex, 1);
  reorderedGroups.splice(toIndex, 0, dragged);
  const orderedStorageKeys = reorderedGroups.map(getStorageKey);
  const loadedStorageKeys = new Set(orderedStorageKeys);

  const aliasToStorageKey = new Map<string, string>();
  for (const group of reorderedGroups) {
    const storageKey = getStorageKey(group);
    for (const alias of getLookupKeys(group)) {
      if (!aliasToStorageKey.has(alias)) aliasToStorageKey.set(alias, storageKey);
    }
  }

  const upgradedSaved = new Set<string>();
  for (const rawKey of currentOrder) {
    const key = rawKey.trim();
    if (!key) continue;
    upgradedSaved.add(aliasToStorageKey.get(key) ?? key);
  }

  let nextLoadedIndex = 0;
  const merged = Array.from(upgradedSaved, (key) =>
    loadedStorageKeys.has(key) ? orderedStorageKeys[nextLoadedIndex++]! : key,
  );
  const full = merged.concat(orderedStorageKeys.slice(nextLoadedIndex));
  return [...new Set(full)].slice(0, SIDEBAR_PROJECT_ORDER_MAX_COUNT);
}

/**
 * Builds a sparse `projectGroupingOverrides` patch for one checkout, writing under its stable
 * repository key when available and clearing any stale physical-key alias.
 */
export function buildProjectGroupingOverridePatch(input: {
  readonly member: Pick<
    EnvironmentProject,
    "environmentId" | "workspaceRoot" | "repositoryIdentity"
  >;
  readonly selection: SidebarProjectGroupingMode | "inherit";
  readonly currentOverrides: Readonly<Record<string, SidebarProjectGroupingMode>>;
}): Record<string, SidebarProjectGroupingMode | null> {
  const stableKey = deriveStableProjectGroupingOverrideKey(input.member);
  const physicalKey = derivePhysicalProjectKey(input.member);
  const repoKey = deriveRepositoryScopedKey(input.member, "repository");
  const patch: Record<string, SidebarProjectGroupingMode | null> = {
    [stableKey]: input.selection === "inherit" ? null : input.selection,
  };
  if (physicalKey !== stableKey && Object.hasOwn(input.currentOverrides, physicalKey)) {
    patch[physicalKey] = null;
  }
  if (
    input.selection === "inherit" &&
    repoKey !== null &&
    repoKey !== stableKey &&
    Object.hasOwn(input.currentOverrides, repoKey)
  ) {
    // Only clear repo-wide fallback when this checkout is itself the repo root.
    if (stableKey === repoKey) patch[repoKey] = null;
  }
  return patch;
}

export interface LocalSidebarLayoutSnapshot {
  readonly boringSidebarEnabled: boolean;
  /** True when the client knows the user explicitly chose `boringSidebarEnabled` (not just a default). */
  readonly explicitBoringSidebarEnabled?: boolean | undefined;
  readonly projectGroupingMode: SidebarProjectGroupingMode;
  readonly projectGroupingOverrides: Readonly<Record<string, SidebarProjectGroupingMode>>;
  readonly projectSortOrder: SidebarProjectSortOrder;
  readonly projectOrder: ReadonlyArray<string>;
  readonly collapsedSections: Readonly<Record<string, boolean>>;
  readonly collapsedProjects: Readonly<Record<string, boolean>>;
}

export interface ResolvedSidebarLayout {
  readonly source: "server" | "local";
  readonly boringSidebarEnabled: boolean;
  readonly projectGroupingMode: SidebarProjectGroupingMode;
  readonly projectGroupingOverrides: Record<string, SidebarProjectGroupingMode>;
  readonly projectSortOrder: SidebarProjectSortOrder;
  readonly projectOrder: readonly string[];
  readonly collapsedSections: Record<string, boolean>;
  readonly collapsedProjects: Record<string, boolean>;
}

/**
 * Resolves effective sidebar layout settings: when connected to a capable server that has
 * initialized `sidebarLayout`, server values win (with `boringSidebarEnabled === null` falling
 * back to `defaultBoringSidebarEnabled` so `#77` default changes apply cleanly).
 * Otherwise gracefully falls back to device-local storage.
 */
export function resolveEffectiveSidebarLayout(input: {
  readonly serverLayout: SidebarLayoutSettings | null | undefined;
  readonly anchorSupportsSync: boolean;
  readonly syncCollapseState: boolean;
  readonly local: LocalSidebarLayoutSnapshot;
  readonly defaultBoringSidebarEnabled: boolean;
}): ResolvedSidebarLayout {
  const {
    serverLayout,
    anchorSupportsSync,
    syncCollapseState,
    local,
    defaultBoringSidebarEnabled,
  } = input;
  if (anchorSupportsSync && serverLayout?.initialized === true) {
    return {
      source: "server",
      boringSidebarEnabled: serverLayout.boringSidebarEnabled ?? defaultBoringSidebarEnabled,
      projectGroupingMode: serverLayout.projectGroupingMode ?? "repository",
      projectGroupingOverrides: { ...serverLayout.projectGroupingOverrides },
      projectSortOrder: serverLayout.projectSortOrder ?? "updated_at",
      projectOrder: serverLayout.projectOrder,
      collapsedSections: syncCollapseState
        ? { ...serverLayout.collapsedSections }
        : { ...local.collapsedSections },
      collapsedProjects: syncCollapseState
        ? { ...serverLayout.collapsedProjects }
        : { ...local.collapsedProjects },
    };
  }
  return {
    source: "local",
    boringSidebarEnabled: local.boringSidebarEnabled,
    projectGroupingMode: local.projectGroupingMode,
    projectGroupingOverrides: { ...local.projectGroupingOverrides },
    projectSortOrder: local.projectSortOrder,
    projectOrder: local.projectOrder,
    collapsedSections: { ...local.collapsedSections },
    collapsedProjects: { ...local.collapsedProjects },
  };
}

function buildKeyUpgradeMap(
  projects: ReadonlyArray<
    Pick<
      EnvironmentProject,
      "environmentId" | "id" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
    >
  >,
  groupingMode: SidebarProjectGroupingMode,
): {
  readonly orderAndCollapseUpgrades: ReadonlyMap<string, string>;
  readonly overrideUpgrades: ReadonlyMap<string, string>;
} {
  const orderAndCollapseUpgrades = new Map<string, string>();
  const overrideUpgrades = new Map<string, string>();

  for (const project of projects) {
    const physicalKey = derivePhysicalProjectKey(project);
    const legacyKey = legacyProjectCwdKey(project.workspaceRoot);

    const stableOverrideKey = deriveStableProjectGroupingOverrideKey(project);
    if (stableOverrideKey !== physicalKey) {
      overrideUpgrades.set(physicalKey, stableOverrideKey);
      overrideUpgrades.set(legacyKey, stableOverrideKey);
    }

    const stableOrderKey = project.isScratch
      ? SCRATCH_PROJECT_STORAGE_KEY
      : groupingMode === "separate"
        ? physicalKey
        : (deriveRepositoryScopedKey(project, groupingMode) ?? physicalKey);
    if (stableOrderKey !== physicalKey) {
      orderAndCollapseUpgrades.set(physicalKey, stableOrderKey);
    }
    orderAndCollapseUpgrades.set(legacyKey, stableOrderKey);
  }

  return { orderAndCollapseUpgrades, overrideUpgrades };
}

/**
 * Builds a one-time `migrateSidebarLayout` patch from existing device-local state when connecting
 * to an upgraded server whose `sidebarLayout.initialized` is still false.
 * Empty/default local state returns `null` so a fresh device does not claim ownership before
 * another device with saved layout customizations migrates.
 */
export function buildSidebarLayoutMigrationPatch(input: {
  readonly serverLayout: SidebarLayoutSettings | null | undefined;
  readonly anchorSupportsSync: boolean;
  readonly local: LocalSidebarLayoutSnapshot;
  readonly defaults: {
    readonly boringSidebarEnabled: boolean;
    readonly projectGroupingMode: SidebarProjectGroupingMode;
    readonly projectSortOrder: SidebarProjectSortOrder;
  };
  readonly projects?: ReadonlyArray<
    Pick<
      EnvironmentProject,
      "environmentId" | "id" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
    >
  >;
  readonly updatedAt: string;
}): SidebarLayoutSettingsPatch | null {
  if (!input.anchorSupportsSync) return null;
  if (input.serverLayout?.initialized === true) return null;

  const { local, defaults } = input;
  const { orderAndCollapseUpgrades, overrideUpgrades } = buildKeyUpgradeMap(
    input.projects ?? [],
    local.projectGroupingMode,
  );

  const upgradedOverrides: Record<string, SidebarProjectGroupingMode> = {};
  for (const [rawKey, mode] of Object.entries(local.projectGroupingOverrides)) {
    const key = rawKey.trim();
    if (!key) continue;
    const upgraded = overrideUpgrades.get(key) ?? key;
    upgradedOverrides[upgraded] = mode;
  }

  const upgradedOrder = [
    ...new Set(
      local.projectOrder
        .map((rawKey) => rawKey.trim())
        .filter((key) => key.length > 0)
        .map((key) => orderAndCollapseUpgrades.get(key) ?? key),
    ),
  ].slice(0, SIDEBAR_PROJECT_ORDER_MAX_COUNT);

  const collapsedSections: Record<string, boolean> = {};
  for (const [rawKey, collapsed] of Object.entries(local.collapsedSections)) {
    const key = rawKey.trim();
    if (key && collapsed === true) collapsedSections[key] = true;
  }

  const upgradedCollapsedProjects: Record<string, boolean> = {};
  for (const [rawKey, collapsed] of Object.entries(local.collapsedProjects)) {
    const key = rawKey.trim();
    if (!key || collapsed !== true) continue;
    const upgraded = orderAndCollapseUpgrades.get(key) ?? key;
    upgradedCollapsedProjects[upgraded] = true;
  }

  const hasExplicitBoring =
    local.explicitBoringSidebarEnabled === true ||
    local.boringSidebarEnabled !== defaults.boringSidebarEnabled;
  const hasCustomGroupingMode = local.projectGroupingMode !== defaults.projectGroupingMode;
  const hasOverrides = Object.keys(upgradedOverrides).length > 0;
  const hasCustomSortOrder = local.projectSortOrder !== defaults.projectSortOrder;
  const hasOrder = upgradedOrder.length > 0;
  const hasCollapsedSections = Object.keys(collapsedSections).length > 0;
  const hasCollapsedProjects = Object.keys(upgradedCollapsedProjects).length > 0;

  if (
    !hasExplicitBoring &&
    !hasCustomGroupingMode &&
    !hasOverrides &&
    !hasCustomSortOrder &&
    !hasOrder &&
    !hasCollapsedSections &&
    !hasCollapsedProjects
  ) {
    return null;
  }

  return {
    initialized: true,
    updatedAt: input.updatedAt,
    ...(hasExplicitBoring ? { boringSidebarEnabled: local.boringSidebarEnabled } : {}),
    ...(hasCustomGroupingMode ? { projectGroupingMode: local.projectGroupingMode } : {}),
    ...(hasOverrides ? { projectGroupingOverrides: upgradedOverrides } : {}),
    ...(hasCustomSortOrder ? { projectSortOrder: local.projectSortOrder } : {}),
    ...(hasOrder ? { projectOrder: upgradedOrder } : {}),
    ...(hasCollapsedSections ? { collapsedSections } : {}),
    ...(hasCollapsedProjects ? { collapsedProjects: upgradedCollapsedProjects } : {}),
  };
}

export interface CollapseSyncDelta {
  readonly collapsedSections?: Readonly<Record<string, boolean | null>>;
  readonly collapsedProjects?: Readonly<Record<string, boolean | null>>;
}

/**
 * Coalesces rapid collapse/expand toggles into one sparse per-key patch over a short debounce window.
 * Supports immediate `flush()` on unload/backgrounding and never triggers from remote stream echoes.
 */
export function createDebouncedCollapseSync(options: {
  readonly debounceMs?: number;
  readonly onFlush: (delta: CollapseSyncDelta) => void;
}) {
  const debounceMs = options.debounceMs ?? DEFAULT_COLLAPSE_SYNC_DEBOUNCE_MS;
  let pendingSections: Record<string, boolean | null> = {};
  let pendingProjects: Record<string, boolean | null> = {};
  let timer: ReturnType<typeof setTimeout> | null = null;

  const hasPending = () =>
    Object.keys(pendingSections).length > 0 || Object.keys(pendingProjects).length > 0;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = () => {
    clearTimer();
    if (!hasPending()) return;
    const sections = pendingSections;
    const projects = pendingProjects;
    pendingSections = {};
    pendingProjects = {};
    options.onFlush({
      ...(Object.keys(sections).length > 0 ? { collapsedSections: sections } : {}),
      ...(Object.keys(projects).length > 0 ? { collapsedProjects: projects } : {}),
    });
  };

  const enqueue = (delta: CollapseSyncDelta) => {
    if (delta.collapsedSections) {
      Object.assign(pendingSections, delta.collapsedSections);
    }
    if (delta.collapsedProjects) {
      Object.assign(pendingProjects, delta.collapsedProjects);
    }
    if (!hasPending()) return;
    clearTimer();
    timer = setTimeout(flush, debounceMs);
  };

  const clear = () => {
    clearTimer();
    pendingSections = {};
    pendingProjects = {};
  };

  return {
    enqueue,
    flush,
    clear,
    hasPending,
  };
}

export interface OptimisticSectionsSnapshot {
  readonly latestSeq: number;
  readonly inFlightCount: number;
  readonly baseServerConfig: SidebarProjectSectionsConfig | null;
  readonly pendingConfig: SidebarProjectSectionsConfig | null;
  readonly supersededConfigs: readonly SidebarProjectSectionsConfig[];
  readonly awaitingStreamEcho: boolean;
}

const INITIAL_OPTIMISTIC_SECTIONS_SNAPSHOT: OptimisticSectionsSnapshot = {
  latestSeq: 0,
  inFlightCount: 0,
  baseServerConfig: null,
  pendingConfig: null,
  supersededConfigs: [],
  awaitingStreamEcho: false,
};

/**
 * Framework-agnostic optimistic controller for `sidebarProjectSections` saves across Web & Mobile.
 * Keeps pending edits visible until the config stream echoes them without flashing superseded states.
 */
export function createSidebarSectionsOptimisticController(deps: {
  readonly readServerConfig: () => SidebarProjectSectionsConfig;
  readonly subscribeServerConfig: (
    listener: (next: SidebarProjectSectionsConfig) => void,
  ) => () => void;
  readonly timeoutMs?: number;
}) {
  const timeoutMs = deps.timeoutMs ?? OPTIMISTIC_SYNC_TIMEOUT_MS;
  let state: OptimisticSectionsSnapshot = INITIAL_OPTIMISTIC_SECTIONS_SNAPSHOT;
  const listeners = new Set<() => void>();
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribeStream: (() => void) | null = null;

  const setState = (next: Partial<OptimisticSectionsSnapshot>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };

  const clearFallbackTimer = () => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const clearOptimisticState = (inFlightCount = 0) => {
    clearFallbackTimer();
    setState({
      inFlightCount,
      baseServerConfig: null,
      pendingConfig: null,
      supersededConfigs: [],
      awaitingStreamEcho: false,
    });
  };

  const isStaleServerValue = (
    serverValue: SidebarProjectSectionsConfig,
    current: OptimisticSectionsSnapshot,
  ): boolean => {
    if (current.pendingConfig === null) return false;
    if (sameSidebarProjectSectionsConfig(serverValue, current.pendingConfig)) return false;
    if (
      current.baseServerConfig !== null &&
      sameSidebarProjectSectionsConfig(serverValue, current.baseServerConfig)
    ) {
      return true;
    }
    return current.supersededConfigs.some((prior) =>
      sameSidebarProjectSectionsConfig(serverValue, prior),
    );
  };

  const ensureStreamSubscription = () => {
    if (unsubscribeStream !== null) return;
    unsubscribeStream = deps.subscribeServerConfig((rawServer) => {
      if (state.pendingConfig === null || state.inFlightCount > 0 || !state.awaitingStreamEcho) {
        return;
      }
      const nextServer = normalizeSidebarProjectSections(rawServer);
      if (!isStaleServerValue(nextServer, state)) {
        clearOptimisticState(0);
      }
    });
  };

  const beginSave = (next: SidebarProjectSectionsConfig) => {
    ensureStreamSubscription();
    clearFallbackTimer();
    const normalized = normalizeSidebarProjectSections(next);
    const seq = state.latestSeq + 1;
    const baseServerConfig =
      state.inFlightCount === 0 && !state.awaitingStreamEcho
        ? normalizeSidebarProjectSections(deps.readServerConfig())
        : (state.baseServerConfig ?? normalizeSidebarProjectSections(deps.readServerConfig()));
    const supersededConfigs =
      state.pendingConfig !== null && (state.inFlightCount > 0 || state.awaitingStreamEcho)
        ? [...state.supersededConfigs, state.pendingConfig]
        : [];
    setState({
      latestSeq: seq,
      inFlightCount: state.inFlightCount + 1,
      baseServerConfig,
      pendingConfig: normalized,
      supersededConfigs,
      awaitingStreamEcho: false,
    });
    return { seq, normalized };
  };

  const markSaved = (seq: number) => {
    const nextInFlight = Math.max(0, state.inFlightCount - 1);
    if (nextInFlight > 0) {
      setState({ inFlightCount: nextInFlight });
      return;
    }
    const liveServer = normalizeSidebarProjectSections(deps.readServerConfig());
    if (!isStaleServerValue(liveServer, state)) {
      clearOptimisticState(0);
      return;
    }
    setState({ inFlightCount: 0, awaitingStreamEcho: true });
    clearFallbackTimer();
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      if (state.latestSeq === seq && state.inFlightCount === 0 && state.awaitingStreamEcho) {
        clearOptimisticState(0);
      }
    }, timeoutMs);
  };

  const markFailed = (seq: number) => {
    const nextInFlight = Math.max(0, state.inFlightCount - 1);
    if (state.latestSeq === seq) {
      clearOptimisticState(nextInFlight);
    } else {
      setState({ inFlightCount: nextInFlight });
    }
  };

  const resolveConfig = (
    serverConfig: SidebarProjectSectionsConfig | undefined,
  ): SidebarProjectSectionsConfig =>
    state.pendingConfig ??
    normalizeSidebarProjectSections(serverConfig ?? DEFAULT_SIDEBAR_PROJECT_SECTIONS);

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const getSnapshot = () => state;

  const dispose = () => {
    clearFallbackTimer();
    unsubscribeStream?.();
    unsubscribeStream = null;
    state = INITIAL_OPTIMISTIC_SECTIONS_SNAPSHOT;
    for (const listener of listeners) listener();
  };

  return {
    getSnapshot,
    subscribe,
    beginSave,
    markSaved,
    markFailed,
    resolveConfig,
    dispose,
  };
}

export interface PendingSidebarLayoutMutation {
  readonly id: number;
  readonly patch: SidebarLayoutSettingsPatch;
  readonly settledAtServer: SidebarLayoutSettings | null;
}

/**
 * Lightweight optimistic patch overlay for `SidebarLayoutSettings` so local toggles, ordering,
 * and debounced collapse edits apply instantaneously without flickering back to stale server state.
 */
export function createSidebarLayoutOptimisticOverlay(options?: { readonly timeoutMs?: number }) {
  const timeoutMs = options?.timeoutMs ?? OPTIMISTIC_SYNC_TIMEOUT_MS;
  let nextId = 1;
  let entries: readonly PendingSidebarLayoutMutation[] = [];
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const remove = (id: number) => {
    const timer = timers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(id);
    }
    const filtered = entries.filter((entry) => entry.id !== id);
    if (filtered.length !== entries.length) {
      entries = filtered;
      emit();
    }
  };

  const begin = (patch: SidebarLayoutSettingsPatch): number => {
    const id = nextId++;
    entries = [...entries, { id, patch, settledAtServer: null }];
    emit();
    return id;
  };

  const settle = (id: number, currentServer: SidebarLayoutSettings) => {
    const index = entries.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    const entry = entries[index]!;
    const expected = applySidebarLayoutPatch(currentServer, entry.patch);
    if (sameSidebarLayoutSettings(currentServer, expected)) {
      remove(id);
      return;
    }
    entries = entries.map((candidate) =>
      candidate.id === id ? { ...candidate, settledAtServer: currentServer } : candidate,
    );
    const existingTimer = timers.get(id);
    if (existingTimer !== undefined) clearTimeout(existingTimer);
    timers.set(
      id,
      setTimeout(() => remove(id), timeoutMs),
    );
    emit();
  };

  const onServerUpdate = (serverLayout: SidebarLayoutSettings) => {
    const remaining = entries.filter((entry) => {
      if (entry.settledAtServer === null) return true;
      const unchanged = sameSidebarLayoutSettings(entry.settledAtServer, serverLayout);
      if (!unchanged) {
        const timer = timers.get(entry.id);
        if (timer !== undefined) {
          clearTimeout(timer);
          timers.delete(entry.id);
        }
      }
      return unchanged;
    });
    if (remaining.length !== entries.length) {
      entries = remaining;
      emit();
    }
  };

  const apply = (serverLayout: SidebarLayoutSettings | null | undefined): SidebarLayoutSettings => {
    const base = serverLayout ?? DEFAULT_SIDEBAR_LAYOUT_SETTINGS;
    if (entries.length === 0) return base;
    return entries.reduce((current, entry) => applySidebarLayoutPatch(current, entry.patch), base);
  };

  const getEntries = () => entries;

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const dispose = () => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    entries = [];
    emit();
  };

  return {
    begin,
    settle,
    fail: remove,
    onServerUpdate,
    apply,
    getEntries,
    subscribe,
    dispose,
  };
}
