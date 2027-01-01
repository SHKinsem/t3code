// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- UI debounce, monotonic sync timestamps, and optimistic fallback timers run outside an Effect runtime.
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import {
  DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
  DEFAULT_SIDEBAR_PROJECT_SECTIONS,
  SIDEBAR_PROJECT_GROUPING_OVERRIDES_MAX_COUNT,
  SIDEBAR_PROJECT_ORDER_MAX_COUNT,
  type ServerSettings,
  type SidebarLayoutSettings,
  type SidebarLayoutSettingsPatch,
  type SidebarProjectGroupingMode,
  type SidebarProjectSectionsConfig,
  type SidebarProjectSortOrder,
} from "@t3tools/contracts/settings";
import { applySidebarLayoutPatch } from "@t3tools/shared/serverSettings";

import type { SupervisorConnectionPhase } from "../connection/model.ts";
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
const DEFAULT_MIGRATION_MAX_RETRIES = 3;
const DEFAULT_MIGRATION_RETRY_DELAY_MS = 1_500;

let lastIssuedTimestampMs = 0;

/**
 * Generates a strictly monotonic ISO timestamp for sidebar layout writes so rapid local edits
 * and server updates can be ordered reliably even within the same millisecond.
 */
export function nextSidebarLayoutTimestamp(minTimestamp?: string | null): string {
  const minMs = minTimestamp ? Date.parse(minTimestamp) : Number.NaN;
  const baseline = Math.max(
    Date.now(),
    lastIssuedTimestampMs + 1,
    Number.isFinite(minMs) ? minMs + 1 : 0,
  );
  lastIssuedTimestampMs = baseline;
  return new Date(baseline).toISOString();
}

function compareLayoutTimestamps(left: string, right: string): number {
  if (left === right) return 0;
  if (left.length === 0) return -1;
  if (right.length === 0) return 1;
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
    return leftMs < rightMs ? -1 : 1;
  }
  return left.localeCompare(right);
}

export function legacyProjectCwdKey(cwd: string): string {
  return `${LEGACY_PROJECT_CWD_PREFERENCE_PREFIX}${normalizeProjectPathForComparison(cwd)}`;
}

export interface SidebarSyncEnvironmentCandidate {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly hasConfig: boolean;
  /** True only when `ServerConfigProjection.source === "live"` (not cold-start disk cache). */
  readonly hasLiveConfig?: boolean | undefined;
  /** True while this paired environment is still connecting or waiting for its live config. */
  readonly settling?: boolean | undefined;
  readonly supportsSidebarLayoutSync: boolean;
  readonly canWriteSettings?: boolean;
  readonly alwaysOn?: boolean | undefined;
  readonly settings: Pick<ServerSettings, "sidebarLayout" | "sidebarProjectSections"> | null;
}

export interface SidebarSyncAnchorSelection {
  readonly environmentId: EnvironmentId | null;
  readonly supportsSidebarLayoutSync: boolean;
  readonly live: boolean;
  readonly writable: boolean;
  readonly explicit: boolean;
}

function hasCustomSidebarSections(
  settings: Pick<ServerSettings, "sidebarLayout" | "sidebarProjectSections"> | null,
): boolean {
  if (settings === null) return false;
  return (
    settings.sidebarProjectSections.sections.length > 0 ||
    Object.keys(settings.sidebarProjectSections.projectSectionByKey).length > 0
  );
}

function hasPersistedSidebarSyncData(
  settings: Pick<ServerSettings, "sidebarLayout" | "sidebarProjectSections"> | null,
): boolean {
  if (settings === null) return false;
  return settings.sidebarLayout.initialized || hasCustomSidebarSections(settings);
}

function isCandidateLive(candidate: SidebarSyncEnvironmentCandidate): boolean {
  return candidate.connected && (candidate.hasLiveConfig ?? candidate.hasConfig);
}

export function isEnvironmentCandidateSettling(input: {
  readonly unsupported?: boolean | undefined;
  readonly rawPhase?: SupervisorConnectionPhase | undefined;
  readonly desired?: boolean | undefined;
  readonly attempt?: number | undefined;
  readonly hasLiveConfig: boolean;
}): boolean {
  if (input.unsupported === true) return false;
  if (input.rawPhase === undefined) return true;
  if (input.rawPhase === "available" || input.rawPhase === "connecting") return true;
  if (input.rawPhase === "connected") return !input.hasLiveConfig;
  if (input.rawPhase === "backoff") {
    return input.desired === true && (input.attempt ?? 0) <= 2;
  }
  return false;
}

function compareAnchorPriority(
  left: SidebarSyncEnvironmentCandidate,
  right: SidebarSyncEnvironmentCandidate,
): number {
  // Hosts with custom sidebar sections outrank empty machines regardless of a newer migrated updatedAt.
  const leftSections = hasCustomSidebarSections(left.settings) ? 1 : 0;
  const rightSections = hasCustomSidebarSections(right.settings) ? 1 : 0;
  if (leftSections !== rightSections) return rightSections - leftSections;

  const leftInit = left.settings?.sidebarLayout.initialized === true ? 1 : 0;
  const rightInit = right.settings?.sidebarLayout.initialized === true ? 1 : 0;
  if (leftInit !== rightInit) return rightInit - leftInit;

  const leftUpdated = left.settings?.sidebarLayout.updatedAt ?? "";
  const rightUpdated = right.settings?.sidebarLayout.updatedAt ?? "";
  const updatedDiff = compareLayoutTimestamps(rightUpdated, leftUpdated);
  if (updatedDiff !== 0) return updatedDiff;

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
 * Priority: explicit preference -> primary -> local host -> live connected capable server
 * (preferring custom sections / initialized / latest updatedAt / writable / alwaysOn / deterministic ID)
 * -> live connected legacy server -> connected cached server -> cached offline fallback.
 */
export function sameSidebarSyncAnchor(
  left: SidebarSyncAnchorSelection,
  right: SidebarSyncAnchorSelection,
): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.supportsSidebarLayoutSync === right.supportsSidebarLayoutSync &&
    left.live === right.live &&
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
  ): SidebarSyncAnchorSelection => {
    const live = isCandidateLive(candidate);
    return {
      environmentId: candidate.environmentId,
      supportsSidebarLayoutSync: candidate.supportsSidebarLayoutSync,
      live,
      writable: live && candidate.canWriteSettings !== false,
      explicit,
    };
  };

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

  const liveCapable = input.candidates.filter(
    (candidate) => isCandidateLive(candidate) && candidate.supportsSidebarLayoutSync,
  );
  if (liveCapable.length > 0) {
    const sorted = [...liveCapable].sort(compareAnchorPriority);
    return toSelection(sorted[0]!, false);
  }

  const liveLegacy = input.candidates.filter((candidate) => isCandidateLive(candidate));
  if (liveLegacy.length > 0) {
    const sorted = [...liveLegacy].sort(compareAnchorPriority);
    return toSelection(sorted[0]!, false);
  }

  const connectedCachedCapable = input.candidates.filter(
    (candidate) =>
      candidate.connected && candidate.hasConfig && candidate.supportsSidebarLayoutSync,
  );
  if (connectedCachedCapable.length > 0) {
    const sorted = [...connectedCachedCapable].sort(compareAnchorPriority);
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
    live: false,
    writable: false,
    explicit: false,
  };
}

/**
 * Guards automatic one-time migration so clients without a fixed primary/local/explicit host
 * do not migrate mirrored local cache onto an empty secondary machine while another paired
 * environment holds persisted sections/layout or has not finished settling its live config.
 */
export function canAutoMigrateSidebarLayout(input: {
  readonly anchor: SidebarSyncAnchorSelection;
  readonly candidates: ReadonlyArray<SidebarSyncEnvironmentCandidate>;
  readonly primaryEnvironmentId?: EnvironmentId | null | undefined;
  readonly localEnvironmentId?: EnvironmentId | null | undefined;
  readonly catalogReady?: boolean | undefined;
}): boolean {
  if (input.catalogReady === false) return false;
  if (
    input.anchor.environmentId === null ||
    !input.anchor.supportsSidebarLayoutSync ||
    !input.anchor.live ||
    !input.anchor.writable
  ) {
    return false;
  }
  if (
    input.anchor.explicit ||
    input.anchor.environmentId === input.primaryEnvironmentId ||
    input.anchor.environmentId === input.localEnvironmentId
  ) {
    return true;
  }
  const anchorCandidate = input.candidates.find(
    (candidate) => candidate.environmentId === input.anchor.environmentId,
  );
  const anchorHasSections = hasCustomSidebarSections(anchorCandidate?.settings ?? null);
  for (const other of input.candidates) {
    if (other.environmentId === input.anchor.environmentId) continue;
    if (other.settling === true) return false;
    if (hasCustomSidebarSections(other.settings)) return false;
    if (!anchorHasSections) {
      if (hasPersistedSidebarSyncData(other.settings)) return false;
      if (!other.hasConfig && !other.connected) return false;
    }
  }
  return true;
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
  const patch: Record<string, SidebarProjectGroupingMode | null> = {
    [stableKey]: input.selection === "inherit" ? null : input.selection,
  };
  if (physicalKey !== stableKey && Object.hasOwn(input.currentOverrides, physicalKey)) {
    patch[physicalKey] = null;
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
  /** False when offline or read-only so local edits remain authoritative and are never reverted by cache. */
  readonly serverAuthoritative?: boolean | undefined;
  readonly syncCollapseState: boolean;
  readonly local: LocalSidebarLayoutSnapshot;
  readonly defaultBoringSidebarEnabled: boolean;
}): ResolvedSidebarLayout {
  const {
    serverLayout,
    anchorSupportsSync,
    serverAuthoritative,
    syncCollapseState,
    local,
    defaultBoringSidebarEnabled,
  } = input;
  if (anchorSupportsSync && serverAuthoritative !== false && serverLayout?.initialized === true) {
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

/**
 * Prepares an atomic settings update patch for a user-initiated layout edit.
 * When the server is still uninitialized, bundles `migrateSidebarLayout` alongside `sidebarLayout`
 * (mirroring `prepareModelPreferencesPatch`) so a single-field write never blocks first migration
 * or wipes the remaining local preferences.
 */
export function prepareSidebarLayoutUpdatePatch(input: {
  readonly serverLayout: SidebarLayoutSettings;
  readonly patch: SidebarLayoutSettingsPatch;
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
  readonly localHydrated?: boolean | undefined;
  readonly updatedAt?: string | undefined;
}): {
  readonly stampedPatch: SidebarLayoutSettingsPatch;
  readonly migrateSidebarLayout: SidebarLayoutSettingsPatch | null;
  readonly serverSettingsPatch: {
    readonly migrateSidebarLayout?: SidebarLayoutSettingsPatch;
    readonly sidebarLayout: SidebarLayoutSettingsPatch;
  };
  readonly overlayPatch: SidebarLayoutSettingsPatch;
} {
  const updatedAt =
    input.updatedAt ??
    input.patch.updatedAt ??
    nextSidebarLayoutTimestamp(input.serverLayout.updatedAt);
  const stampedPatch: SidebarLayoutSettingsPatch = {
    ...input.patch,
    updatedAt,
  };
  const migrateSidebarLayout =
    !input.serverLayout.initialized && input.localHydrated !== false
      ? buildSidebarLayoutMigrationPatch({
          serverLayout: input.serverLayout,
          anchorSupportsSync: true,
          local: input.local,
          defaults: input.defaults,
          ...(input.projects !== undefined ? { projects: input.projects } : {}),
          updatedAt,
        })
      : null;

  const overlayPatch: SidebarLayoutSettingsPatch =
    migrateSidebarLayout === null
      ? stampedPatch
      : {
          ...migrateSidebarLayout,
          ...stampedPatch,
          ...(migrateSidebarLayout.projectGroupingOverrides !== undefined ||
          stampedPatch.projectGroupingOverrides !== undefined
            ? {
                projectGroupingOverrides: {
                  ...migrateSidebarLayout.projectGroupingOverrides,
                  ...stampedPatch.projectGroupingOverrides,
                },
              }
            : {}),
          ...(migrateSidebarLayout.collapsedSections !== undefined ||
          stampedPatch.collapsedSections !== undefined
            ? {
                collapsedSections: {
                  ...migrateSidebarLayout.collapsedSections,
                  ...stampedPatch.collapsedSections,
                },
              }
            : {}),
          ...(migrateSidebarLayout.collapsedProjects !== undefined ||
          stampedPatch.collapsedProjects !== undefined
            ? {
                collapsedProjects: {
                  ...migrateSidebarLayout.collapsedProjects,
                  ...stampedPatch.collapsedProjects,
                },
              }
            : {}),
        };

  return {
    stampedPatch,
    migrateSidebarLayout,
    serverSettingsPatch: {
      ...(migrateSidebarLayout !== null ? { migrateSidebarLayout } : {}),
      sidebarLayout: stampedPatch,
    },
    overlayPatch,
  };
}

/**
 * Tracks per-environment one-time migration attempts without permanently locking out a generation
 * when a transient RPC/network error occurs. Bounded backoff retries failed attempts while keeping
 * already-succeeded generations idempotent.
 */
export function createSidebarLayoutMigrationCoordinator(options?: {
  readonly maxRetriesPerGeneration?: number;
  readonly retryDelayMs?: number;
}) {
  const maxRetries = options?.maxRetriesPerGeneration ?? DEFAULT_MIGRATION_MAX_RETRIES;
  const retryDelayMs = options?.retryDelayMs ?? DEFAULT_MIGRATION_RETRY_DELAY_MS;
  const completedGenerations = new Map<EnvironmentId, number>();
  const inFlight = new Set<EnvironmentId>();
  const failures = new Map<
    EnvironmentId,
    { readonly generation: number; readonly count: number }
  >();
  const retryTimers = new Map<EnvironmentId, ReturnType<typeof setTimeout>>();

  const clearTimer = (environmentId: EnvironmentId) => {
    const timer = retryTimers.get(environmentId);
    if (timer !== undefined) {
      clearTimeout(timer);
      retryTimers.delete(environmentId);
    }
  };

  const shouldAttempt = (environmentId: EnvironmentId, generation: number): boolean => {
    if (inFlight.has(environmentId)) return false;
    if (completedGenerations.get(environmentId) === generation) return false;
    if (retryTimers.has(environmentId)) return false;
    const failure = failures.get(environmentId);
    if (failure !== undefined && failure.generation === generation && failure.count >= maxRetries) {
      return false;
    }
    return true;
  };

  const markNoOp = (environmentId: EnvironmentId, generation: number) => {
    clearTimer(environmentId);
    failures.delete(environmentId);
    completedGenerations.set(environmentId, generation);
  };

  const begin = (environmentId: EnvironmentId, generation: number) => {
    clearTimer(environmentId);
    const existing = failures.get(environmentId);
    if (existing !== undefined && existing.generation !== generation) {
      failures.delete(environmentId);
    }
    inFlight.add(environmentId);
  };

  const markSucceeded = (environmentId: EnvironmentId, generation: number) => {
    inFlight.delete(environmentId);
    clearTimer(environmentId);
    failures.delete(environmentId);
    completedGenerations.set(environmentId, generation);
  };

  const markFailed = (environmentId: EnvironmentId, generation: number, onRetry?: () => void) => {
    inFlight.delete(environmentId);
    const prev = failures.get(environmentId);
    const count = prev !== undefined && prev.generation === generation ? prev.count + 1 : 1;
    failures.set(environmentId, { generation, count });
    clearTimer(environmentId);
    if (count < maxRetries && onRetry !== undefined) {
      retryTimers.set(
        environmentId,
        setTimeout(() => {
          retryTimers.delete(environmentId);
          onRetry();
        }, retryDelayMs * count),
      );
    }
  };

  const dispose = () => {
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();
    inFlight.clear();
    failures.clear();
    completedGenerations.clear();
  };

  return {
    shouldAttempt,
    markNoOp,
    begin,
    markSucceeded,
    markFailed,
    dispose,
  };
}

export interface CollapseSyncDelta {
  readonly collapsedSections?: Readonly<Record<string, boolean | null>>;
  readonly collapsedProjects?: Readonly<Record<string, boolean | null>>;
}

/**
 * Coalesces rapid collapse/expand toggles into one sparse per-key patch over a short debounce window,
 * bound strictly to the originating anchor `environmentId` so switching anchors flushes/isolates
 * pending edits and never cross-writes to a different host.
 */
export function createDebouncedCollapseSync(options: {
  readonly debounceMs?: number;
  readonly onFlush: (environmentId: EnvironmentId, delta: CollapseSyncDelta) => void;
}) {
  const debounceMs = options.debounceMs ?? DEFAULT_COLLAPSE_SYNC_DEBOUNCE_MS;
  let pendingEnvironmentId: EnvironmentId | null = null;
  let pendingSections: Record<string, boolean | null> = {};
  let pendingProjects: Record<string, boolean | null> = {};
  let timer: ReturnType<typeof setTimeout> | null = null;

  const hasPending = () =>
    pendingEnvironmentId !== null &&
    (Object.keys(pendingSections).length > 0 || Object.keys(pendingProjects).length > 0);

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = (onlyEnvironmentId?: EnvironmentId) => {
    if (onlyEnvironmentId !== undefined && pendingEnvironmentId !== onlyEnvironmentId) {
      return;
    }
    clearTimer();
    if (!hasPending() || pendingEnvironmentId === null) {
      pendingEnvironmentId = null;
      return;
    }
    const environmentId = pendingEnvironmentId;
    const sections = pendingSections;
    const projects = pendingProjects;
    pendingEnvironmentId = null;
    pendingSections = {};
    pendingProjects = {};
    options.onFlush(environmentId, {
      ...(Object.keys(sections).length > 0 ? { collapsedSections: sections } : {}),
      ...(Object.keys(projects).length > 0 ? { collapsedProjects: projects } : {}),
    });
  };

  const enqueue = (environmentId: EnvironmentId, delta: CollapseSyncDelta) => {
    if (pendingEnvironmentId !== null && pendingEnvironmentId !== environmentId && hasPending()) {
      flush();
    }
    if (delta.collapsedSections) {
      Object.assign(pendingSections, delta.collapsedSections);
    }
    if (delta.collapsedProjects) {
      Object.assign(pendingProjects, delta.collapsedProjects);
    }
    const hasDelta =
      Object.keys(pendingSections).length > 0 || Object.keys(pendingProjects).length > 0;
    if (!hasDelta) return;
    pendingEnvironmentId = environmentId;
    clearTimer();
    timer = setTimeout(() => flush(), debounceMs);
  };

  const syncAnchor = (nextEnvironmentId: EnvironmentId | null) => {
    if (pendingEnvironmentId !== null && pendingEnvironmentId !== nextEnvironmentId) {
      flush();
    }
  };

  const clear = (onlyEnvironmentId?: EnvironmentId) => {
    if (onlyEnvironmentId !== undefined && pendingEnvironmentId !== onlyEnvironmentId) {
      return;
    }
    clearTimer();
    pendingEnvironmentId = null;
    pendingSections = {};
    pendingProjects = {};
  };

  const getPendingEnvironmentId = () => pendingEnvironmentId;

  return {
    enqueue,
    flush,
    syncAnchor,
    clear,
    hasPending,
    getPendingEnvironmentId,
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
  readonly environmentId: EnvironmentId | null;
  readonly patch: SidebarLayoutSettingsPatch;
  readonly baseServer: SidebarLayoutSettings | null;
  readonly settled: boolean;
  readonly settledAtServer: SidebarLayoutSettings | null;
}

function normalizeProjectOrderForComparison(order: ReadonlyArray<string>): string[] {
  return [...new Set(order.map((entry) => entry.trim()).filter((entry) => entry.length > 0))].slice(
    0,
    SIDEBAR_PROJECT_ORDER_MAX_COUNT,
  );
}

function normalizeOverridesReplacementForComparison(
  overrides: Readonly<Record<string, SidebarProjectGroupingMode>>,
): Record<string, SidebarProjectGroupingMode> {
  return Object.fromEntries(
    Object.entries(overrides)
      .map(([key, value]) => [key.trim(), value] as const)
      .filter(([key]) => key.length > 0)
      .slice(0, SIDEBAR_PROJECT_GROUPING_OVERRIDES_MAX_COUNT),
  );
}

function patchFieldsMatchServer(
  patch: SidebarLayoutSettingsPatch,
  server: SidebarLayoutSettings,
): boolean {
  if (server.initialized !== (patch.initialized ?? true)) return false;
  if (
    patch.boringSidebarEnabled !== undefined &&
    server.boringSidebarEnabled !== patch.boringSidebarEnabled
  ) {
    return false;
  }
  if (
    patch.projectGroupingMode !== undefined &&
    server.projectGroupingMode !== patch.projectGroupingMode
  ) {
    return false;
  }
  if (patch.projectSortOrder !== undefined && server.projectSortOrder !== patch.projectSortOrder) {
    return false;
  }
  if (
    patch.projectOrder !== undefined &&
    !sameStringArray(normalizeProjectOrderForComparison(patch.projectOrder), server.projectOrder)
  ) {
    return false;
  }
  if (
    patch.replaceProjectGroupingOverrides !== undefined &&
    !sameFlatRecord(
      normalizeOverridesReplacementForComparison(patch.replaceProjectGroupingOverrides),
      server.projectGroupingOverrides,
    )
  ) {
    return false;
  }
  if (patch.projectGroupingOverrides !== undefined) {
    for (const [rawKey, value] of Object.entries(patch.projectGroupingOverrides)) {
      const key = rawKey.trim();
      if (!key) continue;
      if (value === null) {
        if (Object.hasOwn(server.projectGroupingOverrides, key)) return false;
      } else if (server.projectGroupingOverrides[key] !== value) {
        return false;
      }
    }
  }
  if (patch.collapsedSections !== undefined) {
    for (const [rawKey, collapsed] of Object.entries(patch.collapsedSections)) {
      const key = rawKey.trim();
      if (!key) continue;
      if ((server.collapsedSections[key] === true) !== (collapsed === true)) return false;
    }
  }
  if (patch.collapsedProjects !== undefined) {
    for (const [rawKey, collapsed] of Object.entries(patch.collapsedProjects)) {
      const key = rawKey.trim();
      if (!key) continue;
      if ((server.collapsedProjects[key] === true) !== (collapsed === true)) return false;
    }
  }
  return true;
}

/**
 * Returns true if any field touched by `patch` changed in `server` relative to `reference`
 * to a third value distinct from what `patch` intended (indicating a remote overwrite).
 */
function touchedFieldOverwrittenRemotely(
  patch: SidebarLayoutSettingsPatch,
  reference: SidebarLayoutSettings | null,
  server: SidebarLayoutSettings,
): boolean {
  if (reference === null) return false;
  if (
    patch.boringSidebarEnabled !== undefined &&
    server.boringSidebarEnabled !== reference.boringSidebarEnabled &&
    server.boringSidebarEnabled !== patch.boringSidebarEnabled
  ) {
    return true;
  }
  if (
    patch.projectGroupingMode !== undefined &&
    server.projectGroupingMode !== reference.projectGroupingMode &&
    server.projectGroupingMode !== patch.projectGroupingMode
  ) {
    return true;
  }
  if (
    patch.projectSortOrder !== undefined &&
    server.projectSortOrder !== reference.projectSortOrder &&
    server.projectSortOrder !== patch.projectSortOrder
  ) {
    return true;
  }
  if (patch.projectOrder !== undefined) {
    const expectedOrder = normalizeProjectOrderForComparison(patch.projectOrder);
    if (
      !sameStringArray(server.projectOrder, reference.projectOrder) &&
      !sameStringArray(server.projectOrder, expectedOrder)
    ) {
      return true;
    }
  }
  if (patch.replaceProjectGroupingOverrides !== undefined) {
    const expectedOverrides = normalizeOverridesReplacementForComparison(
      patch.replaceProjectGroupingOverrides,
    );
    if (
      !sameFlatRecord(server.projectGroupingOverrides, reference.projectGroupingOverrides) &&
      !sameFlatRecord(server.projectGroupingOverrides, expectedOverrides)
    ) {
      return true;
    }
  }
  if (patch.projectGroupingOverrides !== undefined) {
    for (const [rawKey, value] of Object.entries(patch.projectGroupingOverrides)) {
      const key = rawKey.trim();
      if (!key) continue;
      const serverVal = server.projectGroupingOverrides[key];
      const refVal = reference.projectGroupingOverrides[key];
      const expectedVal = value === null ? undefined : value;
      if (serverVal !== refVal && serverVal !== expectedVal) return true;
    }
  }
  if (patch.collapsedSections !== undefined) {
    for (const [rawKey, value] of Object.entries(patch.collapsedSections)) {
      const key = rawKey.trim();
      if (!key) continue;
      const serverVal = server.collapsedSections[key] === true;
      const refVal = reference.collapsedSections[key] === true;
      const expectedVal = value === true;
      if (serverVal !== refVal && serverVal !== expectedVal) return true;
    }
  }
  if (patch.collapsedProjects !== undefined) {
    for (const [rawKey, value] of Object.entries(patch.collapsedProjects)) {
      const key = rawKey.trim();
      if (!key) continue;
      const serverVal = server.collapsedProjects[key] === true;
      const refVal = reference.collapsedProjects[key] === true;
      const expectedVal = value === true;
      if (serverVal !== refVal && serverVal !== expectedVal) return true;
    }
  }
  return false;
}

function isSettledEntryResolved(
  entry: PendingSidebarLayoutMutation,
  serverLayout: SidebarLayoutSettings,
  ownPatchTimestamps: ReadonlySet<string>,
): boolean {
  const reference = entry.baseServer ?? entry.settledAtServer;
  const patchUpdatedAt = entry.patch.updatedAt ?? "";
  if (patchUpdatedAt.length > 0) {
    if (
      serverLayout.updatedAt.length > 0 &&
      compareLayoutTimestamps(serverLayout.updatedAt, patchUpdatedAt) >= 0
    ) {
      return true;
    }
    if (serverLayout.updatedAt.length > 0 && ownPatchTimestamps.has(serverLayout.updatedAt)) {
      return false;
    }
    return touchedFieldOverwrittenRemotely(entry.patch, reference, serverLayout);
  }
  if (patchFieldsMatchServer(entry.patch, serverLayout)) return true;
  return touchedFieldOverwrittenRemotely(entry.patch, reference, serverLayout);
}

/**
 * Lightweight optimistic patch overlay for `SidebarLayoutSettings` so local toggles, ordering,
 * and debounced collapse edits apply instantaneously without flickering back to stale server state,
 * while removing each settled entry precisely once absorbed or superseded by `serverLayout`.
 */
export function createSidebarLayoutOptimisticOverlay(options?: { readonly timeoutMs?: number }) {
  const timeoutMs = options?.timeoutMs ?? OPTIMISTIC_SYNC_TIMEOUT_MS;
  let nextId = 1;
  let entries: readonly PendingSidebarLayoutMutation[] = [];
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  const listeners = new Set<() => void>();
  const ownPatchTimestamps = new Set<string>();

  const recordOwnTimestamp = (timestamp: string | undefined) => {
    if (!timestamp) return;
    ownPatchTimestamps.add(timestamp);
    if (ownPatchTimestamps.size > 64) {
      const oldest = ownPatchTimestamps.values().next().value;
      if (oldest !== undefined) ownPatchTimestamps.delete(oldest);
    }
  };

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const clearEntryTimer = (id: number) => {
    const timer = timers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(id);
    }
  };

  const remove = (id: number) => {
    clearEntryTimer(id);
    const filtered = entries.filter((entry) => entry.id !== id);
    if (filtered.length !== entries.length) {
      entries = filtered;
      emit();
    }
  };

  const begin = (
    patch: SidebarLayoutSettingsPatch,
    beginOptions?: {
      readonly environmentId?: EnvironmentId | null | undefined;
      readonly baseServer?: SidebarLayoutSettings | null | undefined;
    },
  ): number => {
    const id = nextId++;
    recordOwnTimestamp(patch.updatedAt);
    entries = [
      ...entries,
      {
        id,
        environmentId: beginOptions?.environmentId ?? null,
        patch,
        baseServer: beginOptions?.baseServer ?? null,
        settled: false,
        settledAtServer: null,
      },
    ];
    emit();
    return id;
  };

  const settle = (id: number, currentServer: SidebarLayoutSettings) => {
    const index = entries.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    const entry = entries[index]!;
    const settledEntry: PendingSidebarLayoutMutation = {
      ...entry,
      settled: true,
      settledAtServer: currentServer,
    };
    if (isSettledEntryResolved(settledEntry, currentServer, ownPatchTimestamps)) {
      remove(id);
      return;
    }
    entries = entries.map((candidate) => (candidate.id === id ? settledEntry : candidate));
    clearEntryTimer(id);
    timers.set(
      id,
      setTimeout(() => remove(id), timeoutMs),
    );
    emit();
  };

  const onServerUpdate = (
    serverLayout: SidebarLayoutSettings,
    environmentId?: EnvironmentId | null,
  ) => {
    const remaining = entries.filter((entry) => {
      if (!entry.settled) return true;
      if (
        environmentId !== undefined &&
        entry.environmentId !== null &&
        entry.environmentId !== environmentId
      ) {
        return true;
      }
      if (isSettledEntryResolved(entry, serverLayout, ownPatchTimestamps)) {
        clearEntryTimer(entry.id);
        return false;
      }
      return true;
    });
    if (remaining.length !== entries.length) {
      entries = remaining;
      emit();
    }
  };

  const clearForEnvironment = (environmentId: EnvironmentId | null) => {
    const remaining = entries.filter((entry) => {
      if (entry.environmentId === environmentId) {
        clearEntryTimer(entry.id);
        return false;
      }
      return true;
    });
    if (remaining.length !== entries.length) {
      entries = remaining;
      emit();
    }
  };

  const apply = (
    serverLayout: SidebarLayoutSettings | null | undefined,
    environmentId?: EnvironmentId | null,
  ): SidebarLayoutSettings => {
    const base = serverLayout ?? DEFAULT_SIDEBAR_LAYOUT_SETTINGS;
    const matching =
      environmentId === undefined
        ? entries
        : entries.filter(
            (entry) => entry.environmentId === null || entry.environmentId === environmentId,
          );
    if (matching.length === 0) return base;
    return matching.reduce((current, entry) => applySidebarLayoutPatch(current, entry.patch), base);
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
    ownPatchTimestamps.clear();
    entries = [];
    emit();
  };

  return {
    begin,
    settle,
    fail: remove,
    onServerUpdate,
    clearForEnvironment,
    apply,
    getEntries,
    subscribe,
    dispose,
  };
}
