import type { McpServerName, McpServerProjectOverride } from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { coordinatorProfileId } from "@t3tools/contracts/coordinatorProfiles";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
} from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import {
  isProviderAvailable,
  isProviderCheckoutInvestigationCapable,
  isProviderTextGenerationCapable,
  type ServerProvider,
} from "@t3tools/contracts/server";
import {
  type ModelPreferences,
  type IdleCompactionMode,
  type ProjectCoordinatorBinding,
  type ProjectScopedServerSettingKey,
  type ServerSettingsPatch,
  type SidebarLayoutSettings,
  type SidebarLayoutSettingsPatch,
  SIDEBAR_COLLAPSED_ITEMS_MAX_COUNT,
  SIDEBAR_PROJECT_GROUPING_OVERRIDES_MAX_COUNT,
  SIDEBAR_PROJECT_ORDER_MAX_COUNT,
  codexMcpToolApprovalKey,
  globalIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveTextGenerationSelectionEnabled,
  textGeneratorForSelection,
  ProjectSettingsOverrides,
  ServerSettings,
  withIdleCompaction,
} from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { deepMerge } from "./Struct.ts";
import { fromLenientJson } from "./schemaJson.ts";
import { createModelSelection, readCustomModelEntries } from "./model.ts";
import {
  getBackgroundActivityBaseProfile,
  normalizeBackgroundActivitySettings,
  normalizeServerBackgroundActivitySettings,
  resolveBackgroundActivitySettings,
} from "./backgroundActivitySettings.ts";

// Only observability: a value the server migrates on load elsewhere in the file must not drop it.
const ServerObservabilitySettingsJson = fromLenientJson(
  Schema.Struct({ observability: ServerSettings.fields.observability }),
);
const decodeServerObservabilitySettingsJson = Schema.decodeUnknownOption(
  ServerObservabilitySettingsJson,
);

export function isModelSelectionProviderEnabled(
  settings: ServerSettings,
  selection: ModelSelection,
): boolean {
  return resolveTextGenerationSelectionEnabled(settings, null, selection.instanceId);
}

const TEXT_GENERATION_FALLBACK_DRIVERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "muse",
  "pi",
  "opencode",
  "githubCopilot",
  "antigravity",
].map((driver) => ProviderDriverKind.make(driver));

/** Configured instances come after every default instance, so they only win when no default qualifies. */
export function fallbackTextGenerationModelSelection(
  providerInstances: ServerSettings["providerInstances"],
  isEnabled: (instanceId: ProviderInstanceId, driver: ProviderDriverKind, model: string) => boolean,
  options?: { readonly defaultModelSelection?: ModelSelection | null },
): ModelSelection | null {
  const threadDefault = options?.defaultModelSelection;
  // The thread default's custom model wins on its instance; the driver default still serves when that model is unusable.
  const selectionsFor = (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => {
    const instance = providerInstances[instanceId];
    if (instance && instance.driver !== driver) return [];
    const config = instance?.config as { customModels?: unknown } | undefined;
    const driverDefault = { instanceId, model: defaultTextGenerationModel(driver) };
    return threadDefault?.instanceId === instanceId &&
      readCustomModelEntries(config?.customModels).some(
        (entry) => entry.slug === threadDefault.model,
      )
      ? [threadDefault, driverDefault]
      : [driverDefault];
  };
  const candidates = [
    ...TEXT_GENERATION_FALLBACK_DRIVERS.map(
      (driver) => [defaultInstanceIdForDriver(driver), driver] as const,
    ),
    ...Object.entries(providerInstances).flatMap(([instanceId, instance]) =>
      TEXT_GENERATION_FALLBACK_DRIVERS.includes(instance.driver)
        ? [[ProviderInstanceId.make(instanceId), instance.driver] as const]
        : [],
    ),
  ];
  for (const [instanceId, driver] of candidates) {
    for (const selection of selectionsFor(instanceId, driver)) {
      if (isEnabled(instanceId, driver, selection.model)) return selection;
    }
  }
  return null;
}

function defaultTextGenerationModel(driver: ProviderDriverKind): string {
  return (
    DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[driver] ??
    DEFAULT_MODEL_BY_PROVIDER[driver] ??
    DEFAULT_TEXT_GENERATION_MODEL
  );
}

/** A text generator, or a provider whose snapshot can generate text; no snapshots trusts settings. */
function isTextGenerationTargetUsable(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  instanceId: ProviderInstanceId,
): boolean {
  if (providers === undefined || textGeneratorForSelection(settings, instanceId) !== undefined) {
    return true;
  }
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  return (
    provider?.enabled === true &&
    isProviderAvailable(provider) &&
    isProviderTextGenerationCapable(provider)
  );
}

export function resolveSourceControlWriterModelSelection(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  projectId: ProjectId | null,
): ModelSelection {
  const selection = settings.sourceControlWriterModelSelection;
  return selection &&
    resolveTextGenerationSelectionEnabled(settings, projectId, selection.instanceId) &&
    isTextGenerationTargetUsable(settings, providers, selection.instanceId)
    ? selection
    : settings.textGenerationModelSelection;
}

function isReviewGuideTargetUsable(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  instanceId: ProviderInstanceId,
): boolean {
  const provider = providers?.find((candidate) => candidate.instanceId === instanceId);
  return (
    isTextGenerationTargetUsable(settings, providers, instanceId) &&
    (provider === undefined || isProviderCheckoutInvestigationCapable(provider))
  );
}

export function resolveReviewGuideModelSelection(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  projectId: ProjectId | null,
): ModelSelection {
  const selection = settings.reviewGuideModelSelection;
  // Text generators and non-investigating agents cannot investigate a checkout read-only.
  return selection &&
    textGeneratorForSelection(settings, selection.instanceId) === undefined &&
    resolveProjectProviderInstanceEnabled(settings, projectId, selection.instanceId) &&
    isReviewGuideTargetUsable(settings, providers, selection.instanceId)
    ? selection
    : resolveSourceControlWriterModelSelection(settings, providers, projectId);
}

/** Transcript cleanup follows the text generation model unless its own usable model is set. */
export function resolveSpeechPostProcessingModelSelection(
  settings: ServerSettings,
  providers?: ReadonlyArray<ServerProvider>,
): ModelSelection {
  const selection = settings.speechPostProcessingModelSelection;
  return selection &&
    isModelSelectionProviderEnabled(settings, selection) &&
    isTextGenerationTargetUsable(settings, providers, selection.instanceId)
    ? selection
    : settings.textGenerationModelSelection;
}

export interface PersistedServerObservabilitySettings {
  readonly otlpTracesUrl: string | undefined;
  readonly otlpMetricsUrl: string | undefined;
  readonly otlpLogsUrl: string | undefined;
}

function normalizePersistedServerSettingString(
  value: string | null | undefined,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function extractPersistedServerObservabilitySettings(input: {
  readonly observability?: {
    readonly otlpTracesUrl?: string;
    readonly otlpMetricsUrl?: string;
    readonly otlpLogsUrl?: string;
  };
}): PersistedServerObservabilitySettings {
  return {
    otlpTracesUrl: normalizePersistedServerSettingString(input.observability?.otlpTracesUrl),
    otlpMetricsUrl: normalizePersistedServerSettingString(input.observability?.otlpMetricsUrl),
    otlpLogsUrl: normalizePersistedServerSettingString(input.observability?.otlpLogsUrl),
  };
}

export function parsePersistedServerObservabilitySettings(
  raw: string,
): PersistedServerObservabilitySettings {
  const decoded = decodeServerObservabilitySettingsJson(raw);
  if (Option.isSome(decoded)) {
    return extractPersistedServerObservabilitySettings(decoded.value);
  }
  return { otlpTracesUrl: undefined, otlpMetricsUrl: undefined, otlpLogsUrl: undefined };
}

function shouldReplaceTextGenerationModelSelection(
  patch: ServerSettingsPatch["textGenerationModelSelection"] | undefined,
): boolean {
  return Boolean(patch && (patch.instanceId !== undefined || patch.model !== undefined));
}

function mergeModelSelectionOptionsById(input: {
  current: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
  patch: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
}): Array<{ id: string; value: string | boolean }> | undefined {
  if (input.patch === undefined) {
    return input.current ? [...input.current] : undefined;
  }
  if (input.patch.length === 0) {
    return undefined;
  }

  const merged = new Map((input.current ?? []).map((selection) => [selection.id, selection.value]));
  for (const selection of input.patch) {
    merged.set(selection.id, selection.value);
  }
  return [...merged.entries()].map(([id, value]) => ({ id, value }));
}

function mergeSettingsEntries<Value>(
  current: Readonly<Record<string, Value>>,
  patch: Readonly<Record<string, Value | null>>,
): Record<string, Value> {
  const next = new Map(Object.entries(current));
  for (const [id, config] of Object.entries(patch)) {
    if (config === null) {
      next.delete(id);
    } else {
      next.set(id, config);
    }
  }
  return Object.fromEntries(next);
}

// Secret persistence keys tokens by trimmed, lowercased host, so merge on the same key.
const byHost = (tokens: unknown) =>
  Object.fromEntries(
    Object.entries(Predicate.isObject(tokens) ? tokens : {}).map(([host, token]) => [
      host.trim().toLowerCase(),
      token,
    ]),
  );

const knownProjectOverrideKeys = new Set(Object.keys(ProjectSettingsOverrides.fields));

function pickOverrideKeys(entry: ProjectSettingsOverrides | undefined, known: boolean) {
  return Object.fromEntries(
    Object.entries<unknown>(entry ?? {}).filter(
      ([key]) => knownProjectOverrideKeys.has(key) === known,
    ),
  );
}

// Older clients omit providerInstances, activeCoordinator, and modelTierOverrides during whole-entry
// replacement; preserve them to avoid wiping overrides or persisted Coordinator bindings.
function mergeProjectSettingsOverridesPatch(
  current: Readonly<Record<string, ProjectSettingsOverrides>>,
  patch: Readonly<Record<string, ProjectSettingsOverrides | null>>,
): Record<string, ProjectSettingsOverrides> {
  const next = new Map(Object.entries(current));
  for (const [projectId, entry] of Object.entries(patch)) {
    if (entry === null) {
      next.delete(projectId);
      continue;
    }
    const storedProviderInstances = current[projectId]?.providerInstances;
    const storedActiveCoordinator = current[projectId]?.activeCoordinator;
    const storedModelTierOverrides = current[projectId]?.modelTierOverrides;
    const merged: Record<string, unknown> = {
      // Preserve downgraded storage, but reject new unknown writes so clients can detect unsupported settings.
      ...pickOverrideKeys(current[projectId], false),
      ...pickOverrideKeys(entry, true),
      ...(Object.hasOwn(entry, "providerInstances") || storedProviderInstances === undefined
        ? {}
        : { providerInstances: storedProviderInstances }),
      ...(Object.hasOwn(entry, "activeCoordinator") || storedActiveCoordinator === undefined
        ? {}
        : { activeCoordinator: storedActiveCoordinator }),
      ...(Object.hasOwn(entry, "modelTierOverrides") || storedModelTierOverrides === undefined
        ? {}
        : { modelTierOverrides: storedModelTierOverrides }),
    };
    if (Object.hasOwn(entry, "activeCoordinator") && entry.activeCoordinator === undefined) {
      delete merged.activeCoordinator;
    }
    if (
      Object.hasOwn(entry, "modelTierOverrides") &&
      (entry.modelTierOverrides === undefined || Object.keys(entry.modelTierOverrides).length === 0)
    ) {
      delete merged.modelTierOverrides;
    }
    next.set(projectId, merged as ProjectSettingsOverrides);
  }
  return Object.fromEntries(next);
}

export function deriveLegacyProjectOverrides(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
): Pick<
  ServerSettings,
  "projectAgentBrowserAccessOverrides" | "projectAutoPullOverrides" | "projectScriptOverrides"
> {
  const projectAgentBrowserAccessOverrides: Record<string, boolean> = {};
  const projectAutoPullOverrides: Record<string, boolean> = {};
  const projectScriptOverrides: Record<string, ServerSettings["defaultProjectScripts"] | null> = {};
  for (const [projectId, entry] of Object.entries(settings.projectSettingsOverrides)) {
    if (entry.enableAgentBrowserAccess !== undefined) {
      projectAgentBrowserAccessOverrides[projectId] = entry.enableAgentBrowserAccess;
    }
    if (entry.defaultAutoPull !== undefined) {
      projectAutoPullOverrides[projectId] = entry.defaultAutoPull;
    }
    if (entry.defaultProjectScripts !== undefined) {
      projectScriptOverrides[projectId] = entry.defaultProjectScripts;
    }
  }
  return { projectAgentBrowserAccessOverrides, projectAutoPullOverrides, projectScriptOverrides };
}

function translateLegacyProjectOverridePatch(
  current: Pick<ServerSettings, "projectSettingsOverrides">,
  patch: ServerSettingsPatch,
): ServerSettingsPatch {
  const {
    projectAgentBrowserAccessOverrides,
    projectAutoPullOverrides,
    projectScriptOverrides,
    ...rest
  } = patch;
  if (
    projectAgentBrowserAccessOverrides === undefined &&
    projectAutoPullOverrides === undefined &&
    projectScriptOverrides === undefined
  ) {
    return patch;
  }
  const currentEntries: Readonly<Record<string, ProjectSettingsOverrides>> =
    current.projectSettingsOverrides;
  const entries = new Map<string, ProjectSettingsOverrides | null>(
    Object.entries(rest.projectSettingsOverrides ?? {}),
  );
  // Canonical entries outrank legacy maps, including deliberately omitted keys.
  const canonicalProjectIds = new Set(Object.keys(rest.projectSettingsOverrides ?? {}));
  const applyKey = <K extends ProjectScopedServerSettingKey>(
    map: Readonly<Record<string, ProjectSettingsOverrides[K] | null>> | undefined,
    key: K,
  ) => {
    if (map === undefined) return;
    for (const [projectId, value] of Object.entries(map)) {
      if (canonicalProjectIds.has(projectId)) continue;
      const entry: ProjectSettingsOverrides = {
        ...(entries.get(projectId) ?? currentEntries[projectId]),
      };
      if (value === null || value === undefined) {
        delete entry[key];
      } else {
        entry[key] = value;
      }
      entries.set(projectId, Object.keys(entry).length === 0 ? null : entry);
    }
  };
  applyKey(projectAgentBrowserAccessOverrides, "enableAgentBrowserAccess");
  applyKey(projectAutoPullOverrides, "defaultAutoPull");
  applyKey(projectScriptOverrides, "defaultProjectScripts");
  return {
    ...rest,
    projectSettingsOverrides: Object.fromEntries(entries),
  } as ServerSettingsPatch;
}

/**
 * A client from before `idleCompaction` patches the old boolean switch. Turning
 * it off keeps "Never" rather than reverting to the default.
 */
function patchedIdleCompaction(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): IdleCompactionMode {
  if (patch.idleCompaction !== undefined) return patch.idleCompaction;
  const legacy = patch.compactIdleThreads;
  if (legacy === undefined) return globalIdleCompaction(current);
  if (typeof legacy === "string") return legacy;
  if (legacy) return "beforeCacheExpires";
  return globalIdleCompaction(current) === "off" ? "off" : "onReturn";
}

/**
 * `settings` with one server in a project's overrides set, or removed with `null`; the rest is kept.
 * A server saved without a startup choice keeps its stored one, which a policy lock hides from callers.
 */
export function setProjectMcpServer(
  settings: ServerSettings,
  projectId: ProjectId,
  name: McpServerName,
  server: McpServerProjectOverride | null,
): ServerSettings {
  const entry = settings.projectSettingsOverrides[projectId];
  if (server === null && !Object.hasOwn(entry?.mcpServers ?? {}, name)) return settings;
  const { [name]: replaced, ...others } = entry?.mcpServers ?? {};
  const kept =
    server?.transport && server.eager === undefined && replaced?.eager !== undefined
      ? { ...server, eager: replaced.eager }
      : server;
  return {
    ...settings,
    projectSettingsOverrides: {
      ...settings.projectSettingsOverrides,
      [projectId]: {
        ...entry,
        mcpServers: kept === null ? others : { ...others, [name]: kept },
      },
    },
  };
}

/**
 * `settings` with a project's active Coordinator binding set, or cleared with `null`.
 * Leaves all other per-project overrides intact and prunes empty project entries.
 */
export function setProjectCoordinatorBinding(
  settings: ServerSettings,
  projectId: ProjectId,
  binding: ProjectCoordinatorBinding | null,
): ServerSettings {
  const entry = settings.projectSettingsOverrides[projectId];
  if (binding === null) {
    if (entry?.activeCoordinator === undefined) return settings;
    const { activeCoordinator: _removed, ...rest } = entry;
    if (Object.keys(rest).length === 0) {
      const { [projectId]: _dropped, ...otherProjects } = settings.projectSettingsOverrides;
      return { ...settings, projectSettingsOverrides: otherProjects };
    }
    return {
      ...settings,
      projectSettingsOverrides: {
        ...settings.projectSettingsOverrides,
        [projectId]: rest,
      },
    };
  }
  return {
    ...settings,
    projectSettingsOverrides: {
      ...settings.projectSettingsOverrides,
      [projectId]: {
        ...entry,
        activeCoordinator: binding,
      },
    },
  };
}

function setMembership(names: readonly string[], name: string, include: boolean) {
  if (names.includes(name) === include) return names;
  return include ? [...names, name] : names.filter((entry) => entry !== name);
}

function mergeSparseCollapsedMap(
  current: Readonly<Record<string, boolean>>,
  patch: Readonly<Record<string, boolean | null>>,
): Record<string, boolean> {
  const next = new Map<string, boolean>();
  for (const [key, collapsed] of Object.entries(current)) {
    if (key.length > 0 && collapsed === true) next.set(key, true);
  }
  for (const [rawKey, collapsed] of Object.entries(patch)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (collapsed === true) {
      next.set(key, true);
    } else {
      next.delete(key);
    }
  }
  if (next.size <= SIDEBAR_COLLAPSED_ITEMS_MAX_COUNT) {
    return Object.fromEntries(next);
  }
  // Keep the most recently written entries within the schema cap.
  return Object.fromEntries([...next.entries()].slice(-SIDEBAR_COLLAPSED_ITEMS_MAX_COUNT));
}

function mergeBoundedRecord<Value>(
  current: Readonly<Record<string, Value>>,
  patch: Readonly<Record<string, Value | null>>,
  maxCount: number,
): Record<string, Value> {
  const next = new Map(Object.entries(current));
  for (const [rawKey, value] of Object.entries(patch)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (value === null) {
      next.delete(key);
    } else {
      next.set(key, value);
    }
  }
  if (next.size <= maxCount) {
    return Object.fromEntries(next);
  }
  return Object.fromEntries([...next.entries()].slice(-maxCount));
}

export function applySidebarLayoutPatch(
  current: SidebarLayoutSettings,
  patch: SidebarLayoutSettingsPatch,
): SidebarLayoutSettings {
  const nextOverrides =
    patch.replaceProjectGroupingOverrides !== undefined
      ? Object.fromEntries(
          Object.entries(patch.replaceProjectGroupingOverrides)
            .map(([key, value]) => [key.trim(), value] as const)
            .filter(([key]) => key.length > 0)
            .slice(0, SIDEBAR_PROJECT_GROUPING_OVERRIDES_MAX_COUNT),
        )
      : patch.projectGroupingOverrides !== undefined
        ? mergeBoundedRecord(
            current.projectGroupingOverrides,
            patch.projectGroupingOverrides,
            SIDEBAR_PROJECT_GROUPING_OVERRIDES_MAX_COUNT,
          )
        : current.projectGroupingOverrides;

  const nextProjectOrder =
    patch.projectOrder !== undefined
      ? [
          ...new Set(
            patch.projectOrder.map((entry) => entry.trim()).filter((entry) => entry.length > 0),
          ),
        ].slice(0, SIDEBAR_PROJECT_ORDER_MAX_COUNT)
      : current.projectOrder;

  const nextCollapsedSections =
    patch.collapsedSections !== undefined
      ? mergeSparseCollapsedMap(current.collapsedSections, patch.collapsedSections)
      : current.collapsedSections;

  const nextCollapsedProjects =
    patch.collapsedProjects !== undefined
      ? mergeSparseCollapsedMap(current.collapsedProjects, patch.collapsedProjects)
      : current.collapsedProjects;

  return {
    initialized: patch.initialized ?? true,
    updatedAt: patch.updatedAt ?? current.updatedAt,
    boringSidebarEnabled:
      patch.boringSidebarEnabled !== undefined
        ? patch.boringSidebarEnabled
        : current.boringSidebarEnabled,
    projectGroupingMode:
      patch.projectGroupingMode !== undefined
        ? patch.projectGroupingMode
        : current.projectGroupingMode,
    projectGroupingOverrides: nextOverrides,
    projectSortOrder:
      patch.projectSortOrder !== undefined ? patch.projectSortOrder : current.projectSortOrder,
    projectOrder: nextProjectOrder,
    collapsedSections: nextCollapsedSections,
    collapsedProjects: nextCollapsedProjects,
  };
}

export function applyServerSettingsPatch(
  current: ServerSettings,
  rawPatch: ServerSettingsPatch,
): ServerSettings {
  const patch = translateLegacyProjectOverridePatch(current, rawPatch);
  const selectionPatch = patch.textGenerationModelSelection;
  const {
    selectCoordinatorProfile,
    coordinatorProfiles,
    modelTiers: modelTiersPatch,
    migrateModelPreferences,
    setModelFavorites,
    setModelsHidden,
    setProviderModelOrder,
    providerModelPreferences,
    automaticGitFetchInterval,
    providerHealthRefreshInterval,
    backgroundActivityProfile,
    backgroundActivity,
    worktreeCleanup: worktreeCleanupPatch,
    // Merged per entry below; its `null` removals must not reach deepMerge.
    usageLimitSources: usageLimitSourcesPatch,
    textGenerators: textGeneratorsPatch,
    secretProviders: secretProvidersPatch,
    sourceControlHosts: sourceControlHostsPatch,
    usagePriceOverrides: usagePriceOverridesPatch,
    usageModelAliases: usageModelAliasesPatch,
    mcpServers: mcpServersPatch,
    peerLinkWakeCommands: peerLinkWakeCommandsPatch,
    removeProjectMcpServer,
    setProjectMcpServer: projectMcpServer,
    setProjectCoordinator: projectCoordinatorPatch,
    rememberCodexMcpToolApproval,
    revokeCodexMcpToolApprovals,
    setAgentMcpServerOff,
    setMcpServerEager,
    // Entry replacement: deepMerge would keep keys the client meant to clear.
    projectSettingsOverrides: projectSettingsOverridesPatch,
    sidebarProjectSections: sidebarProjectSectionsPatch,
    sidebarLayout: sidebarLayoutPatch,
    migrateSidebarLayout,
    projectAgentBrowserAccessOverrides: _legacyBrowserAccess,
    projectAutoPullOverrides: _legacyAutoPull,
    projectScriptOverrides: _legacyScripts,
    ...patchForMerge
  } = patch;
  let codexMcpToolApprovals = current.codexMcpToolApprovals;
  if (rememberCodexMcpToolApproval !== undefined) {
    const key = codexMcpToolApprovalKey(rememberCodexMcpToolApproval);
    if (!codexMcpToolApprovals.some((approval) => codexMcpToolApprovalKey(approval) === key)) {
      codexMcpToolApprovals = [...codexMcpToolApprovals, rememberCodexMcpToolApproval];
    }
  }
  if (revokeCodexMcpToolApprovals !== undefined) {
    const revoked = new Set(revokeCodexMcpToolApprovals.map(codexMcpToolApprovalKey));
    codexMcpToolApprovals = codexMcpToolApprovals.filter(
      (approval) => !revoked.has(codexMcpToolApprovalKey(approval)),
    );
  }
  const currentBackgroundActivity = normalizeServerBackgroundActivitySettings(current);
  const backgroundActivityPatch =
    backgroundActivityProfile !== undefined
      ? {
          schemaVersion: 1 as const,
          profile:
            automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
              ? ("custom" as const)
              : backgroundActivityProfile,
          ...(automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
            ? { baseProfile: backgroundActivityProfile }
            : {}),
          overrides: {
            ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
            ...(providerHealthRefreshInterval !== undefined
              ? { providerHealthRefreshInterval }
              : {}),
          },
        }
      : automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
        ? {
            schemaVersion: 1 as const,
            profile: "custom" as const,
            baseProfile: getBackgroundActivityBaseProfile(currentBackgroundActivity),
            overrides: {
              ...(currentBackgroundActivity.profile === "custom"
                ? currentBackgroundActivity.overrides
                : {}),
              ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
              ...(providerHealthRefreshInterval !== undefined
                ? { providerHealthRefreshInterval }
                : {}),
            },
          }
        : undefined;
  const initialFavorites =
    patch.favorites ?? current.favorites ?? migrateModelPreferences?.favorites ?? null;
  const favorites =
    setModelFavorites?.reduce(
      (current, change) => {
        const exists = current.some(
          (favorite) => favorite.provider === change.provider && favorite.model === change.model,
        );
        if (change.favorite) {
          if (!exists) current.push({ provider: change.provider, model: change.model });
          return current;
        }
        return current.filter(
          (favorite) => favorite.provider !== change.provider || favorite.model !== change.model,
        );
      },
      [...(initialFavorites ?? [])],
    ) ?? initialFavorites;
  const initialModelPreferences =
    providerModelPreferences ??
    current.providerModelPreferences ??
    migrateModelPreferences?.providerModelPreferences ??
    null;
  let nextModelPreferences = initialModelPreferences;
  if (setModelsHidden?.length) {
    const updated = { ...initialModelPreferences };
    for (const change of setModelsHidden) {
      const preferences = (Object.hasOwn(updated, change.provider)
        ? updated[change.provider]
        : undefined) ?? {
        hiddenModels: [],
        modelOrder: [],
      };
      const hiddenModels = preferences.hiddenModels.filter((model) => model !== change.model);
      if (change.hidden) hiddenModels.push(change.model);
      updated[change.provider] = { ...preferences, hiddenModels };
    }
    nextModelPreferences = updated;
  }
  if (setProviderModelOrder) {
    const preferences = nextModelPreferences?.[setProviderModelOrder.provider] ?? {
      hiddenModels: [],
      modelOrder: [],
    };
    nextModelPreferences = {
      ...nextModelPreferences,
      [setProviderModelOrder.provider]: {
        ...preferences,
        modelOrder: [...setProviderModelOrder.modelOrder],
      },
    };
  }
  let nextSidebarLayout = current.sidebarLayout;
  if (migrateSidebarLayout !== undefined && !nextSidebarLayout.initialized) {
    nextSidebarLayout = applySidebarLayoutPatch(nextSidebarLayout, migrateSidebarLayout);
  }
  if (sidebarLayoutPatch !== undefined) {
    nextSidebarLayout = applySidebarLayoutPatch(nextSidebarLayout, sidebarLayoutPatch);
  }
  if (
    sidebarProjectSectionsPatch !== undefined &&
    Object.keys(nextSidebarLayout.collapsedSections).length > 0
  ) {
    const validSectionIds = new Set(
      sidebarProjectSectionsPatch.sections.map((section) => section.id),
    );
    const pruned: Record<string, boolean> = {};
    let droppedAny = false;
    for (const [sectionId, collapsed] of Object.entries(nextSidebarLayout.collapsedSections)) {
      if (collapsed && validSectionIds.has(sectionId)) {
        pruned[sectionId] = true;
      } else {
        droppedAny = true;
      }
    }
    if (droppedAny) {
      nextSidebarLayout = { ...nextSidebarLayout, collapsedSections: pruned };
    }
  }
  const next = deepMerge(current, patchForMerge);
  const nextWithReplacementsBase = {
    ...next,
    disabledAgentMcpServers: setAgentMcpServerOff
      ? setMembership(
          next.disabledAgentMcpServers,
          setAgentMcpServerOff.name,
          setAgentMcpServerOff.off,
        )
      : next.disabledAgentMcpServers,
    eagerMcpServers: setMcpServerEager
      ? setMembership(next.eagerMcpServers, setMcpServerEager.name, setMcpServerEager.eager)
      : next.eagerMcpServers,
    favorites,
    providerModelPreferences: nextModelPreferences,
    ...(worktreeCleanupPatch === undefined
      ? {}
      : {
          worktreeCleanup:
            worktreeCleanupPatch?.mode === "custom"
              ? {
                  mode: "custom" as const,
                  rules: {
                    worktreeKeepWhen: next.storageCleanup.worktreeKeepWhen,
                    worktreeAfterDays: next.storageCleanup.worktreeAfterDays,
                    worktreeSettledAfterDays: next.storageCleanup.worktreeSettledAfterDays,
                    worktreeOnMerge: next.storageCleanup.worktreeOnMerge,
                    worktreeOnDelete: next.storageCleanup.worktreeOnDelete,
                    worktreeUnchanged: next.storageCleanup.worktreeUnchanged,
                    ...(current.worktreeCleanup?.mode === "custom"
                      ? current.worktreeCleanup.rules
                      : {}),
                    ...worktreeCleanupPatch.rules,
                  },
                }
              : worktreeCleanupPatch,
        }),
    ...(backgroundActivity !== undefined
      ? {
          backgroundActivity: {
            ...deepMerge(currentBackgroundActivity, backgroundActivity),
            ...(backgroundActivity.overrides !== undefined
              ? { overrides: backgroundActivity.overrides }
              : {}),
          },
        }
      : { backgroundActivity: currentBackgroundActivity }),
    ...(backgroundActivity === undefined && backgroundActivityPatch !== undefined
      ? { backgroundActivity: backgroundActivityPatch }
      : {}),
    ...(patch.providerInstances !== undefined
      ? { providerInstances: patch.providerInstances }
      : {}),
    // A set layout replaces the old one whole, so `{}` restores the stock layout.
    ...(patch.defaultSidebarRowLayout !== undefined
      ? { defaultSidebarRowLayout: patch.defaultSidebarRowLayout }
      : {}),
    ...(patch.worktreesDirectory !== undefined &&
    patch.worktreesDirectory !== current.worktreesDirectory
      ? {
          previousWorktreesDirectories: [
            ...current.previousWorktreesDirectories.filter(
              (directory) => directory !== patch.worktreesDirectory,
            ),
            ...(current.worktreesDirectory !== "" &&
            !current.previousWorktreesDirectories.includes(current.worktreesDirectory)
              ? [current.worktreesDirectory]
              : []),
          ],
        }
      : {}),
    // Per host, a patched field replaces the saved one: deepMerge would keep a cleared account pin.
    ...(sourceControlHostsPatch !== undefined
      ? {
          sourceControlHosts: {
            ...current.sourceControlHosts,
            ...Object.fromEntries(
              Object.entries(sourceControlHostsPatch).map(([kind, fields]) => {
                const saved = current.sourceControlHosts[kind];
                return [
                  kind,
                  {
                    ...saved,
                    ...fields,
                    // Older clients send the whole token map; a host missing from it keeps its saved
                    // token. An empty map still clears them all.
                    ...(Predicate.isObject(fields.tokens) && Object.keys(fields.tokens).length > 0
                      ? {
                          tokens: {
                            ...byHost(saved?.tokens),
                            ...byHost(fields.tokens),
                          },
                        }
                      : {}),
                  },
                ];
              }),
            ),
          },
        }
      : {}),
    ...(projectSettingsOverridesPatch !== undefined
      ? {
          projectSettingsOverrides: Object.fromEntries(
            Object.entries(
              mergeProjectSettingsOverridesPatch(
                current.projectSettingsOverrides,
                projectSettingsOverridesPatch,
              ),
            ).filter(([, entry]) => Object.keys(entry).length > 0),
          ),
        }
      : {}),
    ...(patch.defaultModelSelection !== undefined
      ? { defaultModelSelection: patch.defaultModelSelection }
      : {}),
    ...(patch.defaultCoordinatorModelSelection !== undefined
      ? { defaultCoordinatorModelSelection: patch.defaultCoordinatorModelSelection }
      : {}),
    ...(patch.fallbackModelSelection !== undefined
      ? { fallbackModelSelection: patch.fallbackModelSelection }
      : {}),
    ...(patch.defaultDelegateModelSelection !== undefined
      ? { defaultDelegateModelSelection: patch.defaultDelegateModelSelection }
      : {}),
    ...(patch.peerRounds !== undefined ? { peerRounds: patch.peerRounds } : {}),
    ...(patch.defaultDelegateEnvironment !== undefined
      ? { defaultDelegateEnvironment: patch.defaultDelegateEnvironment }
      : {}),
    ...(peerLinkWakeCommandsPatch !== undefined
      ? {
          peerLinkWakeCommands: mergeSettingsEntries(
            current.peerLinkWakeCommands,
            peerLinkWakeCommandsPatch,
          ),
        }
      : {}),
    ...(patch.speechPostProcessingModelSelection !== undefined
      ? { speechPostProcessingModelSelection: patch.speechPostProcessingModelSelection }
      : {}),
    ...(patch.defaultProjectScripts !== undefined
      ? { defaultProjectScripts: patch.defaultProjectScripts }
      : {}),
    ...(usageLimitSourcesPatch !== undefined
      ? {
          usageLimitSources: mergeSettingsEntries(
            current.usageLimitSources,
            usageLimitSourcesPatch,
          ),
        }
      : {}),
    ...(textGeneratorsPatch !== undefined
      ? {
          textGenerators: mergeSettingsEntries(
            current.textGenerators,
            Object.fromEntries(
              Object.entries(textGeneratorsPatch).flatMap(([id, entry]) =>
                entry === null || !("update" in entry)
                  ? [[id, entry]]
                  : Object.hasOwn(current.textGenerators, id)
                    ? [[id, entry.update]]
                    : [],
              ),
            ),
          ),
        }
      : {}),
    ...(secretProvidersPatch !== undefined
      ? { secretProviders: mergeSettingsEntries(current.secretProviders, secretProvidersPatch) }
      : {}),
    ...(usagePriceOverridesPatch !== undefined
      ? {
          usagePriceOverrides: mergeSettingsEntries(
            current.usagePriceOverrides,
            usagePriceOverridesPatch,
          ),
        }
      : {}),
    ...(usageModelAliasesPatch !== undefined
      ? {
          usageModelAliases: mergeSettingsEntries(
            current.usageModelAliases,
            usageModelAliasesPatch,
          ),
        }
      : {}),
    // Each server is replaced whole: deepMerge would mix a stdio and an http
    // transport, or keep a variable the client removed.
    ...(mcpServersPatch !== undefined
      ? { mcpServers: mergeSettingsEntries(current.mcpServers, mcpServersPatch) }
      : {}),
    ...(patch.disabledSkills !== undefined ? { disabledSkills: patch.disabledSkills } : {}),
    ...(sidebarProjectSectionsPatch !== undefined
      ? { sidebarProjectSections: sidebarProjectSectionsPatch }
      : {}),
    ...(nextSidebarLayout !== current.sidebarLayout ? { sidebarLayout: nextSidebarLayout } : {}),
    ...(patch.sourceControlWriterModelSelection !== undefined
      ? { sourceControlWriterModelSelection: patch.sourceControlWriterModelSelection }
      : {}),
    ...(patch.reviewGuideModelSelection !== undefined
      ? { reviewGuideModelSelection: patch.reviewGuideModelSelection }
      : {}),
    ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
    ...(providerHealthRefreshInterval !== undefined ? { providerHealthRefreshInterval } : {}),
  };
  const normalizedBackgroundActivity = normalizeBackgroundActivitySettings(
    nextWithReplacementsBase.backgroundActivity,
  );
  const resolvedBackgroundActivity = resolveBackgroundActivitySettings(
    normalizedBackgroundActivity,
  );
  const updated = {
    ...withIdleCompaction(nextWithReplacementsBase, patchedIdleCompaction(current, patch)),
    ...(modelTiersPatch !== undefined ? { modelTiers: modelTiersPatch } : {}),
    codexMcpToolApprovals,
    ...deriveLegacyProjectOverrides(nextWithReplacementsBase),
    backgroundActivity: normalizedBackgroundActivity,
    automaticGitFetchInterval: resolvedBackgroundActivity.automaticGitFetchInterval,
    providerHealthRefreshInterval: resolvedBackgroundActivity.providerHealthRefreshInterval,
    backgroundActivityProfile: resolvedBackgroundActivity.profile,
  };
  if (coordinatorProfiles) {
    updated.coordinatorProfiles = coordinatorProfiles;
    updated.coordinatorProfileId = coordinatorProfileId(
      coordinatorProfiles,
      updated.coordinatorProfileId,
    );
    updated.projectSettingsOverrides = Object.fromEntries(
      Object.entries(updated.projectSettingsOverrides).map(([id, entry]) => [
        id,
        entry.coordinatorProfileId === undefined
          ? entry
          : {
              ...entry,
              coordinatorProfileId: coordinatorProfileId(
                coordinatorProfiles,
                entry.coordinatorProfileId,
              ),
            },
      ]),
    );
  }
  if (selectCoordinatorProfile) {
    const { projectId, id } = selectCoordinatorProfile;
    updated.projectSettingsOverrides = {
      ...updated.projectSettingsOverrides,
      [projectId]: {
        ...updated.projectSettingsOverrides[projectId],
        coordinatorProfileId: coordinatorProfileId(updated.coordinatorProfiles, id),
      },
    };
  }
  const projectServer =
    projectMcpServer ?? (removeProjectMcpServer && { ...removeProjectMcpServer, server: null });
  const withProjectServer = projectServer
    ? setProjectMcpServer(
        updated,
        projectServer.projectId,
        projectServer.name,
        projectServer.server,
      )
    : updated;
  const nextWithReplacements =
    projectCoordinatorPatch !== undefined
      ? setProjectCoordinatorBinding(
          withProjectServer,
          projectCoordinatorPatch.projectId,
          projectCoordinatorPatch.binding,
        )
      : withProjectServer;
  if (!selectionPatch) {
    return nextWithReplacements;
  }

  const instanceId = selectionPatch.instanceId ?? current.textGenerationModelSelection.instanceId;
  const model = selectionPatch.model ?? current.textGenerationModelSelection.model;
  const options = shouldReplaceTextGenerationModelSelection(selectionPatch)
    ? selectionPatch.options
    : mergeModelSelectionOptionsById({
        current: current.textGenerationModelSelection.options,
        patch: selectionPatch.options,
      });

  return {
    ...nextWithReplacements,
    textGenerationModelSelection: createModelSelection(instanceId, model, options),
  };
}

export function resolveModelPreferences(
  settings: Pick<ServerSettings, "favorites" | "providerModelPreferences">,
  legacy: Partial<ModelPreferences> = {},
): ModelPreferences {
  return {
    favorites: settings.favorites ?? legacy.favorites ?? [],
    providerModelPreferences:
      settings.providerModelPreferences ?? legacy.providerModelPreferences ?? {},
  };
}

type ModelFavorite = ModelPreferences["favorites"][number];
type FavoriteCatalog = ReadonlyArray<Pick<ServerProvider, "instanceId" | "models">>;

// A provider's model list is replaced, never changed, so each list is indexed once.
const slugsByModelName = new WeakMap<ServerProvider["models"], Map<string, string>>();

/**
 * The catalog slug of the row a saved favorite sits on. Older mobile builds saved a favorite
 * under an alias of its model, such as Antigravity's default. An exact slug wins over an alias,
 * and a model the instance does not list keeps its saved name.
 */
export function resolveModelFavoriteSlug(
  providers: FavoriteCatalog,
  favorite: ModelFavorite,
): string {
  const models = providers.find((provider) => provider.instanceId === favorite.provider)?.models;
  if (!models) return favorite.model;
  let slugs = slugsByModelName.get(models);
  if (!slugs) {
    slugs = new Map();
    for (const model of models) {
      for (const alias of model.aliases ?? []) {
        if (!slugs.has(alias)) slugs.set(alias, model.slug);
      }
    }
    for (const model of models) slugs.set(model.slug, model.slug);
    slugsByModelName.set(models, slugs);
  }
  return slugs.get(favorite.model) ?? favorite.model;
}

/**
 * The `setModelFavorites` changes that star or unstar the catalog row `row.model`. A star saves
 * the slug. An unstar also names each saved alias of the row, because the server removes by exact
 * model.
 */
export function modelFavoriteChanges(
  providers: FavoriteCatalog,
  favorites: ReadonlyArray<ModelFavorite>,
  row: ModelFavorite,
  favorite: boolean,
): NonNullable<ServerSettingsPatch["setModelFavorites"]> {
  const saved = favorite
    ? []
    : favorites
        .filter(
          (candidate) =>
            candidate.provider === row.provider &&
            resolveModelFavoriteSlug(providers, candidate) === row.model,
        )
        .map((candidate) => candidate.model);
  return [...new Set([row.model, ...saved])].map((model) => ({
    provider: row.provider,
    model,
    favorite,
  }));
}

/** Empty legacy values do not claim ownership before another client can migrate its saved list. */
export function modelPreferencesMigrationPatch(
  settings: Pick<ServerSettings, "favorites" | "providerModelPreferences">,
  legacy: Partial<ModelPreferences>,
): ServerSettingsPatch | null {
  const favorites =
    settings.favorites === null && (legacy.favorites?.length ?? 0) > 0
      ? legacy.favorites
      : undefined;
  const providerModelPreferences =
    settings.providerModelPreferences === null &&
    Object.keys(legacy.providerModelPreferences ?? {}).length > 0
      ? legacy.providerModelPreferences
      : undefined;
  return favorites === undefined && providerModelPreferences === undefined
    ? null
    : {
        migrateModelPreferences: {
          ...(favorites === undefined ? {} : { favorites }),
          ...(providerModelPreferences === undefined ? {} : { providerModelPreferences }),
        },
      };
}
