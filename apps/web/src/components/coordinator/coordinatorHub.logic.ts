import {
  ThreadId,
  type EnvironmentId,
  type NodeId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  delegationAssignment,
  isOrchestrationV2WorkActive,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  formatElapsedMinutesSince,
  resolveRemotePeerOfflineAlert,
  type RemotePeerOfflineAlertView,
} from "@t3tools/client-runtime/state/coordinator-binding";
import {
  type TopicTask,
  isSubagentShellActive,
} from "@t3tools/client-runtime/state/thread-subagents";
import { isCoordinatorInstance as isCoordinatorProviderEntry } from "@t3tools/client-runtime/state/unstarted-thread-model";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import {
  mergeSidebarSectionStatusDot,
  type SidebarSectionStatusDot,
} from "@t3tools/client-runtime/state/sidebar-project-sections";
import { isLatestRunSettled } from "../../session-logic";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
  type ThreadStructure,
} from "@t3tools/client-runtime/state/models";
import { subagentDetailPreview } from "@t3tools/client-runtime/state/subagent-display";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { mSource, msg } from "gt-react";
import * as DateTime from "effect/DateTime";

import {
  getDefaultProviderInstanceModel,
  isProviderInstancePickerReady,
  providerInstanceEntriesFor,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import type { CoordinatorBoardScope, StoredCoordinatorBinding } from "./coordinatorHubStore";

export const COORDINATOR_TITLE_PREFIX = "[Coordinator]";
export const MAX_MOUNTED_COORDINATOR_FAMILIES = 16;
export const COORDINATOR_FAMILY_MOUNT_CONCURRENCY = 4;

export function decodeProjectKeyParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export type WorkerKanbanColumn = "needs_attention" | "running" | "completed" | "failed";

export type WorkerRemoteConnectionState = "connected" | "linked" | "offline";

export interface WorkerEnvironmentMeta {
  readonly label: string;
  readonly connected: boolean;
}

export interface RemoteCoordinatorDestination {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly environmentLabel: string;
  readonly hubProjectKey: string | null;
  readonly isCoordinator: boolean;
}

export interface CoordinatorHubProjectGroup {
  readonly projectKey: string;
  readonly memberProjectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }>;
}

export interface CoordinatorHubRouteMatch {
  readonly projectKey: string;
  readonly threadRef: ScopedThreadRef;
}

export type CoordinatorEntryResolution =
  | { readonly action: "preserve" }
  | { readonly action: "bind"; readonly threadRef: ScopedThreadRef }
  | { readonly action: "create_or_empty" };

export interface CoordinatorWorkerWatchdogAlert {
  readonly silentSince: string;
  readonly alertedAt: string;
  readonly wakeCount: number;
  readonly exhausted: boolean;
  readonly lastWakeAt: string | null;
}

export type CoordinatorWorkerPeerOfflineAlert = RemotePeerOfflineAlertView;

export interface CoordinatorWorkerCardModel {
  readonly id: string;
  readonly topicTasks?: ReadonlyArray<TopicTask>;
  readonly threadRef: ScopedThreadRef | null;
  readonly title: string;
  readonly column: WorkerKanbanColumn;
  readonly attentionKind: "approval" | "user_input" | null;
  readonly watchdogAlert: CoordinatorWorkerWatchdogAlert | null;
  readonly peerOfflineAlert: CoordinatorWorkerPeerOfflineAlert | null;
  readonly active: boolean;
  readonly isDelegatedByCoordinator: boolean;
  readonly isRemote: boolean;
  readonly remoteEnvironmentLabel: string | null;
  readonly remoteConnectionState: WorkerRemoteConnectionState | null;
  readonly delegatedFrom: OrchestrationV2DelegatedFrom | null;
  readonly providerInstanceId: string | null;
  readonly modelSlug: string | null;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly summary: string | null;
  readonly updatedAt: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly status: string;
  readonly hasDiffTarget: boolean;
  readonly pullRequestCount: number;
  readonly childShell: EnvironmentThreadShell | null;
  readonly subagent: OrchestrationV2Subagent | null;
}

export { isCoordinatorProviderEntry };

function isNativeReadOnlyCoordinatorDriver(
  driverKind: ProviderInstanceEntry["driverKind"] | undefined,
): boolean {
  return driverKind === "antigravity" || driverKind === "claudeAgent" || driverKind === "codex";
}

export function isHardReadOnlyCoordinatorProvider(
  entry: Pick<ProviderInstanceEntry, "instanceId" | "displayName" | "driverKind"> | undefined,
): boolean {
  if (!entry) return false;
  return isNativeReadOnlyCoordinatorDriver(entry.driverKind);
}

export function isCoordinatorThreadTitle(title: string): boolean {
  return title.trim().toLowerCase().startsWith(COORDINATOR_TITLE_PREFIX.toLowerCase());
}

type BackgroundTasks = EnvironmentThreadShell["pendingBackgroundTasks"];

export interface DelegatedThread {
  readonly ref: ScopedThreadRef;
  readonly task: OrchestrationV2Subagent;
}

export function delegatedTaskRef(
  parent: ScopedThreadRef,
  task: OrchestrationV2Subagent,
): ScopedThreadRef | null {
  if (task.origin !== "app_owned" || task.workflow || task.threadId !== parent.threadId) {
    return null;
  }
  return task.childThreadId
    ? scopeThreadRef(parent.environmentId, task.childThreadId)
    : (task.remoteChild &&
        scopeThreadRef(task.remoteChild.environmentId, task.remoteChild.threadId)) ||
        null;
}

export function delegatedThreads(
  parent: ScopedThreadRef,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
) {
  const byChild = new Map<string, DelegatedThread>();
  for (const task of tasks) {
    const ref = delegatedTaskRef(parent, task);
    if (!ref) continue;
    const key = scopedThreadKey(ref);
    const previous = byChild.get(key);
    if (!previous || isPreferredSubagentRecord(task, previous.task, undefined)) {
      byChild.set(key, { ref, task });
    }
  }
  return byChild;
}

export function delegatedTasksById(
  parent: ScopedThreadRef,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
) {
  const byTaskId = new Map<NodeId, DelegatedThread>();
  for (const task of tasks) {
    const ref = delegatedTaskRef(parent, task);
    if (!ref) continue;
    byTaskId.set(task.id, { ref, task });
  }
  return byTaskId;
}

export function backgroundTasksForBanner(
  tasks: BackgroundTasks,
  represented: ReadonlyMap<string, DelegatedThread>,
) {
  if (!tasks.length || !represented.size) return tasks;
  const active = new Set<string>();
  for (const { task } of represented.values()) {
    if (isOrchestrationV2WorkActive(task.status)) active.add(task.id);
  }
  return tasks.filter((task) => task.kind !== "subagent" || !active.has(task.taskId));
}

export function coordinatorRowRuntime(
  thread: EnvironmentThreadShell,
  bound: boolean,
  provider: Pick<ProviderInstanceEntry, "instanceId" | "displayName"> | undefined,
) {
  if (
    thread.runtime?.status === "idle" &&
    thread.runtime.activeRunId === null &&
    thread.pendingBackgroundTasks.length > 0 &&
    thread.pendingBackgroundTasks.every((task) => task.kind === "subagent") &&
    (bound ||
      isCoordinatorThreadTitle(thread.title) ||
      (provider && isCoordinatorProviderEntry(provider)))
  ) {
    return null;
  }
  return thread.runtime;
}

export function buildCoordinatorThreadTitle(projectName: string): string {
  const trimmed = projectName.trim();
  return trimmed.length > 0 ? `${COORDINATOR_TITLE_PREFIX} ${trimmed}` : COORDINATOR_TITLE_PREFIX;
}

export function stripCoordinatorTitlePrefix(title: string): string {
  const trimmed = title.trim();
  if (!isCoordinatorThreadTitle(trimmed)) return trimmed;
  return trimmed.slice(COORDINATOR_TITLE_PREFIX.length).trim() || trimmed;
}

/** Extracts the editable display name without a leading `[Coordinator]` tag (empty when bare). */
export function extractCoordinatorDisplayName(title: string): string {
  const trimmed = title.trim();
  if (!isCoordinatorThreadTitle(trimmed)) return trimmed;
  return trimmed.slice(COORDINATOR_TITLE_PREFIX.length).trim();
}

/**
 * Formats a renamed Coordinator title while always preserving the `[Coordinator] ` prefix
 * (including its trailing space) so the server's thread-level read-only lock stays active.
 */
export function formatRenamedCoordinatorTitle(rawDisplayName: string): string | null {
  const displayName = extractCoordinatorDisplayName(rawDisplayName);
  if (displayName.length === 0) return null;
  return `${COORDINATOR_TITLE_PREFIX} ${displayName}`;
}

export function resolveCoordinatorProviderCandidate(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: Pick<
    ServerSettings,
    "providerInstances" | "projectSettingsOverrides" | "defaultCoordinatorModelSelection"
  >;
  readonly projectId: ProjectId | null;
  readonly explicitInstanceId?: string | null;
  readonly preferredInstanceId: string | null;
}): {
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly coordinatorEntry: ProviderInstanceEntry | null;
  readonly selectedEntry: ProviderInstanceEntry | null;
  readonly defaultModelSelection: ModelSelection | null;
  readonly isHardReadOnly: boolean;
} {
  const entries = providerInstanceEntriesFor(input.providers, input.settings, input.projectId);
  const selectable = entries.filter((entry) => entry.enabled && entry.isAvailable);
  const dedicatedCoordinatorEntry =
    selectable.find(
      (entry) => isCoordinatorProviderEntry(entry) && isHardReadOnlyCoordinatorProvider(entry),
    ) ??
    selectable.find((entry) => isCoordinatorProviderEntry(entry)) ??
    entries.find(
      (entry) => isCoordinatorProviderEntry(entry) && isHardReadOnlyCoordinatorProvider(entry),
    ) ??
    null;
  const coordinatorEntry =
    dedicatedCoordinatorEntry ??
    selectable.find((entry) => isHardReadOnlyCoordinatorProvider(entry)) ??
    entries.find((entry) => isHardReadOnlyCoordinatorProvider(entry)) ??
    null;

  const projectOverrides = input.projectId
    ? input.settings.projectSettingsOverrides[input.projectId]
    : undefined;
  const configuredCoordinatorDefault =
    projectOverrides?.defaultCoordinatorModelSelection !== undefined
      ? projectOverrides.defaultCoordinatorModelSelection
      : (input.settings.defaultCoordinatorModelSelection ?? null);
  const projectDefault = projectOverrides?.defaultModelSelection ?? null;
  const explicit = selectable.find((entry) => entry.instanceId === input.explicitInstanceId);
  const configuredCoordinatorEntry =
    configuredCoordinatorDefault !== null
      ? selectable.find((entry) => entry.instanceId === configuredCoordinatorDefault.instanceId)
      : undefined;
  const projectEntry = selectable.find((entry) => entry.instanceId === projectDefault?.instanceId);
  const preferred =
    input.preferredInstanceId !== null
      ? selectable.find((entry) => entry.instanceId === input.preferredInstanceId)
      : undefined;
  const readyDedicatedCoordinator =
    dedicatedCoordinatorEntry !== null &&
    dedicatedCoordinatorEntry.enabled &&
    dedicatedCoordinatorEntry.isAvailable
      ? dedicatedCoordinatorEntry
      : undefined;
  const projectHardReadOnlyEntry =
    projectEntry !== undefined && isHardReadOnlyCoordinatorProvider(projectEntry)
      ? projectEntry
      : undefined;
  const readyHardReadOnly = selectable.find((entry) => isHardReadOnlyCoordinatorProvider(entry));
  const antigravityFallback = selectable.find((entry) => entry.driverKind === "antigravity");
  const claudeFallback = selectable.find((entry) => entry.driverKind === "claudeAgent");
  const healthyFallback =
    selectable.find(isProviderInstancePickerReady) ?? selectable[0] ?? undefined;

  const coordinatorProjectEntry =
    projectEntry !== undefined && isCoordinatorProviderEntry(projectEntry)
      ? projectEntry
      : undefined;
  const selectedEntry =
    explicit ??
    configuredCoordinatorEntry ??
    coordinatorProjectEntry ??
    preferred ??
    readyDedicatedCoordinator ??
    projectHardReadOnlyEntry ??
    readyHardReadOnly ??
    projectEntry ??
    antigravityFallback ??
    claudeFallback ??
    healthyFallback ??
    null;
  const defaultModel = selectedEntry
    ? getDefaultProviderInstanceModel(input.providers, selectedEntry.instanceId)
    : undefined;
  const defaultModelSelection =
    configuredCoordinatorDefault &&
    configuredCoordinatorDefault.instanceId === selectedEntry?.instanceId
      ? configuredCoordinatorDefault
      : projectDefault && projectDefault.instanceId === selectedEntry?.instanceId
        ? projectDefault
        : selectedEntry && defaultModel
          ? { instanceId: selectedEntry.instanceId, model: defaultModel }
          : null;

  return {
    entries,
    coordinatorEntry,
    selectedEntry,
    defaultModelSelection,
    isHardReadOnly: isHardReadOnlyCoordinatorProvider(selectedEntry ?? undefined),
  };
}

export function isThreadInProjectMembers(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "projectId">,
  memberKeys: ReadonlySet<string>,
): boolean {
  return memberKeys.has(`${thread.environmentId}:${thread.projectId}`);
}

type CoordinatorProviders = ReadonlyMap<
  string,
  ReadonlyMap<
    string,
    Pick<ProviderInstanceEntry, "instanceId" | "displayName" | "enabled"> & {
      readonly driverKind?: ProviderInstanceEntry["driverKind"];
    }
  >
>;

type CoordinatorProviderLookup = ReadonlyMap<
  string,
  ReadonlyMap<string, Pick<ProviderInstanceEntry, "instanceId" | "displayName">>
>;

export function isServerEligibleCoordinatorThread(
  thread: Pick<
    EnvironmentThreadShell | OrchestrationV2ThreadShell,
    "title" | "modelSelection" | "lineage" | "delegatedFrom" | "deletedAt" | "archivedAt"
  >,
  providerEntry: Pick<ProviderInstanceEntry, "instanceId" | "displayName"> | undefined,
): boolean {
  if (
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    thread.lineage.parentThreadId !== null ||
    thread.delegatedFrom != null
  ) {
    return false;
  }
  return (
    isCoordinatorThreadTitle(thread.title) ||
    /coordinator/i.test(thread.modelSelection.instanceId) ||
    (providerEntry !== undefined && isCoordinatorProviderEntry(providerEntry))
  );
}

type CoordinatorThreadShell = Pick<
  EnvironmentThreadShell | OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "title"
  | "modelSelection"
  | "lineage"
  | "delegatedFrom"
  | "deletedAt"
  | "archivedAt"
>;

function isCoordinatorRoot(
  thread: CoordinatorThreadShell & { readonly environmentId: EnvironmentId },
  binding: StoredCoordinatorBinding | null | undefined,
  providers: CoordinatorProviderLookup | undefined,
) {
  if (
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    thread.lineage.parentThreadId !== null ||
    thread.delegatedFrom != null
  )
    return false;
  const entry = providers?.get(thread.environmentId)?.get(thread.modelSelection.instanceId);
  return (
    (binding?.environmentId === thread.environmentId && binding.threadId === thread.id) ||
    isServerEligibleCoordinatorThread(thread, entry)
  );
}

export function selectProjectCoordinatorThreads<
  T extends Pick<
    EnvironmentThreadShell,
    | "id"
    | "environmentId"
    | "projectId"
    | "title"
    | "modelSelection"
    | "lineage"
    | "delegatedFrom"
    | "deletedAt"
    | "archivedAt"
    | "updatedAt"
  >,
>(input: {
  readonly projectThreads: ReadonlyArray<T>;
  readonly storedBinding: StoredCoordinatorBinding | null | undefined;
  readonly providerEntriesByEnvironment: CoordinatorProviderLookup;
}): ReadonlyArray<T> {
  return input.projectThreads
    .filter((thread) =>
      isCoordinatorRoot(thread, input.storedBinding, input.providerEntriesByEnvironment),
    )
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export function selectCoordinatorFamilyMountTargets(input: {
  readonly activeCoordinatorRef: ScopedThreadRef | null;
  readonly projectCoordinators: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "updatedAt">
  >;
  readonly maxCount?: number | undefined;
}): ReadonlyArray<ScopedThreadRef> {
  const limit = Math.max(0, input.maxCount ?? MAX_MOUNTED_COORDINATOR_FAMILIES);
  if (limit === 0) return [];
  const targets: ScopedThreadRef[] = [];
  const seen = new Set<string>();
  const add = (ref: ScopedThreadRef) => {
    if (targets.length >= limit) return;
    const key = scopedThreadKey(ref);
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(ref);
  };
  if (input.activeCoordinatorRef !== null) {
    add(input.activeCoordinatorRef);
  }
  const ordered = input.projectCoordinators.toSorted((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt),
  );
  for (const coordinator of ordered) {
    if (targets.length >= limit) break;
    add(scopeThreadRef(coordinator.environmentId, coordinator.id));
  }
  return targets;
}

export type CoordinatorFamilyReadState = "pending" | "failed" | "settled";

export interface CoordinatorFamilyMountController {
  readonly sync: (targets: ReadonlyArray<ScopedThreadRef>) => void;
  readonly dispose: () => void;
}

/**
 * Mounts thread families for active project Coordinators with a bounded total count and bounded
 * initial-read concurrency, preserving already-mounted families across target updates.
 */
export function createCoordinatorFamilyMountController(input: {
  readonly mount: (ref: ScopedThreadRef) => () => void;
  readonly readState: (ref: ScopedThreadRef) => CoordinatorFamilyReadState;
  readonly subscribeState: (
    ref: ScopedThreadRef,
    listener: (state: CoordinatorFamilyReadState) => void,
  ) => () => void;
  readonly maxCount?: number | undefined;
  readonly maxConcurrency?: number | undefined;
}): CoordinatorFamilyMountController {
  const maxCount = Math.max(0, input.maxCount ?? MAX_MOUNTED_COORDINATOR_FAMILIES);
  const maxConcurrency = Math.max(1, input.maxConcurrency ?? COORDINATOR_FAMILY_MOUNT_CONCURRENCY);
  const mounted = new Map<string, () => void>();
  const inFlight = new Map<string, () => void>();
  let desiredOrder: ReadonlyArray<ScopedThreadRef> = [];
  let desiredKeys = new Set<string>();
  let disposed = false;

  const finishInFlight = (key: string) => {
    const unsubscribe = inFlight.get(key);
    if (unsubscribe === undefined) return;
    inFlight.delete(key);
    unsubscribe();
  };

  const pump = () => {
    if (disposed) return;
    for (const ref of desiredOrder) {
      if (inFlight.size >= maxConcurrency) break;
      const key = scopedThreadKey(ref);
      if (mounted.has(key)) continue;
      const release = input.mount(ref);
      mounted.set(key, release);
      if (input.readState(ref) !== "pending") continue;
      let settledImmediately = false;
      const unsubscribe = input.subscribeState(ref, (state) => {
        if (state === "pending") return;
        settledImmediately = true;
        finishInFlight(key);
        pump();
      });
      if (settledImmediately || input.readState(ref) !== "pending") {
        unsubscribe();
        finishInFlight(key);
      } else {
        inFlight.set(key, unsubscribe);
      }
    }
  };

  return {
    sync: (targets) => {
      if (disposed) return;
      const bounded: ScopedThreadRef[] = [];
      const nextKeys = new Set<string>();
      for (const ref of targets) {
        if (bounded.length >= maxCount) break;
        const key = scopedThreadKey(ref);
        if (nextKeys.has(key)) continue;
        nextKeys.add(key);
        bounded.push(ref);
      }
      desiredOrder = bounded;
      desiredKeys = nextKeys;
      for (const [key, release] of mounted) {
        if (desiredKeys.has(key)) continue;
        finishInFlight(key);
        mounted.delete(key);
        release();
      }
      pump();
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      desiredOrder = [];
      desiredKeys = new Set();
      for (const unsubscribe of inFlight.values()) unsubscribe();
      inFlight.clear();
      for (const release of mounted.values()) release();
      mounted.clear();
    },
  };
}

export function resolveProjectCoordinatorThread(input: {
  readonly projectThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly storedBinding: StoredCoordinatorBinding | null | undefined;
  readonly providerEntriesByEnvironment: CoordinatorProviders;
}): EnvironmentThreadShell | null {
  const { storedBinding, providerEntriesByEnvironment } = input;
  let latest: EnvironmentThreadShell | null = null;
  for (const thread of input.projectThreads) {
    if (!isCoordinatorRoot(thread, storedBinding, providerEntriesByEnvironment)) continue;
    if (
      thread.environmentId === storedBinding?.environmentId &&
      thread.id === storedBinding.threadId
    )
      return thread;
    if (!latest || thread.updatedAt > latest.updatedAt) latest = thread;
  }
  return latest;
}

export interface CoordinatorThreadRouteInput {
  readonly threadRef: ScopedThreadRef;
  readonly threadShell?: CoordinatorThreadShell | null | undefined;
  readonly delegatedFrom?: OrchestrationV2DelegatedFrom | null | undefined;
}

export function resolveCoordinatorHubRouteForThread(
  input: CoordinatorThreadRouteInput & {
    readonly providerEntriesByEnvironment?: CoordinatorProviderLookup | undefined;
    readonly projectGroups: ReadonlyArray<CoordinatorHubProjectGroup>;
    readonly bindings: Readonly<Record<string, StoredCoordinatorBinding>>;
  },
): CoordinatorHubRouteMatch | null {
  const { threadRef, threadShell, delegatedFrom, projectGroups, bindings } = input;
  const projectId = threadShell?.projectId ?? delegatedFrom?.projectId;
  const isBound = (projectKey: string) => {
    const binding = bindings[projectKey];
    return (
      binding?.environmentId === threadRef.environmentId && binding.threadId === threadRef.threadId
    );
  };
  const group = projectGroups.find((candidate) =>
    projectId == null
      ? isBound(candidate.projectKey)
      : candidate.memberProjectRefs.some(
          (ref) => ref.environmentId === threadRef.environmentId && ref.projectId === projectId,
        ),
  );
  if (!group) return null;
  const { projectKey } = group;
  const coordinator = threadShell
    ? isCoordinatorRoot(
        { ...threadShell, environmentId: threadRef.environmentId },
        bindings[projectKey],
        input.providerEntriesByEnvironment,
      )
    : isBound(projectKey) || isCoordinatorThreadTitle(delegatedFrom?.title ?? "");
  return coordinator ? { projectKey, threadRef } : null;
}

export function resolveCoordinatorBindingForEntry(input: {
  readonly group: Pick<SidebarProjectSnapshot, "projectKey" | "memberProjectRefs">;
  readonly threads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId" | "deletedAt" | "archivedAt">
  >;
  readonly existingBinding: StoredCoordinatorBinding | null | undefined;
  readonly latestCoordinator:
    | Pick<EnvironmentThreadShell, "environmentId" | "id">
    | null
    | undefined;
}): CoordinatorEntryResolution {
  if (input.existingBinding) {
    const memberKeys = new Set(
      input.group.memberProjectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`),
    );
    const hasLiveBoundThread = input.threads.some(
      (thread) =>
        thread.environmentId === input.existingBinding?.environmentId &&
        thread.id === input.existingBinding.threadId &&
        thread.deletedAt === null &&
        thread.archivedAt === null &&
        memberKeys.has(`${thread.environmentId}:${thread.projectId}`),
    );
    if (hasLiveBoundThread) return { action: "preserve" };
  }
  if (input.latestCoordinator) {
    return {
      action: "bind",
      threadRef: scopeThreadRef(input.latestCoordinator.environmentId, input.latestCoordinator.id),
    };
  }
  return { action: "create_or_empty" };
}

export interface SidebarCoordinator {
  latest: EnvironmentThreadShell | null;
  threads: EnvironmentThreadShell[];
}

export function resolveCoordinatorThreadStatusDot(
  thread: EnvironmentThreadShell,
  options?: {
    readonly localLastVisitedAtById?: Readonly<Record<string, string>> | undefined;
    readonly activeCoordinatorThreadKey?: string | null | undefined;
  },
): SidebarSectionStatusDot {
  const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const lastVisitedAt = resolveThreadLastVisitedAt(
    thread.lastVisitedAt,
    options?.localLastVisitedAtById?.[threadKey],
  );
  const effectiveRuntime = coordinatorRowRuntime(thread, true, undefined);
  const effectiveThread = {
    ...thread,
    runtime: effectiveRuntime,
    lastVisitedAt,
  };
  const status = resolveThreadListRowStatus(effectiveThread);
  if (
    status === "input" ||
    status === "action" ||
    status === "approval" ||
    status === "request" ||
    status === "limited"
  ) {
    return "attention";
  }
  if (status === "failed") {
    return "failed";
  }
  if (status === "working" || status === "preparing" || status === "waiting") {
    return "working";
  }
  if (status === "ready") {
    const hasPlanReady =
      !thread.hasPendingUserInput &&
      thread.interactionMode === "plan" &&
      isLatestRunSettled(thread.latestRun, effectiveRuntime) &&
      thread.hasActionableProposedPlan;
    if (hasPlanReady) {
      return "attention";
    }
    if (options?.activeCoordinatorThreadKey !== threadKey && hasUnseenCompletion(effectiveThread)) {
      return "unread";
    }
  }
  return null;
}

export function resolveCoordinatorThreadsStatusDot(
  threads: readonly EnvironmentThreadShell[],
  options?: {
    readonly localLastVisitedAtById?: Readonly<Record<string, string>> | undefined;
    readonly activeCoordinatorThreadKey?: string | null | undefined;
  },
): SidebarSectionStatusDot {
  let dot: SidebarSectionStatusDot = null;
  for (const thread of threads) {
    dot = mergeSidebarSectionStatusDot(
      dot,
      resolveCoordinatorThreadStatusDot(thread, {
        localLastVisitedAtById: options?.localLastVisitedAtById,
        activeCoordinatorThreadKey: options?.activeCoordinatorThreadKey,
      }),
    );
    if (dot === "attention") return "attention";
  }
  return dot;
}

export function sidebarCoordinators(
  groups: readonly Pick<
    SidebarProjectSnapshot,
    "projectKey" | "memberProjectRefs" | "archived" | "isScratch"
  >[],
  threads: readonly EnvironmentThreadShell[],
  bindings: Readonly<Record<string, StoredCoordinatorBinding>>,
  providers: CoordinatorProviders,
) {
  const enabledEnvironments = new Set<string>();
  for (const [id, entries] of providers) {
    if (
      [...entries.values()].some(
        (entry) =>
          entry.enabled &&
          (isCoordinatorProviderEntry(entry) ||
            isNativeReadOnlyCoordinatorDriver(entry.driverKind)),
      )
    ) {
      enabledEnvironments.add(id);
    }
  }
  const keys = new Map<string, string>();
  const byProject = new Map<string, SidebarCoordinator>();
  for (const group of groups) {
    if (group.archived || group.isScratch) continue;
    for (const ref of group.memberProjectRefs) {
      keys.set(`${ref.environmentId}:${ref.projectId}`, group.projectKey);
    }
    const primary = group.memberProjectRefs[0];
    if (bindings[group.projectKey] || (primary && enabledEnvironments.has(primary.environmentId))) {
      byProject.set(group.projectKey, { latest: null, threads: [] });
    }
  }
  const hidden: EnvironmentThreadShell[] = [];
  const listed = threads.filter((thread) => {
    const key = keys.get(`${thread.environmentId}:${thread.projectId}`);
    if (!key || !isCoordinatorRoot(thread, bindings[key], providers)) return true;
    hidden.push(thread);
    const project = byProject.get(key) ?? { latest: null, threads: [] };
    if (!project.latest || thread.updatedAt > project.latest.updatedAt) project.latest = thread;
    project.threads.push(thread);
    byProject.set(key, project);
    return false;
  });
  return { byProject, hidden, listed: hidden.length ? listed : threads };
}

export function resolveShellAttention(
  shell: Pick<
    EnvironmentThreadShell,
    "hasPendingApprovals" | "hasPendingUserInput" | "pendingSubagentRequest"
  > | null,
): "approval" | "user_input" | null {
  if (!shell) return null;
  if (shell.hasPendingApprovals || shell.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (shell.hasPendingUserInput || shell.pendingSubagentRequest === "user_input") {
    return "user_input";
  }
  return null;
}

function threadHasActiveWork(
  thread: Pick<EnvironmentThreadShell, "runtime" | "pendingBackgroundTasks" | "remoteWorking">,
): boolean {
  return (
    threadRuntimeIsActive(thread.runtime) ||
    thread.remoteWorking === true ||
    (thread.runtime?.status !== "failed" &&
      backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []))
  );
}

export function resolveShellWatchdogAlert(
  shell: Pick<EnvironmentThreadShell | OrchestrationV2ThreadShell, "watchdog"> | null | undefined,
  active: boolean,
): CoordinatorWorkerWatchdogAlert | null {
  if (!active || shell?.watchdog == null || shell.watchdog.alertedAt === undefined) {
    return null;
  }
  return {
    silentSince: shell.watchdog.silentSince,
    alertedAt: shell.watchdog.alertedAt,
    wakeCount: shell.watchdog.wakeCount,
    exhausted: shell.watchdog.exhausted === true,
    lastWakeAt: shell.watchdog.lastWakeAt ?? null,
  };
}

export function formatWatchdogSilentMinutes(silentSince: string, nowMs: number): number {
  return formatElapsedMinutesSince(silentSince, nowMs);
}

export function classifyWorkerKanbanColumn(input: {
  readonly status: string;
  readonly active: boolean;
  readonly attentionKind: "approval" | "user_input" | null;
}): WorkerKanbanColumn {
  if (input.attentionKind !== null) return "needs_attention";
  if (input.active) return "running";
  if (
    input.status === "failed" ||
    input.status === "cancelled" ||
    input.status === "interrupted" ||
    input.status === "rolled_back"
  ) {
    return "failed";
  }
  return "completed";
}

function cleanSnippet(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const normalized = raw
    .replace(/\[([^\]]+)\]\([^)\s]*(?:\)|$)/g, "$1")
    .replace(/[*`#]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (normalized.length === 0) return null;
  return normalized.length > 160 ? `${normalized.slice(0, 159)}…` : normalized;
}

function extractRawShellTimestamp(value: DateTime.Utc | null | undefined): string | null {
  return value ? DateTime.formatIso(value) : null;
}

function isDescendantOfCoordinator(
  thread: Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "lineage" | "forkedFrom" | "delegatedFrom"
  >,
  coordinatorEnvironmentId: EnvironmentId,
  coordinatorThreadId: ThreadId,
): boolean {
  if (thread.environmentId === coordinatorEnvironmentId && thread.id === coordinatorThreadId) {
    return false;
  }
  if (
    thread.delegatedFrom?.environmentId === coordinatorEnvironmentId &&
    thread.delegatedFrom.threadId === coordinatorThreadId
  ) {
    return true;
  }
  if (thread.environmentId !== coordinatorEnvironmentId) return false;
  if (thread.lineage.rootThreadId === coordinatorThreadId) return true;
  if (thread.lineage.parentThreadId === coordinatorThreadId) return true;
  if (thread.forkedFrom?.type === "run" && thread.forkedFrom.threadId === coordinatorThreadId) {
    return true;
  }
  return false;
}

export function resolveWorkerRemoteState(input: {
  readonly workerEnvironmentId: EnvironmentId;
  readonly hostEnvironmentId: EnvironmentId | null;
  readonly ownEnvironmentsById?: ReadonlyMap<EnvironmentId, WorkerEnvironmentMeta> | undefined;
  readonly linkedEnvironmentLabels?: ReadonlyMap<EnvironmentId, string> | undefined;
  readonly fallbackLabel?: string | null | undefined;
  readonly childShell?: Pick<EnvironmentThreadShell, "connectionPhase"> | null | undefined;
}): {
  readonly isRemote: boolean;
  readonly label: string | null;
  readonly connectionState: WorkerRemoteConnectionState | null;
} {
  if (input.hostEnvironmentId === null || input.workerEnvironmentId === input.hostEnvironmentId) {
    return { isRemote: false, label: null, connectionState: null };
  }
  const own = input.ownEnvironmentsById?.get(input.workerEnvironmentId);
  const linkedLabel = input.linkedEnvironmentLabels?.get(input.workerEnvironmentId);
  const label = own?.label ?? linkedLabel ?? input.fallbackLabel ?? input.workerEnvironmentId;
  let connectionState: WorkerRemoteConnectionState;
  if (own !== undefined) {
    connectionState = own.connected ? "connected" : "offline";
  } else if (input.ownEnvironmentsById === undefined && input.childShell != null) {
    connectionState =
      input.childShell.connectionPhase === "offline" ||
      input.childShell.connectionPhase === "error" ||
      input.childShell.connectionPhase === "available" ||
      input.childShell.connectionPhase === "unsupported"
        ? "offline"
        : "connected";
  } else if (linkedLabel !== undefined) {
    connectionState = "linked";
  } else {
    connectionState = "offline";
  }
  return { isRemote: true, label, connectionState };
}

export function resolveDelegatedCoordinatorDestination(input: {
  readonly delegatedFrom: OrchestrationV2DelegatedFrom | null | undefined;
  readonly currentEnvironmentId: EnvironmentId;
  readonly fallbackEnvironmentLabel?: string | null | undefined;
  readonly parentShell?: Pick<EnvironmentThreadShell, "title" | "projectId"> | null | undefined;
  readonly ownEnvironmentsById?: ReadonlyMap<EnvironmentId, WorkerEnvironmentMeta> | undefined;
  readonly linkedEnvironmentLabels?: ReadonlyMap<EnvironmentId, string> | undefined;
  readonly projectGroups: ReadonlyArray<
    Pick<SidebarProjectSnapshot, "projectKey" | "memberProjectRefs">
  >;
  readonly bindings?: Readonly<Record<string, StoredCoordinatorBinding>> | undefined;
}): RemoteCoordinatorDestination | null {
  const { delegatedFrom } = input;
  if (!delegatedFrom || delegatedFrom.environmentId === input.currentEnvironmentId) return null;
  const own = input.ownEnvironmentsById?.get(delegatedFrom.environmentId);
  const linkedLabel = input.linkedEnvironmentLabels?.get(delegatedFrom.environmentId);
  const environmentLabel =
    own?.label ?? linkedLabel ?? input.fallbackEnvironmentLabel ?? delegatedFrom.environmentId;
  const title =
    input.parentShell?.title.trim() || delegatedFrom.title.trim() || mSource(msg("Coordinator"));
  const initiatorProjectId = delegatedFrom.projectId ?? input.parentShell?.projectId ?? null;
  let matchedProjectKey: string | null = null;
  if (initiatorProjectId !== null) {
    matchedProjectKey =
      input.projectGroups.find((group) =>
        group.memberProjectRefs.some(
          (ref) =>
            ref.environmentId === delegatedFrom.environmentId &&
            ref.projectId === initiatorProjectId,
        ),
      )?.projectKey ?? null;
  }
  if (matchedProjectKey === null && input.bindings) {
    for (const [projectKey, binding] of Object.entries(input.bindings)) {
      if (
        binding.environmentId === delegatedFrom.environmentId &&
        binding.threadId === delegatedFrom.threadId &&
        input.projectGroups.some((group) => group.projectKey === projectKey)
      ) {
        matchedProjectKey = projectKey;
        break;
      }
    }
  }
  const boundMatch =
    matchedProjectKey !== null &&
    input.bindings?.[matchedProjectKey]?.environmentId === delegatedFrom.environmentId &&
    input.bindings[matchedProjectKey]?.threadId === delegatedFrom.threadId;
  const isCoordinator = isCoordinatorThreadTitle(title) || boundMatch;
  return {
    environmentId: delegatedFrom.environmentId,
    threadId: delegatedFrom.threadId,
    title,
    environmentLabel,
    hubProjectKey: matchedProjectKey,
    isCoordinator,
  };
}

function subagentSortTimestamp(subagent: OrchestrationV2Subagent): string {
  return (
    extractRawShellTimestamp(subagent.completedAt) ??
    extractRawShellTimestamp(subagent.startedAt) ??
    ""
  );
}

function isPreferredSubagentRecord(
  candidate: OrchestrationV2Subagent,
  existing: OrchestrationV2Subagent,
  reopenedIds: ReadonlySet<NodeId> | undefined,
): boolean {
  const candidateActive =
    isOrchestrationV2WorkActive(candidate.status) || reopenedIds?.has(candidate.id) === true;
  const existingActive =
    isOrchestrationV2WorkActive(existing.status) || reopenedIds?.has(existing.id) === true;
  if (candidateActive !== existingActive) return candidateActive;
  return subagentSortTimestamp(candidate) >= subagentSortTimestamp(existing);
}

const COLUMN_SORT_PRIORITY: Record<WorkerKanbanColumn, number> = {
  needs_attention: 0,
  running: 1,
  completed: 2,
  failed: 3,
};

export interface CoordinatorSubagentsSource {
  readonly coordinatorRef: ScopedThreadRef;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
}

export function deriveProjectWorkerCards(input: {
  readonly scope: CoordinatorBoardScope;
  readonly coordinatorThread: EnvironmentThreadShell | null;
  readonly coordinatorProjection: ThreadStructure | null;
  /** All active Coordinator threads in the current project, for project-shared desk aggregation. */
  readonly projectCoordinators?: ReadonlyArray<EnvironmentThreadShell> | undefined;
  /** Additional cached subagent lists from other Coordinators in the same project. */
  readonly additionalCoordinatorSubagents?: ReadonlyArray<CoordinatorSubagentsSource> | undefined;
  readonly descendantSubagents: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly topics?: ReadonlyMap<string, readonly TopicTask[]>;
  readonly projectThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly allThreadShellByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly linkedPending?: ReadonlyMap<string, PendingThreadRequests>;
  readonly hostEnvironmentId?: EnvironmentId | null | undefined;
  readonly ownEnvironmentsById?: ReadonlyMap<EnvironmentId, WorkerEnvironmentMeta> | undefined;
  readonly linkedEnvironmentLabels?: ReadonlyMap<EnvironmentId, string> | undefined;
  readonly reopenedRemoteTaskIds?: ReadonlySet<NodeId> | undefined;
}): ReadonlyArray<CoordinatorWorkerCardModel> {
  const { coordinatorThread, coordinatorProjection } = input;
  const hostEnvironmentId = input.hostEnvironmentId ?? coordinatorThread?.environmentId ?? null;
  const projectCoordinatorsByKey = new Map<string, EnvironmentThreadShell>();
  if (coordinatorThread !== null) {
    projectCoordinatorsByKey.set(
      scopedThreadKey(scopeThreadRef(coordinatorThread.environmentId, coordinatorThread.id)),
      coordinatorThread,
    );
  }
  for (const coordinator of input.projectCoordinators ?? []) {
    if (coordinator.deletedAt !== null || coordinator.archivedAt !== null) continue;
    projectCoordinatorsByKey.set(
      scopedThreadKey(scopeThreadRef(coordinator.environmentId, coordinator.id)),
      coordinator,
    );
  }
  const projectCoordinators = [...projectCoordinatorsByKey.values()];
  const coordinatorKeys = new Set(projectCoordinatorsByKey.keys());
  const cardsById = new Map<string, CoordinatorWorkerCardModel>();
  const selectedSubagentByCardId = new Map<string, OrchestrationV2Subagent>();
  const delegatedThreadKeys = new Set<string>();

  const subagentSources: CoordinatorSubagentsSource[] = [];
  if (coordinatorThread !== null && coordinatorProjection !== null) {
    subagentSources.push({
      coordinatorRef: scopeThreadRef(coordinatorThread.environmentId, coordinatorThread.id),
      subagents: coordinatorProjection.subagents,
    });
  }
  for (const extra of input.additionalCoordinatorSubagents ?? []) {
    const key = scopedThreadKey(extra.coordinatorRef);
    if (!coordinatorKeys.has(key)) continue;
    if (
      coordinatorThread !== null &&
      extra.coordinatorRef.environmentId === coordinatorThread.environmentId &&
      extra.coordinatorRef.threadId === coordinatorThread.id
    ) {
      continue;
    }
    subagentSources.push(extra);
  }

  for (const source of subagentSources) {
    const envId: EnvironmentId = source.coordinatorRef.environmentId;
    for (const subagent of source.subagents) {
      if (subagent.assignment?.depth === 2) continue;
      const targetEnvId = subagent.remoteChild?.environmentId ?? envId;
      const targetThreadId = subagent.childThreadId ?? subagent.remoteChild?.threadId ?? null;
      const targetRef = targetThreadId ? scopeThreadRef(targetEnvId, targetThreadId) : null;
      const targetKey = targetRef ? scopedThreadKey(targetRef) : null;
      if (targetKey !== null && coordinatorKeys.has(targetKey)) continue;
      const childShell = targetKey ? (input.allThreadShellByKey.get(targetKey) ?? null) : null;
      if (
        childShell !== null &&
        (childShell.deletedAt !== null || childShell.archivedAt !== null)
      ) {
        continue;
      }
      if (targetKey) delegatedThreadKeys.add(targetKey);

      const cardId = targetKey ?? `subagent:${subagent.id}`;
      const existingSubagent = selectedSubagentByCardId.get(cardId);
      if (
        existingSubagent !== undefined &&
        !isPreferredSubagentRecord(subagent, existingSubagent, input.reopenedRemoteTaskIds)
      ) {
        continue;
      }

      const remoteState = resolveWorkerRemoteState({
        workerEnvironmentId: targetEnvId,
        hostEnvironmentId,
        ownEnvironmentsById: input.ownEnvironmentsById,
        linkedEnvironmentLabels: input.linkedEnvironmentLabels,
        fallbackLabel: subagent.remoteChild?.label ?? null,
        childShell,
      });
      const isReopened = input.reopenedRemoteTaskIds?.has(subagent.id) === true;
      const shellLive =
        childShell !== null &&
        (!remoteState.isRemote || remoteState.connectionState === "connected");
      const shellActive = shellLive ? threadHasActiveWork(childShell) : false;
      const active = shellActive || isReopened || isOrchestrationV2WorkActive(subagent.status);
      const status = isReopened
        ? "running"
        : shellActive
          ? (childShell?.runtime?.status ?? subagent.status)
          : shellLive
            ? (childShell?.latestRun?.status ?? subagent.status)
            : subagent.status;
      const linked = targetKey ? input.linkedPending?.get(targetKey) : undefined;
      const attentionKind = shellLive
        ? resolveShellAttention(childShell)
        : linked?.approvals.length
          ? "approval"
          : linked?.userInputs.length
            ? "user_input"
            : null;
      const watchdogSource = shellLive
        ? childShell
        : subagent.watchdog != null
          ? subagent
          : childShell;
      const watchdogAlert = resolveShellWatchdogAlert(watchdogSource, active);
      const peerOfflineAlert = resolveRemotePeerOfflineAlert(subagent, active);
      const column = classifyWorkerKanbanColumn({ status, active, attentionKind });
      const title =
        childShell?.title.trim() ||
        subagent.title?.trim() ||
        subagent.remoteChild?.title?.trim() ||
        subagent.prompt.trim().split("\n")[0]?.slice(0, 72) ||
        mSource(msg("Worker"));
      const summary = cleanSnippet(
        (shellLive && active && childShell?.source.latestVisibleMessage?.role === "assistant"
          ? childShell.source.latestVisibleMessage.text
          : null) ??
          subagentDetailPreview(subagent) ??
          (childShell?.source.latestVisibleMessage?.role === "assistant"
            ? childShell.source.latestVisibleMessage.text
            : null) ??
          childShell?.runtime?.lastError,
      );
      const updatedAt =
        (shellLive ? childShell?.updatedAt : null) ??
        extractRawShellTimestamp(subagent.completedAt) ??
        extractRawShellTimestamp(subagent.startedAt) ??
        childShell?.updatedAt ??
        null;

      selectedSubagentByCardId.set(cardId, subagent);
      cardsById.set(cardId, {
        id: cardId,
        threadRef: targetRef,
        title,
        column,
        attentionKind,
        watchdogAlert,
        peerOfflineAlert,
        active,
        isDelegatedByCoordinator: true,
        isRemote: remoteState.isRemote,
        remoteEnvironmentLabel: remoteState.label,
        remoteConnectionState: remoteState.connectionState,
        delegatedFrom: childShell?.delegatedFrom ?? null,
        providerInstanceId:
          childShell?.modelSelection.instanceId ?? subagent.providerInstanceId ?? null,
        modelSlug: childShell?.modelSelection.model ?? subagent.model ?? null,
        branch: childShell?.branch ?? null,
        worktreePath: childShell?.worktreePath ?? null,
        summary,
        updatedAt,
        startedAt:
          (shellLive
            ? (childShell?.runtime?.activityStartedAt ?? childShell?.latestRun?.startedAt)
            : null) ??
          extractRawShellTimestamp(subagent.startedAt) ??
          childShell?.latestRun?.startedAt ??
          null,
        completedAt: isReopened
          ? null
          : ((shellLive ? childShell?.latestRun?.completedAt : null) ??
            extractRawShellTimestamp(subagent.completedAt) ??
            childShell?.latestRun?.completedAt ??
            null),
        status,
        hasDiffTarget:
          targetRef !== null &&
          (!remoteState.isRemote || remoteState.connectionState === "connected"),
        pullRequestCount: childShell?.pullRequests.length ?? 0,
        childShell,
        subagent,
      });
    }
  }

  if (coordinatorThread !== null) {
    const envId: EnvironmentId = coordinatorThread.environmentId;
    for (const rawShell of input.descendantSubagents) {
      if (delegationAssignment(rawShell)?.depth === 2) continue;
      if (rawShell.deletedAt !== null || rawShell.archivedAt !== null) continue;
      const ref = scopeThreadRef(envId, rawShell.id);
      const key = scopedThreadKey(ref);
      if (coordinatorKeys.has(key)) continue;
      delegatedThreadKeys.add(key);
      if (cardsById.has(key)) continue;
      const shell = input.allThreadShellByKey.get(key) ?? null;
      const active = shell
        ? threadHasActiveWork(shell)
        : isSubagentShellActive(rawShell) ||
          (rawShell.status !== "failed" &&
            backgroundWorkHoldsCompletion(rawShell.pendingBackgroundTasks ?? []));
      const status = shell?.runtime?.status ?? rawShell.activityRunStatus ?? rawShell.status;
      const attentionKind = resolveShellAttention(shell);
      const watchdogAlert = resolveShellWatchdogAlert(shell ?? rawShell, active);
      cardsById.set(key, {
        id: key,
        threadRef: ref,
        title: shell?.title.trim() || rawShell.title.trim() || mSource(msg("Worker")),
        column: classifyWorkerKanbanColumn({ status, active, attentionKind }),
        attentionKind,
        watchdogAlert,
        peerOfflineAlert: null,
        active,
        isDelegatedByCoordinator: true,
        isRemote: false,
        remoteEnvironmentLabel: null,
        remoteConnectionState: null,
        delegatedFrom: shell?.delegatedFrom ?? rawShell.delegatedFrom ?? null,
        providerInstanceId: rawShell.modelSelection.instanceId,
        modelSlug: rawShell.modelSelection.model,
        branch: rawShell.branch,
        worktreePath: rawShell.worktreePath,
        summary: cleanSnippet(
          rawShell.latestVisibleMessage?.role === "assistant"
            ? rawShell.latestVisibleMessage.text
            : shell?.runtime?.lastError,
        ),
        updatedAt: shell?.updatedAt ?? extractRawShellTimestamp(rawShell.updatedAt),
        startedAt:
          shell?.runtime?.activityStartedAt ??
          extractRawShellTimestamp(rawShell.activityRunStartedAt ?? rawShell.latestRunStartedAt),
        completedAt:
          shell?.latestRun?.completedAt ?? extractRawShellTimestamp(rawShell.latestRunCompletedAt),
        status,
        hasDiffTarget: true,
        pullRequestCount: shell?.pullRequests.length ?? 0,
        childShell: shell,
        subagent: null,
      });
    }
  }

  // Remote workers delegated by any Coordinator in this project may live under a different
  // project on the remote machine. Match synced shells against this project's Coordinators only.
  if (coordinatorKeys.size > 0) {
    for (const [key, thread] of input.allThreadShellByKey) {
      if (delegationAssignment(thread)?.depth === 2) continue;
      if (thread.deletedAt !== null || thread.archivedAt !== null) continue;
      if (coordinatorKeys.has(key) || cardsById.has(key)) continue;
      const delegatedFrom = thread.delegatedFrom;
      if (!delegatedFrom) continue;
      const delegatedFromKey = scopedThreadKey(
        scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId),
      );
      if (!coordinatorKeys.has(delegatedFromKey)) continue;
      delegatedThreadKeys.add(key);
      const ref = scopeThreadRef(thread.environmentId, thread.id);
      const remoteState = resolveWorkerRemoteState({
        workerEnvironmentId: thread.environmentId,
        hostEnvironmentId,
        ownEnvironmentsById: input.ownEnvironmentsById,
        linkedEnvironmentLabels: input.linkedEnvironmentLabels,
        childShell: thread,
      });
      const shellLive = !remoteState.isRemote || remoteState.connectionState === "connected";
      const active = shellLive ? threadHasActiveWork(thread) : false;
      const status = thread.runtime?.status ?? thread.latestRun?.status ?? "idle";
      const attentionKind = shellLive ? resolveShellAttention(thread) : null;
      const watchdogAlert = resolveShellWatchdogAlert(thread, active);
      cardsById.set(key, {
        id: key,
        threadRef: ref,
        title: thread.title.trim() || mSource(msg("Worker")),
        column: classifyWorkerKanbanColumn({ status, active, attentionKind }),
        attentionKind,
        watchdogAlert,
        peerOfflineAlert: null,
        active,
        isDelegatedByCoordinator: true,
        isRemote: remoteState.isRemote,
        remoteEnvironmentLabel: remoteState.label,
        remoteConnectionState: remoteState.connectionState,
        delegatedFrom: thread.delegatedFrom ?? null,
        providerInstanceId: thread.modelSelection.instanceId,
        modelSlug: thread.modelSelection.model,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        summary: cleanSnippet(
          (thread.source.latestVisibleMessage?.role === "assistant"
            ? thread.source.latestVisibleMessage.text
            : null) ?? thread.runtime?.lastError,
        ),
        updatedAt: thread.updatedAt,
        startedAt: thread.runtime?.activityStartedAt ?? thread.latestRun?.startedAt ?? null,
        completedAt: thread.latestRun?.completedAt ?? null,
        status,
        hasDiffTarget: shellLive,
        pullRequestCount: thread.pullRequests.length,
        childShell: thread,
        subagent: null,
      });
    }
  }

  for (const thread of input.projectThreads) {
    if (thread.deletedAt !== null || thread.archivedAt !== null) continue;
    if (delegationAssignment(thread)?.depth === 2) continue;
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    const key = scopedThreadKey(ref);
    if (coordinatorKeys.has(key) || cardsById.has(key)) continue;

    const isDelegated = projectCoordinators.some((coord) =>
      isDescendantOfCoordinator(thread, coord.environmentId, coord.id),
    );
    if (isDelegated) delegatedThreadKeys.add(key);
    if (input.scope === "coordinator" && !isDelegated && !delegatedThreadKeys.has(key)) {
      continue;
    }

    const remoteState = resolveWorkerRemoteState({
      workerEnvironmentId: thread.environmentId,
      hostEnvironmentId,
      ownEnvironmentsById: input.ownEnvironmentsById,
      linkedEnvironmentLabels: input.linkedEnvironmentLabels,
      childShell: thread,
    });
    const shellLive = !remoteState.isRemote || remoteState.connectionState === "connected";
    const active = shellLive ? threadHasActiveWork(thread) : false;
    const status = thread.runtime?.status ?? thread.latestRun?.status ?? "idle";
    const attentionKind = shellLive ? resolveShellAttention(thread) : null;
    const watchdogAlert = resolveShellWatchdogAlert(thread, active);
    cardsById.set(key, {
      id: key,
      threadRef: ref,
      title: thread.title.trim() || mSource(msg("Task")),
      column: classifyWorkerKanbanColumn({ status, active, attentionKind }),
      attentionKind,
      watchdogAlert,
      peerOfflineAlert: null,
      active,
      isDelegatedByCoordinator: isDelegated || delegatedThreadKeys.has(key),
      isRemote: remoteState.isRemote,
      remoteEnvironmentLabel: remoteState.label,
      remoteConnectionState: remoteState.connectionState,
      delegatedFrom: thread.delegatedFrom ?? null,
      providerInstanceId: thread.modelSelection.instanceId,
      modelSlug: thread.modelSelection.model,
      branch: thread.branch,
      worktreePath: thread.worktreePath,
      summary: cleanSnippet(
        (thread.source.latestVisibleMessage?.role === "assistant"
          ? thread.source.latestVisibleMessage.text
          : null) ?? thread.runtime?.lastError,
      ),
      updatedAt: thread.updatedAt,
      startedAt: thread.runtime?.activityStartedAt ?? thread.latestRun?.startedAt ?? null,
      completedAt: thread.latestRun?.completedAt ?? null,
      status,
      hasDiffTarget: shellLive,
      pullRequestCount: thread.pullRequests.length,
      childShell: thread,
      subagent: null,
    });
  }

  for (const [id, topicTasks] of input.topics ?? []) {
    const card = cardsById.get(id);
    if (card) cardsById.set(id, { ...card, topicTasks });
  }
  return [...cardsById.values()].toSorted((left, right) => {
    const priorityDiff = COLUMN_SORT_PRIORITY[left.column] - COLUMN_SORT_PRIORITY[right.column];
    if (priorityDiff !== 0) return priorityDiff;
    return (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "");
  });
}

export interface CoordinatorFilePreviewTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly workspaceRoot: string;
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget: ScopedThreadRef;
}

export interface CoordinatorFilePreviewProjectLike {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly workspaceRoot: string;
}

export function resolveCoordinatorLibraryFilePreviewTarget(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId | null | undefined;
  readonly threadShell?:
    | Pick<
        EnvironmentThreadShell,
        "environmentId" | "id" | "projectId" | "worktreePath" | "deletedAt"
      >
    | null
    | undefined;
  readonly connected: boolean;
  readonly projectGroup: {
    readonly displayName: string;
    readonly memberProjects: ReadonlyArray<CoordinatorFilePreviewProjectLike>;
  } | null;
  readonly allProjects?: ReadonlyArray<CoordinatorFilePreviewProjectLike> | undefined;
  readonly allThreadShellByKey: ReadonlyMap<
    string,
    Pick<
      EnvironmentThreadShell,
      "environmentId" | "id" | "projectId" | "worktreePath" | "deletedAt"
    >
  >;
  readonly projectThreads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "deletedAt" | "archivedAt">
  >;
  readonly coordinatorRef: ScopedThreadRef | null;
}): CoordinatorFilePreviewTarget | null {
  if (input.projectGroup === null || !input.connected) {
    return null;
  }

  const originRef =
    input.threadId != null ? scopeThreadRef(input.environmentId, input.threadId) : null;
  const rawOriginShell =
    input.threadShell !== undefined &&
    input.threadShell !== null &&
    input.threadShell.environmentId === input.environmentId &&
    input.threadShell.id === input.threadId
      ? input.threadShell
      : originRef !== null
        ? (input.allThreadShellByKey.get(scopedThreadKey(originRef)) ?? null)
        : null;
  const originShell =
    rawOriginShell !== null && rawOriginShell.deletedAt === null ? rawOriginShell : null;

  const project =
    originShell !== null
      ? (input.projectGroup.memberProjects.find(
          (candidate) =>
            candidate.environmentId === input.environmentId &&
            candidate.id === originShell.projectId,
        ) ??
        input.allProjects?.find(
          (candidate) =>
            candidate.environmentId === input.environmentId &&
            candidate.id === originShell.projectId,
        ) ??
        input.projectGroup.memberProjects.find(
          (candidate) => candidate.environmentId === input.environmentId,
        ))
      : input.projectGroup.memberProjects.find(
          (candidate) => candidate.environmentId === input.environmentId,
        );

  const originWorktree = originShell?.worktreePath?.trim() ?? "";
  const workspaceRoot =
    originWorktree.length > 0 ? originWorktree : (project?.workspaceRoot.trim() ?? "");
  if (workspaceRoot.length === 0) {
    return null;
  }

  const projectId = project?.id ?? originShell?.projectId;
  if (projectId === undefined) {
    return null;
  }
  const projectName = project?.title || input.projectGroup.displayName;

  const threadRef =
    originShell !== null
      ? scopeThreadRef(originShell.environmentId, originShell.id)
      : input.coordinatorRef !== null && input.coordinatorRef.environmentId === input.environmentId
        ? input.coordinatorRef
        : (() => {
            const envThread = input.projectThreads.find(
              (thread) =>
                thread.environmentId === input.environmentId &&
                thread.deletedAt === null &&
                thread.archivedAt === null,
            );
            return envThread !== undefined
              ? scopeThreadRef(envThread.environmentId, envThread.id)
              : scopeThreadRef(
                  input.environmentId,
                  ThreadId.make(`coordinator-library:${projectId}`),
                );
          })();

  return {
    environmentId: input.environmentId,
    projectId,
    projectName,
    workspaceRoot,
    threadRef,
    composerDraftTarget: input.coordinatorRef ?? threadRef,
  };
}

export function groupWorkerCardsByColumn(cards: ReadonlyArray<CoordinatorWorkerCardModel>): {
  readonly needs_attention: ReadonlyArray<CoordinatorWorkerCardModel>;
  readonly running: ReadonlyArray<CoordinatorWorkerCardModel>;
  readonly completed: ReadonlyArray<CoordinatorWorkerCardModel>;
  readonly failed: ReadonlyArray<CoordinatorWorkerCardModel>;
} {
  const needs_attention: CoordinatorWorkerCardModel[] = [];
  const running: CoordinatorWorkerCardModel[] = [];
  const completed: CoordinatorWorkerCardModel[] = [];
  const failed: CoordinatorWorkerCardModel[] = [];
  for (const card of cards) {
    switch (card.column) {
      case "needs_attention":
        needs_attention.push(card);
        break;
      case "running":
        running.push(card);
        break;
      case "completed":
        completed.push(card);
        break;
      case "failed":
        failed.push(card);
        break;
    }
  }
  return { needs_attention, running, completed, failed };
}

function normalizeWorktreePath(worktreePath: string | null | undefined): string | null {
  const trimmed = worktreePath?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Picks which thread owns the terminal session for a shell code block click in Coordinator Hub:
 * - Cross-environment workers always stay on their own environment/thread (never cross-fire).
 * - Same-environment workers with a distinct worktree stay on their own thread/cwd.
 * - Same-environment workers sharing the Coordinator checkout reuse the Coordinator project terminal.
 */
export function resolveCoordinatorShellTarget(input: {
  readonly sourceRef: ScopedThreadRef;
  readonly coordinatorRef: ScopedThreadRef | null;
  readonly sourceWorktreePath: string | null | undefined;
  readonly coordinatorWorktreePath: string | null | undefined;
}): ScopedThreadRef {
  const { sourceRef, coordinatorRef } = input;
  if (coordinatorRef === null) return sourceRef;
  if (sourceRef.environmentId !== coordinatorRef.environmentId) return sourceRef;
  if (sourceRef.threadId === coordinatorRef.threadId) return coordinatorRef;
  const sourceWorktree = normalizeWorktreePath(input.sourceWorktreePath);
  const coordinatorWorktree = normalizeWorktreePath(input.coordinatorWorktreePath);
  return sourceWorktree !== coordinatorWorktree ? sourceRef : coordinatorRef;
}

export type CoordinatorTerminalDrawerStatus =
  | "no_target"
  | "offline"
  | "no_workspace"
  | "no_permission"
  | "read_only"
  | "ready";

export type CoordinatorTerminalRunStatus =
  | "no_target"
  | "offline"
  | "no_workspace"
  | "no_permission"
  | "ready";

export interface CoordinatorTerminalCapability {
  readonly drawerStatus: CoordinatorTerminalDrawerStatus;
  readonly runStatus: CoordinatorTerminalRunStatus;
  readonly canOpenDrawer: boolean;
  readonly canRunCommand: boolean;
}

export function resolveCoordinatorTerminalCapability(input: {
  readonly hasTarget: boolean;
  readonly connected: boolean;
  readonly hasWorkspace: boolean;
  readonly canReadTerminal: boolean;
  readonly canOperateTerminal: boolean;
}): CoordinatorTerminalCapability {
  if (!input.hasTarget) {
    return {
      drawerStatus: "no_target",
      runStatus: "no_target",
      canOpenDrawer: false,
      canRunCommand: false,
    };
  }
  if (!input.connected) {
    return {
      drawerStatus: "offline",
      runStatus: "offline",
      canOpenDrawer: false,
      canRunCommand: false,
    };
  }
  if (!input.hasWorkspace) {
    return {
      drawerStatus: "no_workspace",
      runStatus: "no_workspace",
      canOpenDrawer: false,
      canRunCommand: false,
    };
  }
  if (input.canOperateTerminal) {
    return {
      drawerStatus: "ready",
      runStatus: "ready",
      canOpenDrawer: true,
      canRunCommand: true,
    };
  }
  if (input.canReadTerminal) {
    return {
      drawerStatus: "read_only",
      runStatus: "no_permission",
      canOpenDrawer: true,
      canRunCommand: false,
    };
  }
  return {
    drawerStatus: "no_permission",
    runStatus: "no_permission",
    canOpenDrawer: false,
    canRunCommand: false,
  };
}

export function coordinatorTerminalWorktreeLabel(
  worktreePath: string | null | undefined,
): string | null {
  const normalized = normalizeWorktreePath(worktreePath);
  if (normalized === null) return null;
  const segments = normalized.split(/[\\/]+/).filter((segment) => segment.length > 0);
  return segments.at(-1) ?? normalized;
}
