import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_MODEL_TIERS_CONFIG,
  type ModelTierCandidate,
  type ModelTierCost,
  type ModelTierDefinition,
  type ModelTierExhaustedPolicy,
  type ModelTierId,
  type ModelTierMap,
  type ModelTiersConfig,
  type ProjectModelTierOverride,
  type ProjectModelTierOverrides,
} from "@t3tools/contracts/modelTiers";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Equal from "effect/Equal";
import { mSource, msg, type M, type Msg } from "gt-i18n";

import type { createSettingsSaveQueue } from "../settingsSaveQueue.ts";

export const ALL_MODEL_TIER_IDS: ReadonlyArray<ModelTierId> = [
  "T1",
  "T2",
  "T3",
  "T4",
  "T5",
  "T6",
  "T7",
  "T8",
  "T9",
];

export const STARTER_MODEL_TIER_IDS: ReadonlyArray<ModelTierId> = ["T1", "T2", "T3"];

export const MODEL_TIER_RESERVE_PERCENT_OPTIONS = [0, 5, 10, 15, 20, 25] as const;

export function modelTierReservePercentChoices(current: number): ReadonlyArray<number> {
  return (MODEL_TIER_RESERVE_PERCENT_OPTIONS as readonly number[]).includes(current)
    ? MODEL_TIER_RESERVE_PERCENT_OPTIONS
    : [...MODEL_TIER_RESERVE_PERCENT_OPTIONS, current].sort((a, b) => a - b);
}

export const MODEL_TIER_COST_OPTIONS: ReadonlyArray<ModelTierCost> = ["low", "medium", "high"];

export const modelTierCopy = {
  sectionTitle: msg("Model capability tiers"),
  enableTitle: msg("Enable model capability tiers"),
  enableDescription: msg(
    "Group models into ordered capability tiers (T1–T9). Within a tier, dispatch automatically falls through to the next candidate when quota runs out.",
  ),
  addTier: msg("Add tier"),
  removeTier: msg("Remove tier"),
  addCandidate: msg("Add model"),
  noCandidates: msg("No models assigned to this tier yet."),
  noConfiguredTiers: msg(
    "No model tiers configured yet. Turn on tiers in All projects to define your global T1–T9 lineup.",
  ),
  tierNameLabel: msg("Tier name"),
  tierScenarioLabel: msg("Usage scenario"),
  tierNamePlaceholder: msg("e.g. Specialist"),
  tierScenarioPlaceholder: msg("Describe which tasks belong in this tier"),
  onExhaustedLabel: msg("When tier is exhausted"),
  onExhaustedAsk: msg("Ask before downgrading"),
  onExhaustedDowngrade: msg("Downgrade to next tier"),
  minRemainingLabel: msg("Minimum quota reserve"),
  costLow: msg("Low cost"),
  costMedium: msg("Medium cost"),
  costHigh: msg("High cost"),
  moveUp: msg("Move up"),
  moveDown: msg("Move down"),
  removeCandidate: msg("Remove candidate"),
  disableCandidate: msg("Disable candidate"),
  enableCandidate: msg("Enable candidate"),
  inheritedBadge: msg("Inherited"),
  overriddenBadge: msg("Overridden"),
  projectAdditionBadge: msg("Project"),
  restoreInherited: msg("Restore inherited"),
  projectScopeHint: msg(
    "Reorder or mute candidates for this project, or add project-specific fallbacks. Unchanged tiers inherit the environment lineup.",
  ),
  globalOnlyNotice: msg("Select one environment to edit global model tiers."),
  flagshipName: msg("Flagship"),
  flagshipScenario: msg("Complex architecture, deep debugging, and final review"),
  primaryName: msg({ context: "mid-tier model capability tier" })`Primary`,
  primaryScenario: msg("Everyday feature work, code research, and targeted fixes"),
  lightName: msg({ context: "lightweight model capability tier" })`Light`,
  lightScenario: msg("Issues, summaries, formatting, and quick routine tasks"),
  extraTierDefaultName: (id: ModelTierId) => msg`Tier ${{ id }}`,
  costLabel: (cost: ModelTierCost): string | Msg =>
    cost === "low" ? msg("Low cost") : cost === "high" ? msg("High cost") : msg("Medium cost"),
  exhaustedPolicyLabel: (policy: ModelTierExhaustedPolicy): string | Msg =>
    policy === "downgrade" ? msg("Downgrade to next tier") : msg("Ask before downgrading"),
} as const;

export interface EditableModelTierEntry {
  readonly id: ModelTierId;
  readonly tier: ModelTierDefinition;
}

export function createStarterModelTierMap(resolve: M = mSource): ModelTierMap {
  return {
    T1: {
      name: resolve(modelTierCopy.flagshipName),
      scenario: resolve(modelTierCopy.flagshipScenario),
      candidates: [],
      minRemainingPercent: 10,
      onExhausted: "ask",
    },
    T2: {
      name: resolve(modelTierCopy.primaryName),
      scenario: resolve(modelTierCopy.primaryScenario),
      candidates: [],
      minRemainingPercent: 10,
      onExhausted: "downgrade",
    },
    T3: {
      name: resolve(modelTierCopy.lightName),
      scenario: resolve(modelTierCopy.lightScenario),
      candidates: [],
      minRemainingPercent: 5,
      onExhausted: "ask",
    },
  };
}

export function listEditableModelTiers(
  config: Pick<ModelTiersConfig, "tiers">,
): ReadonlyArray<EditableModelTierEntry> {
  const result: EditableModelTierEntry[] = [];
  for (const id of ALL_MODEL_TIER_IDS) {
    const tier = config.tiers[id];
    if (tier !== undefined) result.push({ id, tier });
  }
  return result;
}

export function nextAvailableModelTierId(
  config: Pick<ModelTiersConfig, "tiers">,
): ModelTierId | null {
  for (const id of ALL_MODEL_TIER_IDS) {
    if (config.tiers[id] === undefined) return id;
  }
  return null;
}

function nextModelTierVersion(config: ModelTiersConfig): number {
  return Math.max(0, config.version) + 1;
}

export function setModelTiersEnabled(
  config: ModelTiersConfig,
  enabled: boolean,
  resolve: M = mSource,
): ModelTiersConfig {
  const hasTiers = listEditableModelTiers(config).length > 0;
  return {
    ...config,
    enabled,
    version: nextModelTierVersion(config),
    tiers: enabled && !hasTiers ? createStarterModelTierMap(resolve) : config.tiers,
  };
}

export function addModelTierDefinition(
  config: ModelTiersConfig,
  id: ModelTierId,
  resolve: M = mSource,
): ModelTiersConfig {
  if (config.tiers[id] !== undefined) return config;
  const starter = createStarterModelTierMap(resolve)[id];
  const definition: ModelTierDefinition = starter ?? {
    name: resolve(modelTierCopy.extraTierDefaultName(id)),
    scenario: "",
    candidates: [],
    minRemainingPercent: 10,
    onExhausted: "ask",
  };
  return {
    ...config,
    version: nextModelTierVersion(config),
    tiers: {
      ...config.tiers,
      [id]: definition,
    },
  };
}

export function removeModelTierDefinition(
  config: ModelTiersConfig,
  id: ModelTierId,
): ModelTiersConfig {
  if (config.tiers[id] === undefined) return config;
  const nextTiers: Record<string, ModelTierDefinition> = { ...config.tiers };
  delete nextTiers[id];
  return {
    ...config,
    version: nextModelTierVersion(config),
    tiers: nextTiers as ModelTierMap,
  };
}

export function updateModelTierDefinition(
  config: ModelTiersConfig,
  id: ModelTierId,
  patch: Partial<
    Pick<
      ModelTierDefinition,
      "name" | "scenario" | "minRemainingPercent" | "onExhausted" | "ranking"
    >
  >,
): ModelTiersConfig {
  const current = config.tiers[id];
  if (current === undefined) return config;
  const trimmedName = patch.name !== undefined ? patch.name.trim() : current.name;
  if (trimmedName.length === 0) return config;
  const nextTier: ModelTierDefinition = {
    ...current,
    ...patch,
    name: trimmedName,
  };
  if (Equal.equals(current, nextTier)) return config;
  return {
    ...config,
    version: nextModelTierVersion(config),
    tiers: {
      ...config.tiers,
      [id]: nextTier,
    },
  };
}

function candidateSlug(selection: ModelSelection): string {
  const optionsPart =
    selection.options && selection.options.length > 0
      ? `-${selection.options.map((entry) => `${entry.id}-${String(entry.value)}`).join("-")}`
      : "";
  const raw = `${selection.instanceId}-${selection.model}${optionsPart}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return raw.slice(0, 48) || "candidate";
}

export function createUniqueTierCandidateId(
  existingIds: ReadonlySet<string>,
  selection: ModelSelection,
  prefix = "",
): string {
  const base = `${prefix}${candidateSlug(selection)}`;
  if (!existingIds.has(base)) return base;
  let suffix = 2;
  while (existingIds.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

export function sameModelSelection(left: ModelSelection, right: ModelSelection): boolean {
  return (
    left.instanceId === right.instanceId &&
    left.model === right.model &&
    Equal.equals(left.options ?? [], right.options ?? [])
  );
}

export function addModelTierCandidate(
  config: ModelTiersConfig,
  tierId: ModelTierId,
  selection: ModelSelection,
  cost: ModelTierCost = "medium",
): ModelTiersConfig {
  const current = config.tiers[tierId];
  if (current === undefined) return config;
  if (current.candidates.some((entry) => sameModelSelection(entry.selection, selection))) {
    return config;
  }
  const existingIds = new Set(current.candidates.map((entry) => entry.id));
  const candidate: ModelTierCandidate = {
    id: createUniqueTierCandidateId(existingIds, selection),
    selection,
    cost,
  };
  return {
    ...config,
    version: nextModelTierVersion(config),
    tiers: {
      ...config.tiers,
      [tierId]: {
        ...current,
        candidates: [...current.candidates, candidate],
      },
    },
  };
}

export function removeModelTierCandidate(
  config: ModelTiersConfig,
  tierId: ModelTierId,
  candidateId: string,
): ModelTiersConfig {
  const current = config.tiers[tierId];
  if (current === undefined) return config;
  const nextCandidates = current.candidates.filter((entry) => entry.id !== candidateId);
  if (nextCandidates.length === current.candidates.length) return config;
  return {
    ...config,
    version: nextModelTierVersion(config),
    tiers: {
      ...config.tiers,
      [tierId]: {
        ...current,
        candidates: nextCandidates,
      },
    },
  };
}

export function moveModelTierCandidate(
  config: ModelTiersConfig,
  tierId: ModelTierId,
  candidateId: string,
  direction: "up" | "down",
): ModelTiersConfig {
  const current = config.tiers[tierId];
  if (current === undefined) return config;
  const index = current.candidates.findIndex((entry) => entry.id === candidateId);
  if (index < 0) return config;
  const targetIndex = direction === "up" ? index - 1 : index + 1;
  if (targetIndex < 0 || targetIndex >= current.candidates.length) return config;
  const nextCandidates = [...current.candidates];
  const [moved] = nextCandidates.splice(index, 1);
  if (!moved) return config;
  nextCandidates.splice(targetIndex, 0, moved);
  return {
    ...config,
    version: nextModelTierVersion(config),
    tiers: {
      ...config.tiers,
      [tierId]: {
        ...current,
        candidates: nextCandidates,
      },
    },
  };
}

export function updateModelTierCandidate(
  config: ModelTiersConfig,
  tierId: ModelTierId,
  candidateId: string,
  patch: Partial<Pick<ModelTierCandidate, "cost" | "enabled">>,
): ModelTiersConfig {
  const current = config.tiers[tierId];
  if (current === undefined) return config;
  let changed = false;
  const nextCandidates = current.candidates.map((entry) => {
    if (entry.id !== candidateId) return entry;
    const nextEntry: ModelTierCandidate = { ...entry, ...patch };
    if (patch.enabled === true) {
      const { enabled: _removed, ...rest } = nextEntry;
      if (!Equal.equals(entry, rest)) changed = true;
      return rest;
    }
    if (!Equal.equals(entry, nextEntry)) changed = true;
    return nextEntry;
  });
  if (!changed) return config;
  return {
    ...config,
    version: nextModelTierVersion(config),
    tiers: {
      ...config.tiers,
      [tierId]: {
        ...current,
        candidates: nextCandidates,
      },
    },
  };
}

export interface ResolvedProjectTierCandidate {
  readonly candidate: ModelTierCandidate;
  readonly isAddition: boolean;
  readonly globallyDisabled: boolean;
  readonly projectDisabled: boolean;
  readonly effectiveEnabled: boolean;
}

export function isProjectTierOverrideActive(
  override: ProjectModelTierOverride | undefined,
): boolean {
  if (override === undefined) return false;
  return (
    (override.order !== undefined && override.order.length > 0) ||
    (override.disabled !== undefined && override.disabled.length > 0) ||
    (override.additions !== undefined && override.additions.length > 0)
  );
}

export function countProjectModelTierOverrides(
  overrides: ProjectModelTierOverrides | undefined,
): number {
  if (overrides === undefined) return 0;
  let count = 0;
  for (const id of ALL_MODEL_TIER_IDS) {
    if (isProjectTierOverrideActive(overrides[id])) count += 1;
  }
  return count;
}

/** Matches server `rankTier` ordering: project-pinned `order` IDs first, then remaining pool in declaration order. */
export function resolveProjectTierCandidates(
  tier: ModelTierDefinition,
  override: ProjectModelTierOverride | undefined,
): ReadonlyArray<ResolvedProjectTierCandidate> {
  const additionIds = new Set<string>();
  const pool = new Map<string, ModelTierCandidate>();
  for (const candidate of tier.candidates) {
    pool.set(candidate.id, candidate);
  }
  for (const addition of override?.additions ?? []) {
    if (!pool.has(addition.id)) {
      pool.set(addition.id, addition);
      additionIds.add(addition.id);
    }
  }
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const id of override?.order ?? []) {
    if (pool.has(id) && !seen.has(id)) {
      orderedIds.push(id);
      seen.add(id);
    }
  }
  for (const id of pool.keys()) {
    if (!seen.has(id)) {
      orderedIds.push(id);
      seen.add(id);
    }
  }
  const disabledSet = new Set(override?.disabled ?? []);
  return orderedIds.map((id) => {
    const candidate = pool.get(id)!;
    const globallyDisabled = candidate.enabled === false;
    const projectDisabled = disabledSet.has(id);
    return {
      candidate,
      isAddition: additionIds.has(id),
      globallyDisabled,
      projectDisabled,
      effectiveEnabled: !globallyDisabled && !projectDisabled,
    };
  });
}

function normalizeProjectTierOverride(
  tier: ModelTierDefinition,
  draft: ProjectModelTierOverride,
): ProjectModelTierOverride | undefined {
  const defaultIds = [
    ...tier.candidates.map((entry) => entry.id),
    ...(draft.additions ?? []).map((entry) => entry.id),
  ];
  const validIds = new Set(defaultIds);
  const additions = (draft.additions ?? []).filter(
    (entry) => !tier.candidates.some((globalEntry) => globalEntry.id === entry.id),
  );
  const disabled = [...new Set((draft.disabled ?? []).filter((id) => validIds.has(id)))];
  const order = draft.order
    ? [...new Set(draft.order.filter((id) => validIds.has(id)))]
    : undefined;
  const orderMatchesDefault =
    order === undefined ||
    (order.length === defaultIds.length && order.every((id, index) => id === defaultIds[index]));

  const normalized: ProjectModelTierOverride = {
    ...(orderMatchesDefault || !order || order.length === 0 ? {} : { order }),
    ...(disabled.length === 0 ? {} : { disabled }),
    ...(additions.length === 0 ? {} : { additions }),
  };
  return isProjectTierOverrideActive(normalized) ? normalized : undefined;
}

function withProjectTierOverride(
  overrides: ProjectModelTierOverrides | undefined,
  tierId: ModelTierId,
  nextOverride: ProjectModelTierOverride | undefined,
): ProjectModelTierOverrides {
  const next: Record<string, ProjectModelTierOverride> = { ...overrides };
  if (nextOverride === undefined) {
    delete next[tierId];
  } else {
    next[tierId] = nextOverride;
  }
  return next as ProjectModelTierOverrides;
}

export function moveProjectTierCandidate(
  tier: ModelTierDefinition,
  overrides: ProjectModelTierOverrides | undefined,
  tierId: ModelTierId,
  candidateId: string,
  direction: "up" | "down",
): ProjectModelTierOverrides {
  const current = overrides?.[tierId];
  const resolved = resolveProjectTierCandidates(tier, current);
  const ids = resolved.map((entry) => entry.candidate.id);
  const index = ids.indexOf(candidateId);
  if (index < 0) return overrides ?? {};
  const targetIndex = direction === "up" ? index - 1 : index + 1;
  if (targetIndex < 0 || targetIndex >= ids.length) return overrides ?? {};
  const nextOrder = [...ids];
  const [moved] = nextOrder.splice(index, 1);
  if (!moved) return overrides ?? {};
  nextOrder.splice(targetIndex, 0, moved);
  return withProjectTierOverride(
    overrides,
    tierId,
    normalizeProjectTierOverride(tier, { ...current, order: nextOrder }),
  );
}

export function toggleProjectTierCandidateDisabled(
  tier: ModelTierDefinition,
  overrides: ProjectModelTierOverrides | undefined,
  tierId: ModelTierId,
  candidateId: string,
): ProjectModelTierOverrides {
  const current = overrides?.[tierId];
  const disabled = new Set(current?.disabled ?? []);
  if (disabled.has(candidateId)) disabled.delete(candidateId);
  else disabled.add(candidateId);
  return withProjectTierOverride(
    overrides,
    tierId,
    normalizeProjectTierOverride(tier, { ...current, disabled: [...disabled] }),
  );
}

export function addProjectTierCandidate(
  tier: ModelTierDefinition,
  overrides: ProjectModelTierOverrides | undefined,
  tierId: ModelTierId,
  selection: ModelSelection,
  cost: ModelTierCost = "medium",
): ProjectModelTierOverrides {
  const current = overrides?.[tierId];
  const resolved = resolveProjectTierCandidates(tier, current);
  if (resolved.some((entry) => sameModelSelection(entry.candidate.selection, selection))) {
    return overrides ?? {};
  }
  const existingIds = new Set(resolved.map((entry) => entry.candidate.id));
  const candidate: ModelTierCandidate = {
    id: createUniqueTierCandidateId(existingIds, selection, "proj-"),
    selection,
    cost,
  };
  const nextAdditions = [...(current?.additions ?? []), candidate];
  const nextOrder = current?.order ? [...current.order, candidate.id] : undefined;
  return withProjectTierOverride(
    overrides,
    tierId,
    normalizeProjectTierOverride(tier, {
      ...current,
      additions: nextAdditions,
      ...(nextOrder ? { order: nextOrder } : {}),
    }),
  );
}

export function removeProjectTierAddition(
  tier: ModelTierDefinition,
  overrides: ProjectModelTierOverrides | undefined,
  tierId: ModelTierId,
  candidateId: string,
): ProjectModelTierOverrides {
  const current = overrides?.[tierId];
  if (!current?.additions?.some((entry) => entry.id === candidateId)) return overrides ?? {};
  const nextAdditions = current.additions.filter((entry) => entry.id !== candidateId);
  const nextOrder = current.order?.filter((id) => id !== candidateId);
  const nextDisabled = current.disabled?.filter((id) => id !== candidateId);
  return withProjectTierOverride(
    overrides,
    tierId,
    normalizeProjectTierOverride(tier, {
      ...current,
      additions: nextAdditions,
      ...(nextOrder ? { order: nextOrder } : {}),
      ...(nextDisabled ? { disabled: nextDisabled } : {}),
    }),
  );
}

export function clearProjectTierOverride(
  overrides: ProjectModelTierOverrides | undefined,
  tierId: ModelTierId,
): ProjectModelTierOverrides {
  return withProjectTierOverride(overrides, tierId, undefined);
}

export function toggleModelTierCandidateEnabled(
  config: ModelTiersConfig,
  tierId: ModelTierId,
  candidateId: string,
): ModelTiersConfig {
  const candidate = config.tiers[tierId]?.candidates.find((entry) => entry.id === candidateId);
  if (candidate === undefined) return config;
  return updateModelTierCandidate(config, tierId, candidateId, {
    enabled: candidate.enabled === false,
  });
}

export type SettingsSaveQueuer = ReturnType<typeof createSettingsSaveQueue>;

export interface ModelTierCommitResult<Value> {
  readonly ok: boolean;
  readonly value: Value | null;
}

/**
 * Serializes global model tier mutations through a per-environment save queue so rapid taps
 * apply transforms against the latest committed config and increment `version` monotonically.
 */
export async function commitQueuedGlobalModelTiers(input: {
  readonly environmentId: EnvironmentId;
  readonly fallbackSettings: ServerSettings;
  readonly queue: SettingsSaveQueuer;
  readonly transform: (current: ModelTiersConfig) => ModelTiersConfig;
  readonly persist: (
    patch: ServerSettingsPatch,
  ) => Promise<{ readonly _tag: string; readonly value?: ServerSettings }>;
}): Promise<ModelTierCommitResult<ModelTiersConfig>> {
  let baseForSave: ServerSettings = input.fallbackSettings;
  let computed: ModelTiersConfig | null = null;
  let changed = false;
  const result = await input.queue(
    input.environmentId,
    (latest) => {
      const base = latest ?? input.fallbackSettings;
      baseForSave = base;
      const current = base.modelTiers ?? DEFAULT_MODEL_TIERS_CONFIG;
      const next = input.transform(current);
      computed = next;
      changed = !Equal.equals(current, next);
      return changed ? { modelTiers: next } : {};
    },
    async (patch) => {
      if (!changed) {
        return { _tag: "Success", value: baseForSave };
      }
      const persisted = await input.persist(patch);
      if (persisted._tag === "Success" && persisted.value === undefined) {
        return { ...persisted, value: applyServerSettingsPatch(baseForSave, patch) };
      }
      return persisted;
    },
  );
  return {
    ok: result._tag === "Success",
    value:
      result._tag === "Success"
        ? (result.value?.modelTiers ?? computed)
        : (baseForSave.modelTiers ?? DEFAULT_MODEL_TIERS_CONFIG),
  };
}

/**
 * Serializes per-project model tier override mutations through a per-environment save queue so
 * rapid reorders, toggles, or additions never overwrite sibling edits or stale project entries.
 */
export async function commitQueuedProjectModelTierOverrides(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly fallbackSettings: ServerSettings;
  readonly queue: SettingsSaveQueuer;
  readonly transform: (
    tiers: ModelTiersConfig,
    currentOverrides: ProjectModelTierOverrides,
  ) => ProjectModelTierOverrides;
  readonly persist: (
    patch: ServerSettingsPatch,
  ) => Promise<{ readonly _tag: string; readonly value?: ServerSettings }>;
}): Promise<ModelTierCommitResult<ProjectModelTierOverrides>> {
  let baseForSave: ServerSettings = input.fallbackSettings;
  let computed: ProjectModelTierOverrides | null = null;
  let changed = false;
  const result = await input.queue(
    input.environmentId,
    (latest) => {
      const base = latest ?? input.fallbackSettings;
      baseForSave = base;
      const currentEntry = base.projectSettingsOverrides[input.projectId];
      const currentOverrides = currentEntry?.modelTierOverrides ?? {};
      const nextOverrides = input.transform(
        base.modelTiers ?? DEFAULT_MODEL_TIERS_CONFIG,
        currentOverrides,
      );
      computed = nextOverrides;
      changed = !Equal.equals(currentOverrides, nextOverrides);
      if (!changed) return {};
      return {
        projectSettingsOverrides: {
          [input.projectId]: {
            ...currentEntry,
            modelTierOverrides: nextOverrides,
          },
        },
      };
    },
    async (patch) => {
      if (!changed) {
        return { _tag: "Success", value: baseForSave };
      }
      const persisted = await input.persist(patch);
      if (persisted._tag === "Success" && persisted.value === undefined) {
        return { ...persisted, value: applyServerSettingsPatch(baseForSave, patch) };
      }
      return persisted;
    },
  );
  return {
    ok: result._tag === "Success",
    value:
      result._tag === "Success"
        ? (result.value?.projectSettingsOverrides[input.projectId]?.modelTierOverrides ??
          (changed
            ? computed
            : (baseForSave.projectSettingsOverrides[input.projectId]?.modelTierOverrides ?? {})))
        : (baseForSave.projectSettingsOverrides[input.projectId]?.modelTierOverrides ?? {}),
  };
}

export function resolveModelTiersLocks(input: {
  readonly singleEnvironment: boolean;
  readonly projectId: ProjectId | null;
  readonly canWriteGlobal: boolean;
  readonly canWriteProject?: boolean;
  readonly pending?: boolean;
  readonly managedPolicy: ManagedPolicySummary | undefined;
}): {
  readonly globalTiersLocked: boolean;
  readonly projectOverridesLocked: boolean;
} {
  const managedLocked = isManagedSettingPath(input.managedPolicy, "modelTiers");
  const pending = input.pending === true;
  return {
    globalTiersLocked:
      !input.singleEnvironment || !input.canWriteGlobal || pending || managedLocked,
    projectOverridesLocked:
      !input.singleEnvironment ||
      input.projectId === null ||
      !input.canWriteGlobal ||
      input.canWriteProject === false ||
      pending ||
      managedLocked,
  };
}

export function formatSelectionOptionsSummary(selection: ModelSelection): string | null {
  if (!selection.options || selection.options.length === 0) return null;
  const parts = selection.options
    .filter((entry) => entry.value !== false && entry.value !== "")
    .map((entry) => (typeof entry.value === "boolean" ? entry.id : String(entry.value)));
  return parts.length > 0 ? parts.join(" · ") : null;
}
