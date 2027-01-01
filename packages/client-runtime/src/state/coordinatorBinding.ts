import type {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RemotePeerAlert,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ProjectCoordinatorBinding, ServerSettingsPatch } from "@t3tools/contracts/settings";

export interface CoordinatorBindingRef {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface CoordinatorBindingProjectGroup {
  readonly projectKey: string;
  readonly memberProjectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }>;
}

type ServerConfigLike = Pick<ServerConfig, "settings"> & {
  readonly environment?: Pick<ServerConfig["environment"], "capabilities"> | undefined;
};

function bindingUpdatedAtMs(binding: ProjectCoordinatorBinding): number {
  if (binding.updatedAt === undefined) return 0;
  const parsed = Date.parse(binding.updatedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Picks the authoritative server-persisted Coordinator binding for a project group across its
 * member environments. When multiple member environments hold bindings, the newest `updatedAt`
 * wins; ties preserve member order (primary environment first).
 */
export function resolveServerCoordinatorBinding(
  memberProjectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }>,
  serverConfigs: ReadonlyMap<EnvironmentId, ServerConfigLike>,
): ProjectCoordinatorBinding | null {
  let winner: ProjectCoordinatorBinding | null = null;
  let winnerMs = -1;
  for (const ref of memberProjectRefs) {
    const candidate = serverConfigs.get(ref.environmentId)?.settings.projectSettingsOverrides[
      ref.projectId
    ]?.activeCoordinator;
    if (candidate === undefined) continue;
    const ms = bindingUpdatedAtMs(candidate);
    if (winner === null || ms > winnerMs) {
      winner = candidate;
      winnerMs = ms;
    }
  }
  return winner;
}

/**
 * Merges project Coordinator bindings with server persistence as the source of truth:
 * 1. Active in-flight local optimistic writes (`pendingBindings`, never persisted across reloads)
 * 2. Server-persisted `projectSettingsOverrides[projectId].activeCoordinator`
 * 3. Browser/device local cache (`localBindings`) as pre-load / offline / legacy-server fallback
 */
export function mergeCoordinatorBindings(input: {
  readonly projectGroups: ReadonlyArray<CoordinatorBindingProjectGroup>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, ServerConfigLike>;
  readonly localBindings: Readonly<Record<string, CoordinatorBindingRef>>;
  readonly pendingBindings?: Readonly<Record<string, CoordinatorBindingRef | null>> | undefined;
}): Record<string, CoordinatorBindingRef> {
  const merged: Record<string, CoordinatorBindingRef> = { ...input.localBindings };
  for (const group of input.projectGroups) {
    if (
      input.pendingBindings !== undefined &&
      Object.hasOwn(input.pendingBindings, group.projectKey)
    ) {
      const pending = input.pendingBindings[group.projectKey];
      if (pending === null) {
        delete merged[group.projectKey];
      } else if (pending !== undefined) {
        merged[group.projectKey] = {
          environmentId: pending.environmentId,
          threadId: pending.threadId,
        };
      }
      continue;
    }
    const serverBinding = resolveServerCoordinatorBinding(
      group.memberProjectRefs,
      input.serverConfigs,
    );
    if (serverBinding !== null) {
      merged[group.projectKey] = {
        environmentId: serverBinding.environmentId,
        threadId: serverBinding.threadId,
      };
    }
  }
  return merged;
}

export interface MemberServerConfigReadiness {
  /**
   * Projection source per environment (`"live"` vs cold-start `"cache"`).
   * Only `"live"` snapshots count as loaded for server backfill decisions.
   */
  readonly configSources: ReadonlyMap<EnvironmentId, "cache" | "live">;
  /**
   * Environments whose auth session state has settled (resolved or explicitly denied),
   * so write scopes (`settings:write`) are authoritative before attempting backfill.
   */
  readonly readySessionEnvironmentIds: ReadonlySet<EnvironmentId>;
}

/**
 * True only when every member environment has a live server config (excluding `"cache"`)
 * and a settled auth session, so backfill never overwrites another machine's binding.
 */
export function hasAllMemberServerConfigsLoaded(
  memberProjectRefs: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
  serverConfigs: ReadonlyMap<EnvironmentId, ServerConfigLike>,
  readiness: MemberServerConfigReadiness,
): boolean {
  return (
    memberProjectRefs.length > 0 &&
    memberProjectRefs.every(
      (ref) =>
        serverConfigs.has(ref.environmentId) &&
        readiness.configSources.get(ref.environmentId) === "live" &&
        readiness.readySessionEnvironmentIds.has(ref.environmentId),
    )
  );
}

/**
 * Whether `serverConfigs` has received the synced snapshot reflecting all succeeded
 * `setProjectCoordinator` writes for `binding`. Used to hold optimistic pending entries
 * until `serverConfigsAtom` catches up and prevent revert flicker or localStorage rewrites.
 */
export function hasServerConfigsReflectedCoordinatorWrites(input: {
  readonly serverConfigs: ReadonlyMap<EnvironmentId, ServerConfigLike>;
  readonly writes: ReadonlyArray<PlannedCoordinatorBindingWrite>;
  readonly binding: CoordinatorBindingRef | null;
}): boolean {
  return input.writes.every((write) => {
    const target = write.patch.setProjectCoordinator;
    if (target === undefined) return true;
    const active = input.serverConfigs.get(write.environmentId)?.settings.projectSettingsOverrides[
      target.projectId
    ]?.activeCoordinator;
    if (input.binding === null) {
      return active === undefined;
    }
    return (
      active?.environmentId === input.binding.environmentId &&
      active.threadId === input.binding.threadId
    );
  });
}

function sameCoordinatorBindingRef(
  binding: CoordinatorBindingRef | null | undefined,
  thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId },
): boolean {
  return (
    binding != null &&
    binding.environmentId === thread.environmentId &&
    binding.threadId === thread.id
  );
}

/**
 * Shared predicate for checking whether `thread` is the active Coordinator given an already
 * resolved `serverBinding` (either across a project group's members or the thread's own project),
 * honoring `pendingBindings` and `localBindings` in the same precedence order as
 * `mergeCoordinatorBindings`.
 */
export function matchesResolvedCoordinatorThreadBound(input: {
  readonly thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId };
  readonly projectKey: string | null;
  readonly serverBinding: CoordinatorBindingRef | null;
  readonly localBindings: Readonly<Record<string, CoordinatorBindingRef>>;
  readonly pendingBindings?: Readonly<Record<string, CoordinatorBindingRef | null>> | undefined;
}): boolean {
  if (input.projectKey !== null) {
    if (
      input.pendingBindings !== undefined &&
      Object.hasOwn(input.pendingBindings, input.projectKey)
    ) {
      return sameCoordinatorBindingRef(input.pendingBindings[input.projectKey], input.thread);
    }
    if (input.serverBinding !== null) {
      return sameCoordinatorBindingRef(input.serverBinding, input.thread);
    }
    return sameCoordinatorBindingRef(input.localBindings[input.projectKey], input.thread);
  }

  if (input.pendingBindings !== undefined) {
    for (const pending of Object.values(input.pendingBindings)) {
      if (sameCoordinatorBindingRef(pending, input.thread)) return true;
    }
  }
  if (input.serverBinding !== null) {
    return sameCoordinatorBindingRef(input.serverBinding, input.thread);
  }
  for (const [key, binding] of Object.entries(input.localBindings)) {
    if (input.pendingBindings !== undefined && Object.hasOwn(input.pendingBindings, key)) {
      continue;
    }
    if (sameCoordinatorBindingRef(binding, input.thread)) return true;
  }
  return false;
}

/**
 * Resolves whether `thread` is the active Coordinator for its multi-environment project group
 * (or own project when ungrouped), honoring `pendingBindings`, newest cross-environment server
 * bindings, and `localBindings` fallback.
 */
export function isCoordinatorThreadBound(input: {
  readonly thread: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly id: ThreadId;
  };
  readonly projectGroup: CoordinatorBindingProjectGroup | null;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, ServerConfigLike>;
  readonly localBindings: Readonly<Record<string, CoordinatorBindingRef>>;
  readonly pendingBindings?: Readonly<Record<string, CoordinatorBindingRef | null>> | undefined;
}): boolean {
  const serverBinding =
    input.projectGroup !== null
      ? resolveServerCoordinatorBinding(input.projectGroup.memberProjectRefs, input.serverConfigs)
      : (input.serverConfigs.get(input.thread.environmentId)?.settings.projectSettingsOverrides[
          input.thread.projectId
        ]?.activeCoordinator ?? null);
  return matchesResolvedCoordinatorThreadBound({
    thread: input.thread,
    projectKey: input.projectGroup?.projectKey ?? null,
    serverBinding,
    localBindings: input.localBindings,
    pendingBindings: input.pendingBindings,
  });
}

export interface PlannedCoordinatorBindingWrite {
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
}

/**
 * Plans server settings patches to persist (or clear) a project group's active Coordinator binding
 * on every capable, writable member environment. Older servers lacking `projectCoordinatorBinding`
 * are skipped cleanly so they degrade to local cache without rejecting unknown patch keys.
 */
export function planCoordinatorBindingWrites(input: {
  readonly memberProjectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, ServerConfigLike>;
  readonly writableEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly binding: CoordinatorBindingRef | null;
  readonly updatedAt?: IsoDateTime | undefined;
}): ReadonlyArray<PlannedCoordinatorBindingWrite> {
  const persisted: ProjectCoordinatorBinding | null =
    input.binding === null
      ? null
      : {
          environmentId: input.binding.environmentId,
          threadId: input.binding.threadId,
          ...(input.updatedAt === undefined ? {} : { updatedAt: input.updatedAt }),
        };
  const writes: PlannedCoordinatorBindingWrite[] = [];
  for (const ref of input.memberProjectRefs) {
    if (!input.writableEnvironmentIds.has(ref.environmentId)) continue;
    const config = input.serverConfigs.get(ref.environmentId);
    if (config?.environment?.capabilities.projectCoordinatorBinding !== true) continue;
    const current = config.settings.projectSettingsOverrides[ref.projectId]?.activeCoordinator;
    if (
      (persisted === null && current === undefined) ||
      (persisted !== null &&
        current?.environmentId === persisted.environmentId &&
        current?.threadId === persisted.threadId)
    ) {
      continue;
    }
    writes.push({
      environmentId: ref.environmentId,
      patch: {
        setProjectCoordinator: {
          projectId: ref.projectId,
          binding: persisted,
        },
      },
    });
  }
  return writes;
}

export interface RemotePeerOfflineAlertView {
  readonly unreachableSince: string;
  readonly alertedAt: string;
  readonly failureCount: number;
  readonly reason: string | null;
}

/**
 * Projects a remote subagent's peer-offline alert for UI display only while the task is active.
 */
export function resolveRemotePeerOfflineAlert(
  subagent: Pick<OrchestrationV2Subagent, "remoteChild"> | null | undefined,
  active: boolean,
): RemotePeerOfflineAlertView | null {
  const alert: OrchestrationV2RemotePeerAlert | undefined = subagent?.remoteChild?.peerOfflineAlert;
  if (!active || alert === undefined) return null;
  return {
    unreachableSince: alert.unreachableSince,
    alertedAt: alert.alertedAt,
    failureCount: alert.failureCount,
    reason: alert.reason ?? null,
  };
}

export function formatElapsedMinutesSince(sinceIso: string, nowMs: number): number {
  const sinceMs = Date.parse(sinceIso);
  if (!Number.isFinite(sinceMs)) return 1;
  return Math.max(1, Math.floor(Math.max(0, nowMs - sinceMs) / 60_000));
}
