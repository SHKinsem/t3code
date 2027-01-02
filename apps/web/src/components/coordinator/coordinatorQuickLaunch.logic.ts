import type { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  type DefaultDelegateEnvironment,
  type ServerSettings,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import type { T3ProjectFile } from "@t3tools/contracts/t3ProjectFile";
import { clampManagedRuntimeMode } from "@t3tools/contracts/managedPolicy";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { isCoordinatorInstance as isCoordinatorProviderEntry } from "@t3tools/client-runtime/state/unstarted-thread-model";
import { createModelSelection, normalizeSelectionOptions } from "@t3tools/shared/model";
import {
  resolveNewThreadEnvMode,
  resolveProjectSettings,
  resolveSendEnvMode,
} from "@t3tools/shared/projectSettings";

import { resolveNewDraftStartFromOrigin } from "../../lib/chatThreadActions";
import {
  getCustomModelOptionsByInstance,
  resolveEffectiveDefaultModelSelection,
} from "../../modelSelection";
import {
  getDefaultProviderInstanceModel,
  isProviderInstancePickerReady,
  providerInstanceEntriesFor,
  resolveDefaultProviderModelSelection,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { offersWorkspaceModes, type EnvMode, type EnvironmentOption } from "../BranchToolbar.logic";
import { resolveCompatibleRuntimeMode } from "../chat/runtimeModeConfig";
import type { ModelEsque } from "../chat/providerIconUtils";
import { DEFAULT_INTERACTION_MODE } from "../../types";

const QUICK_LAUNCH_TITLE_MAX_LENGTH = 72;

export interface QuickLaunchEnvironmentInfo {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly operable: boolean;
  readonly isPrimary: boolean;
  readonly pinned: boolean;
  readonly machine: EnvironmentOption["machine"];
}

export interface QuickLaunchTargetResolution {
  readonly project: EnvironmentProject | null;
  readonly availableEnvironments: ReadonlyArray<EnvironmentOption>;
  readonly projectByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentProject>;
  readonly inheritedDelegateEnvironment: boolean;
}

/** Resolves the host project's configured `defaultDelegateEnvironment` for quick-launch and board scoping. */
export function resolveQuickLaunchHostDelegateEnvironment(input: {
  readonly memberProjects: ReadonlyArray<EnvironmentProject>;
  readonly hostEnvironmentId: EnvironmentId | null;
  readonly hostProjectId: ProjectId | null;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, Pick<ServerConfig, "settings">>;
}): DefaultDelegateEnvironment | null {
  const hostServerSettings =
    (input.hostEnvironmentId !== null
      ? input.serverConfigs.get(input.hostEnvironmentId)?.settings
      : undefined) ?? DEFAULT_SERVER_SETTINGS;
  const hostProject =
    input.hostEnvironmentId !== null && input.hostProjectId !== null
      ? (input.memberProjects.find(
          (member) =>
            member.environmentId === input.hostEnvironmentId && member.id === input.hostProjectId,
        ) ?? null)
      : (input.memberProjects[0] ?? null);
  return resolveProjectSettings(hostServerSettings, hostProject?.id ?? null, hostProject).settings
    .defaultDelegateEnvironment;
}

/**
 * Returns the `environmentId:projectId` keys visible in the Coordinator Hub "All project" board:
 * all project group members plus an explicitly configured `defaultDelegateEnvironment.projectId`.
 */
export function resolveCoordinatorBoardVisibleMemberKeys(input: {
  readonly memberProjects: ReadonlyArray<Pick<EnvironmentProject, "environmentId" | "id">>;
  readonly defaultDelegateEnvironment: DefaultDelegateEnvironment | null;
}): ReadonlySet<string> {
  const keys = new Set<string>(
    input.memberProjects.map((member) => `${member.environmentId}:${member.id}`),
  );
  const delegate = input.defaultDelegateEnvironment;
  if (delegate?.projectId !== undefined) {
    keys.add(`${delegate.environmentId}:${delegate.projectId}`);
  }
  return keys;
}

/** Selects threads visible in the right-hand "All project" board without pulling in unrelated projects. */
export function selectCoordinatorBoardProjectThreads<
  T extends Pick<EnvironmentThreadShell, "environmentId" | "projectId" | "id">,
>(input: {
  readonly allThreads: ReadonlyArray<T>;
  readonly boardMemberKeys: ReadonlySet<string>;
  readonly quickLaunchedThreadKeys?: ReadonlySet<string> | undefined;
}): ReadonlyArray<T> {
  return input.allThreads.filter(
    (thread) =>
      input.boardMemberKeys.has(`${thread.environmentId}:${thread.projectId}`) ||
      input.quickLaunchedThreadKeys?.has(
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      ) === true,
  );
}

/** Picks the quick-launch target: explicit choice, `defaultDelegateEnvironment`, host member, then fallback. */
export function resolveQuickLaunchTarget(input: {
  readonly memberProjects: ReadonlyArray<EnvironmentProject>;
  readonly allProjects: ReadonlyArray<EnvironmentProject>;
  readonly environmentsById: ReadonlyMap<EnvironmentId, QuickLaunchEnvironmentInfo>;
  readonly hostEnvironmentId: EnvironmentId | null;
  readonly defaultDelegateEnvironment: DefaultDelegateEnvironment | null;
  readonly explicitEnvironmentId: EnvironmentId | null;
}): QuickLaunchTargetResolution {
  const projectByEnvironmentId = new Map<EnvironmentId, EnvironmentProject>();
  for (const member of input.memberProjects) {
    if (!projectByEnvironmentId.has(member.environmentId)) {
      projectByEnvironmentId.set(member.environmentId, member);
    }
  }

  let delegateProject: EnvironmentProject | null = null;
  const savedDelegate = input.defaultDelegateEnvironment;
  if (savedDelegate !== null) {
    const delegateEnv = input.environmentsById.get(savedDelegate.environmentId);
    if (delegateEnv?.connected === true && delegateEnv.operable) {
      delegateProject =
        (savedDelegate.projectId !== undefined
          ? input.allProjects.find(
              (project) =>
                project.environmentId === savedDelegate.environmentId &&
                project.id === savedDelegate.projectId,
            )
          : undefined) ??
        projectByEnvironmentId.get(savedDelegate.environmentId) ??
        null;
      if (delegateProject !== null) {
        projectByEnvironmentId.set(delegateProject.environmentId, delegateProject);
      }
    }
  }

  const availableEnvironments: EnvironmentOption[] = [];
  for (const [environmentId, project] of projectByEnvironmentId) {
    const info = input.environmentsById.get(environmentId);
    if (!info || !info.connected || !info.operable) continue;
    availableEnvironments.push({
      environmentId,
      projectId: project.id,
      label: info.label,
      isPrimary: info.isPrimary,
      pinned: info.pinned,
      machine: info.machine,
    });
  }
  availableEnvironments.sort((left, right) => {
    const leftPinned = left.pinned === true;
    const rightPinned = right.pinned === true;
    if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;
    if (left.isPrimary !== right.isPrimary) return left.isPrimary ? -1 : 1;
    return (
      left.label.localeCompare(right.label) || left.environmentId.localeCompare(right.environmentId)
    );
  });

  const explicitProject =
    input.explicitEnvironmentId !== null
      ? (projectByEnvironmentId.get(input.explicitEnvironmentId) ?? null)
      : null;
  const explicitInfo =
    explicitProject !== null
      ? input.environmentsById.get(explicitProject.environmentId)
      : undefined;
  if (explicitProject !== null && explicitInfo?.connected === true && explicitInfo.operable) {
    return {
      project: explicitProject,
      availableEnvironments,
      projectByEnvironmentId,
      inheritedDelegateEnvironment: false,
    };
  }

  if (delegateProject !== null) {
    return {
      project: delegateProject,
      availableEnvironments,
      projectByEnvironmentId,
      inheritedDelegateEnvironment: true,
    };
  }

  const hostCandidate =
    input.hostEnvironmentId !== null
      ? (projectByEnvironmentId.get(input.hostEnvironmentId) ?? null)
      : null;
  const hostInfo =
    hostCandidate !== null ? input.environmentsById.get(hostCandidate.environmentId) : undefined;
  if (hostCandidate !== null && hostInfo?.connected === true && hostInfo.operable) {
    return {
      project: hostCandidate,
      availableEnvironments,
      projectByEnvironmentId,
      inheritedDelegateEnvironment: false,
    };
  }

  const firstOperable =
    input.memberProjects.find((member) => {
      const info = input.environmentsById.get(member.environmentId);
      return info?.connected === true && info.operable;
    }) ?? null;

  return {
    project: firstOperable ?? input.memberProjects[0] ?? null,
    availableEnvironments,
    projectByEnvironmentId,
    inheritedDelegateEnvironment: false,
  };
}

function isSelectableEntry(
  entry: ProviderInstanceEntry | undefined,
): entry is ProviderInstanceEntry {
  return entry !== undefined && entry.enabled && entry.isAvailable;
}

function normalizeCandidateSelection(
  selection: ModelSelection,
  entry: ProviderInstanceEntry,
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
): ModelSelection {
  const effective = resolveEffectiveDefaultModelSelection(settings, providers, selection);
  const modelCaps = entry.models.find((model) => model.slug === effective.model)?.capabilities;
  return normalizeSelectionOptions(
    createModelSelection(effective.instanceId, effective.model, effective.options),
    entry.driverKind,
    modelCaps,
  );
}

export interface QuickLaunchModelResolution {
  readonly selection: ModelSelection | null;
  readonly selectedEntry: ProviderInstanceEntry | null;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<
    ProviderInstanceEntry["instanceId"],
    ReadonlyArray<ModelEsque>
  >;
}

/** Picks the quick-launch model: explicit pick, `defaultDelegateModelSelection`, then non-Coordinator defaults. */
export function resolveQuickLaunchModelSelection(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly targetSettings: UnifiedSettings;
  readonly targetProjectId: ProjectId | null;
  readonly hostDefaultDelegateModelSelection: ModelSelection | null;
  readonly targetDefaultDelegateModelSelection: ModelSelection | null;
  readonly targetDefaultModelSelection: ModelSelection | null;
  readonly explicitSelection: ModelSelection | null;
}): QuickLaunchModelResolution {
  const instanceEntries = providerInstanceEntriesFor(
    input.providers,
    input.targetSettings,
    input.targetProjectId,
  );
  const entryById = new Map(instanceEntries.map((entry) => [entry.instanceId, entry]));

  const trySelection = (
    candidate: ModelSelection | null | undefined,
    options?: { readonly skipDedicatedCoordinator?: boolean },
  ): { readonly selection: ModelSelection; readonly entry: ProviderInstanceEntry } | null => {
    if (!candidate) return null;
    const entry = entryById.get(candidate.instanceId);
    if (!isSelectableEntry(entry)) return null;
    if (options?.skipDedicatedCoordinator && isCoordinatorProviderEntry(entry)) return null;
    const resolved = resolveDefaultProviderModelSelection(input.providers, candidate);
    if (!resolved || resolved.instanceId !== entry.instanceId) return null;
    return {
      selection: normalizeCandidateSelection(
        { ...resolved, ...(candidate.options ? { options: candidate.options } : {}) },
        entry,
        input.targetSettings,
        input.providers,
      ),
      entry,
    };
  };

  const picked =
    trySelection(input.explicitSelection) ??
    trySelection(input.hostDefaultDelegateModelSelection) ??
    trySelection(input.targetDefaultDelegateModelSelection) ??
    trySelection(input.targetDefaultModelSelection, { skipDedicatedCoordinator: true });

  let selection: ModelSelection | null = picked?.selection ?? null;
  let selectedEntry: ProviderInstanceEntry | null = picked?.entry ?? null;

  if (selection === null) {
    const selectable = instanceEntries.filter(isSelectableEntry);
    const nonCoordinator = selectable.filter((entry) => !isCoordinatorProviderEntry(entry));
    const pool = nonCoordinator.length > 0 ? nonCoordinator : selectable;
    const fallbackEntry = pool.find(isProviderInstancePickerReady) ?? pool[0] ?? null;
    const fallbackModel = fallbackEntry
      ? getDefaultProviderInstanceModel(input.providers, fallbackEntry.instanceId)
      : undefined;
    if (fallbackEntry !== null && fallbackModel !== undefined) {
      selectedEntry = fallbackEntry;
      selection = normalizeCandidateSelection(
        createModelSelection(fallbackEntry.instanceId, fallbackModel),
        fallbackEntry,
        input.targetSettings,
        input.providers,
      );
    }
  }

  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    input.targetSettings,
    input.providers,
    selection?.instanceId ?? null,
    selection?.model ?? null,
  );

  return {
    selection,
    selectedEntry,
    instanceEntries,
    modelOptionsByInstance,
  };
}

export interface QuickLaunchWorkspaceAndPermissions {
  readonly workspaceModesOffered: boolean;
  readonly envMode: EnvMode;
  readonly startFromOrigin: boolean;
  readonly runtimeMode: RuntimeMode;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode>;
}

export function resolveQuickLaunchWorkspaceAndPermissions(input: {
  readonly serverSettings: ServerSettings;
  readonly serverConfig: Pick<ServerConfig, "newProjectsRoot" | "managedPolicy"> | null | undefined;
  readonly project: Pick<
    EnvironmentProject,
    "id" | "workspaceRoot" | "defaultModelSelection" | "defaultThreadEnvMode" | "isScratch"
  > | null;
  readonly projectFile: T3ProjectFile | null;
  readonly projectHasThreads: boolean;
  readonly isGitRepo: boolean;
  readonly tracksGitRepositories?: boolean | undefined;
  readonly supportedProviderRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  readonly explicitEnvMode: EnvMode | null;
  readonly explicitRuntimeMode: RuntimeMode | null;
}): QuickLaunchWorkspaceAndPermissions {
  const resolved = resolveProjectSettings(
    input.serverSettings ?? DEFAULT_SERVER_SETTINGS,
    input.project?.id ?? null,
    input.project,
    input.projectFile,
  );
  const workspaceModesOffered =
    input.project !== null &&
    offersWorkspaceModes({
      isScratchProject: input.project.isScratch === true,
      isGitRepo: input.isGitRepo,
      tracksGitRepositories: input.tracksGitRepositories === true,
    });
  const defaultEnvMode = resolveNewThreadEnvMode({
    projectSettings: resolved,
    workspaceRoot: input.project?.workspaceRoot ?? null,
    newProjectsRoot: input.serverConfig?.newProjectsRoot ?? null,
    projectHasThreads: input.projectHasThreads,
  });
  const requestedEnvMode = input.explicitEnvMode ?? defaultEnvMode;
  const envMode = workspaceModesOffered
    ? resolveSendEnvMode({
        requestedEnvMode,
        isGitRepo: input.isGitRepo,
        tracksGitRepositories: input.tracksGitRepositories === true,
      })
    : "local";
  const startFromOrigin = resolveNewDraftStartFromOrigin({
    envMode,
    newWorktreesStartFromOrigin: resolved.settings.newWorktreesStartFromOrigin,
  });
  const managedPolicy: ManagedPolicySummary | undefined = input.serverConfig?.managedPolicy;
  const requestedRuntimeMode = input.explicitRuntimeMode ?? resolved.settings.defaultRuntimeMode;
  const compatible = resolveCompatibleRuntimeMode(
    requestedRuntimeMode,
    input.supportedProviderRuntimeModes,
  );
  const runtimeMode =
    clampManagedRuntimeMode(managedPolicy, compatible.mode, compatible.modes) ?? compatible.mode;
  return {
    workspaceModesOffered,
    envMode,
    startFromOrigin,
    runtimeMode,
    supportedRuntimeModes: compatible.modes,
  };
}

export function deriveQuickLaunchTitle(prompt: string, fallbackTitle: string): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return fallbackTitle;
  return firstLine.length > QUICK_LAUNCH_TITLE_MAX_LENGTH
    ? `${firstLine.slice(0, QUICK_LAUNCH_TITLE_MAX_LENGTH - 1)}…`
    : firstLine;
}

export function buildQuickLaunchThreadInput(input: {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly prompt: string;
  readonly title: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly envMode: EnvMode;
  readonly baseBranch?: string | null | undefined;
  readonly startFromOrigin: boolean;
  readonly createdAt: string;
}): StartThreadTurnInput {
  const prepareWorktree =
    input.envMode === "worktree"
      ? {
          projectCwd: input.workspaceRoot,
          ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
          ...(input.startFromOrigin ? { startFromOrigin: true } : {}),
        }
      : undefined;

  return {
    threadId: input.threadId,
    message: {
      messageId: input.messageId,
      role: "user",
      text: input.prompt,
      attachments: [],
    },
    modelSelection: input.modelSelection,
    titleSeed: input.title,
    runtimeMode: input.runtimeMode,
    interactionMode: DEFAULT_INTERACTION_MODE,
    dispatchMode: "start",
    createdAt: input.createdAt,
    waitForSession: true,
    bootstrap: {
      createThread: {
        projectId: input.projectId,
        title: input.title,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        createdAt: input.createdAt,
      },
      ...(prepareWorktree !== undefined ? { prepareWorktree, runSetupScript: true } : {}),
    },
  };
}
