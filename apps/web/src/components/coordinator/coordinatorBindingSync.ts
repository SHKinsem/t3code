import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, IsoDateTime, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ProjectCoordinatorBinding } from "@t3tools/contracts/settings";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  hasAllMemberServerConfigsLoaded,
  hasServerConfigsReflectedCoordinatorWrites,
  matchesResolvedCoordinatorThreadBound,
  mergeCoordinatorBindings,
  planCoordinatorBindingWrites,
  resolveServerCoordinatorBinding,
  type CoordinatorBindingProjectGroup,
  type PlannedCoordinatorBindingWrite,
} from "@t3tools/client-runtime/state/coordinator-binding";
import {
  buildProjectGroups,
  selectProjectGroupingSettings,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Option from "effect/Option";
import { getMessages, msg } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useServerConfigs } from "../../state/entities";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { environmentPresentations } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import {
  environmentSession,
  environmentSessionStatesAtom,
  sessionHasScope,
} from "../../state/session";
import { toastManager } from "../ui/toast";
import {
  useCoordinatorHubStore,
  type PendingCoordinatorBindingEntry,
  type StoredCoordinatorBinding,
} from "./coordinatorHubStore";

let nextPendingToken = 1;

const BINDING_SYNC_TIMEOUT_MS = 5_000;
const SAVE_FAILED_TITLE = msg("Could not save Coordinator binding");
const PARTIAL_SYNC_TITLE = msg("Coordinator binding could not sync to all environments");

type CoordinatorServerConfigLike = Pick<ServerConfig, "settings"> & {
  readonly environment?: Pick<ServerConfig["environment"], "capabilities"> | undefined;
};

function extractPendingBindings(
  entries: Readonly<Record<string, PendingCoordinatorBindingEntry>>,
): Record<string, StoredCoordinatorBinding | null> {
  const result: Record<string, StoredCoordinatorBinding | null> = {};
  for (const [key, entry] of Object.entries(entries)) {
    result[key] = entry.binding;
  }
  return result;
}

const environmentConfigProjectionsAtom = environmentAtomList(
  "web-coordinator-config-projections",
  (environmentId: EnvironmentId) =>
    serverEnvironment.configProjection({ environmentId, input: {} }),
);

export interface MemberCoordinatorSyncState {
  /** Authoritative binding from member environments whose config projection is live (never cold-start cache). */
  readonly liveServerBinding: ProjectCoordinatorBinding | null;
  /** True only once every member environment has both a live server config and a settled auth session. */
  readonly memberServerConfigsLoaded: boolean;
}

const EMPTY_MEMBER_SYNC_STATE: MemberCoordinatorSyncState = {
  liveServerBinding: null,
  memberServerConfigsLoaded: false,
};

function sameMemberCoordinatorSyncState(
  left: MemberCoordinatorSyncState,
  right: MemberCoordinatorSyncState,
): boolean {
  return (
    left.memberServerConfigsLoaded === right.memberServerConfigsLoaded &&
    left.liveServerBinding?.environmentId === right.liveServerBinding?.environmentId &&
    left.liveServerBinding?.threadId === right.liveServerBinding?.threadId &&
    left.liveServerBinding?.updatedAt === right.liveServerBinding?.updatedAt
  );
}

const memberCoordinatorSyncAtom = Atom.family((refsKey: string) => {
  const refs =
    refsKey === ""
      ? []
      : refsKey.split("\n").map((pair) => {
          const [environmentId, projectId] = pair.split("\0") as [EnvironmentId, ProjectId];
          return { environmentId, projectId };
        });
  const uniqueEnvIds = [...new Set(refs.map((ref) => ref.environmentId))].toSorted();
  const idsKey = environmentIdsKey(uniqueEnvIds);
  const projectionsAtom = environmentConfigProjectionsAtom(idsKey);
  const sessionsAtom = environmentSessionStatesAtom(idsKey);
  return Atom.make((get): MemberCoordinatorSyncState => {
    if (refs.length === 0) return EMPTY_MEMBER_SYNC_STATE;
    const serverConfigs = get(environmentPresentations.serverConfigsAtom);
    const projections = get(projectionsAtom);
    const sessions = get(sessionsAtom);
    const configSources = new Map<EnvironmentId, "cache" | "live">();
    const liveServerConfigs = new Map<EnvironmentId, CoordinatorServerConfigLike>();
    const readySessionEnvironmentIds = new Set<EnvironmentId>();
    for (let index = 0; index < uniqueEnvIds.length; index += 1) {
      const environmentId = uniqueEnvIds[index]!;
      const projection = AsyncResult.getOrElse(projections[index]!, () => null);
      if (projection !== null) {
        configSources.set(environmentId, projection.source);
        if (projection.source === "live") {
          const config = serverConfigs.get(environmentId);
          if (config !== undefined) {
            liveServerConfigs.set(environmentId, config);
          }
        }
      }
      const session = sessions[index]!;
      if (session._tag === "Success" || sessionDeniesScope(session, AuthSettingsWriteScope)) {
        readySessionEnvironmentIds.add(environmentId);
      }
    }
    return {
      liveServerBinding: resolveServerCoordinatorBinding(refs, liveServerConfigs),
      memberServerConfigsLoaded: hasAllMemberServerConfigsLoaded(refs, serverConfigs, {
        configSources,
        readySessionEnvironmentIds,
      }),
    };
  }).pipe(
    Atom.withEquality(sameMemberCoordinatorSyncState),
    Atom.withLabel(`web-coordinator-member-sync:${refsKey}`),
  );
});

const EMPTY_MEMBER_SYNC_ATOM = Atom.make<MemberCoordinatorSyncState>(EMPTY_MEMBER_SYNC_STATE);

/**
 * Tracks whether all member environments of a project group have live server configs (excluding
 * cold-start `"cache"` snapshots) and settled sessions, alongside the live server binding.
 */
export function useMemberCoordinatorSyncState(
  memberProjectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }>,
): MemberCoordinatorSyncState {
  const key = memberProjectRefs.map((ref) => `${ref.environmentId}\0${ref.projectId}`).join("\n");
  return useAtomValue(key === "" ? EMPTY_MEMBER_SYNC_ATOM : memberCoordinatorSyncAtom(key));
}

function sameProjectGroup(
  left: CoordinatorBindingProjectGroup | undefined,
  right: CoordinatorBindingProjectGroup,
): boolean {
  return (
    left !== undefined &&
    left.projectKey === right.projectKey &&
    left.memberProjectRefs.length === right.memberProjectRefs.length &&
    left.memberProjectRefs.every(
      (ref, index) =>
        ref.environmentId === right.memberProjectRefs[index]!.environmentId &&
        ref.projectId === right.memberProjectRefs[index]!.projectId,
    )
  );
}

// Share one member -> project-group lookup across sidebar rows without rebuilding on thread updates.
const coordinatorProjectGroupByMemberAtom = Atom.family((settings: ProjectGroupingSettings) =>
  Atom.make((get): ReadonlyMap<string, CoordinatorBindingProjectGroup> => {
    const groups = buildProjectGroups({
      projects: get(environmentProjects.projectsAtom),
      settings,
      preferredEnvironmentId: get(primaryEnvironmentIdAtom),
    });
    const previous = Option.getOrNull(
      get.self<ReadonlyMap<string, CoordinatorBindingProjectGroup>>(),
    );
    const byMember = new Map<string, CoordinatorBindingProjectGroup>();
    let unchanged = previous !== null;
    for (const group of groups) {
      if (group.archived || group.representative.isScratch) continue;
      const nextGroup: CoordinatorBindingProjectGroup = {
        projectKey: group.key,
        memberProjectRefs: group.members.map(({ project }) => ({
          environmentId: project.environmentId,
          projectId: project.id,
        })),
      };
      for (const ref of nextGroup.memberProjectRefs) {
        const memberKey = `${ref.environmentId}:${ref.projectId}`;
        const prior = previous?.get(memberKey);
        const kept = sameProjectGroup(prior, nextGroup) ? prior! : nextGroup;
        if (kept !== prior) unchanged = false;
        byMember.set(memberKey, kept);
      }
    }
    return previous !== null && unchanged && byMember.size === previous.size ? previous : byMember;
  }).pipe(Atom.withLabel("web-coordinator-project-groups-by-member")),
);

const EMPTY_PROJECT_GROUP_MAP_ATOM = Atom.make<ReadonlyMap<string, CoordinatorBindingProjectGroup>>(
  new Map(),
).pipe(Atom.withLabel("web-coordinator-project-groups-by-member:empty"));

const EMPTY_SERVER_CONFIGS_ATOM = Atom.make<
  ReadonlyMap<EnvironmentId, CoordinatorServerConfigLike>
>(new Map()).pipe(Atom.withLabel("web-coordinator-server-configs:empty"));

/**
 * Resolves effective project Coordinator bindings during render, preferring server-persisted
 * `projectSettingsOverrides[projectId].activeCoordinator` over browser `localStorage`.
 */
export function useResolvedCoordinatorBindings(
  projectGroups: ReadonlyArray<CoordinatorBindingProjectGroup>,
): Record<string, StoredCoordinatorBinding> {
  const serverConfigs = useServerConfigs();
  const localBindings = useCoordinatorHubStore((state) => state.coordinatorByProjectKey);
  const pendingEntries = useCoordinatorHubStore((state) => state.pendingCoordinatorByProjectKey);
  return mergeCoordinatorBindings({
    projectGroups,
    serverConfigs,
    localBindings,
    pendingBindings: extractPendingBindings(pendingEntries),
  });
}

/**
 * Synchronously resolves effective project Coordinator bindings from the current atom registry
 * and local cache store (used in navigation/notification handlers outside render).
 */
export function readResolvedCoordinatorBindings(
  projectGroups: ReadonlyArray<CoordinatorBindingProjectGroup>,
  registry = appAtomRegistry,
): Record<string, StoredCoordinatorBinding> {
  const serverConfigs = registry.get(environmentPresentations.serverConfigsAtom);
  const state = useCoordinatorHubStore.getState();
  return mergeCoordinatorBindings({
    projectGroups,
    serverConfigs,
    localBindings: state.coordinatorByProjectKey,
    pendingBindings: extractPendingBindings(state.pendingCoordinatorByProjectKey),
  });
}

/**
 * Checks whether `thread` is the active Coordinator for its multi-environment project group,
 * honoring in-flight `pendingCoordinatorByProjectKey`, cross-environment newest server bindings,
 * and local cache fallback while selecting primitives to avoid unrelated sidebar row re-renders.
 */
export function useIsCoordinatorThreadBound(thread: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly id: ThreadId;
  readonly enabled: boolean;
}): boolean {
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const memberKey = `${thread.environmentId}:${thread.projectId}`;
  const projectGroup = useAtomValue(
    thread.enabled
      ? coordinatorProjectGroupByMemberAtom(groupingSettings)
      : EMPTY_PROJECT_GROUP_MAP_ATOM,
    (byMember) => (thread.enabled ? (byMember.get(memberKey) ?? null) : null),
  );
  const serverBindingKey = useAtomValue(
    thread.enabled ? environmentPresentations.serverConfigsAtom : EMPTY_SERVER_CONFIGS_ATOM,
    (configs): string | null => {
      if (!thread.enabled) return null;
      const binding =
        projectGroup !== null
          ? resolveServerCoordinatorBinding(projectGroup.memberProjectRefs, configs)
          : (configs.get(thread.environmentId)?.settings.projectSettingsOverrides[thread.projectId]
              ?.activeCoordinator ?? null);
      return binding === null ? null : `${binding.environmentId}\0${binding.threadId}`;
    },
  );
  return useCoordinatorHubStore((state) => {
    if (!thread.enabled) return false;
    const serverBinding =
      serverBindingKey === null
        ? null
        : (() => {
            const [environmentId, threadId] = serverBindingKey.split("\0") as [
              EnvironmentId,
              ThreadId,
            ];
            return { environmentId, threadId };
          })();
    return matchesResolvedCoordinatorThreadBound({
      thread,
      projectKey: projectGroup?.projectKey ?? null,
      serverBinding,
      localBindings: state.coordinatorByProjectKey,
      pendingBindings: extractPendingBindings(state.pendingCoordinatorByProjectKey),
    });
  });
}

async function notifyCoordinatorBindingFailure(input: {
  readonly partial: boolean;
  readonly error: unknown;
}): Promise<void> {
  const fallbackTitle = input.partial
    ? "Coordinator binding could not sync to all environments"
    : "Could not save Coordinator binding";
  let title = fallbackTitle;
  let description: string | undefined;
  try {
    const m = await getMessages();
    title = m(input.partial ? PARTIAL_SYNC_TITLE : SAVE_FAILED_TITLE);
    if (input.error instanceof Error) {
      description = errorDisplayMessage(input.error, m) ?? input.error.message;
    }
  } catch {
    if (input.error instanceof Error) {
      description = input.error.message;
    }
  }
  toastManager.add({
    type: input.partial ? "warning" : "error",
    title,
    ...(description ? { description } : {}),
  });
}

async function waitForCoordinatorBindingSync(input: {
  readonly registry: typeof appAtomRegistry;
  readonly serverConfigsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, CoordinatorServerConfigLike>>;
  readonly projectKey: string;
  readonly token: number;
  readonly writes: ReadonlyArray<PlannedCoordinatorBindingWrite>;
  readonly binding: StoredCoordinatorBinding | null;
  readonly timeoutMs: number;
}): Promise<boolean> {
  const isSuperseded = () =>
    useCoordinatorHubStore.getState().pendingCoordinatorByProjectKey[input.projectKey]?.token !==
    input.token;
  const isReflected = (configs: ReadonlyMap<EnvironmentId, CoordinatorServerConfigLike>) =>
    hasServerConfigsReflectedCoordinatorWrites({
      serverConfigs: configs,
      writes: input.writes,
      binding: input.binding,
    });

  if (isSuperseded()) return false;
  if (isReflected(input.registry.get(input.serverConfigsAtom))) return true;

  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let timeoutId: ReturnType<typeof globalThis.setTimeout> | null = null;
    let unsubAtom: (() => void) | null = null;
    let unsubStore: (() => void) | null = null;
    let cleanupWhenReady = false;

    const finish = (synced: boolean) => {
      if (settled) return;
      settled = true;
      if (timeoutId !== null) {
        globalThis.clearTimeout(timeoutId);
      }
      if (unsubAtom === null || unsubStore === null) {
        cleanupWhenReady = true;
      }
      unsubAtom?.();
      unsubStore?.();
      resolve(synced);
    };

    unsubAtom = input.registry.subscribe(input.serverConfigsAtom, (configs) => {
      if (isSuperseded()) {
        finish(false);
      } else if (isReflected(configs)) {
        finish(true);
      }
    });
    unsubStore = useCoordinatorHubStore.subscribe(() => {
      if (isSuperseded()) {
        finish(false);
      }
    });

    if (cleanupWhenReady) {
      unsubAtom();
      unsubStore();
      return;
    }

    // Close the gap between the initial read and subscription registration.
    if (isSuperseded()) {
      finish(false);
      return;
    }
    if (isReflected(input.registry.get(input.serverConfigsAtom))) {
      finish(true);
      return;
    }

    timeoutId = globalThis.setTimeout(() => {
      finish(false);
    }, input.timeoutMs);
  });
}

/**
 * Persists a project's Coordinator binding to capable, writable member environments, holding the
 * pending overlay until `serverConfigsAtom` syncs and rolling back with an error toast on failure.
 */
export async function persistProjectCoordinatorBinding(input: {
  readonly projectKey: string;
  readonly memberProjectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }>;
  readonly threadRef: ScopedThreadRef | null;
  readonly registry?: typeof appAtomRegistry;
  readonly reportError?: boolean | undefined;
  readonly onError?: ((error: unknown) => void) | undefined;
  readonly syncTimeoutMs?: number | undefined;
  readonly serverConfigsAtom?: Atom.Atom<ReadonlyMap<EnvironmentId, CoordinatorServerConfigLike>>;
  readonly writableEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
  readonly writePatch?: (
    write: PlannedCoordinatorBindingWrite,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
}): Promise<boolean> {
  const registry = input.registry ?? appAtomRegistry;
  const serverConfigsAtom = input.serverConfigsAtom ?? environmentPresentations.serverConfigsAtom;
  const store = useCoordinatorHubStore.getState();
  const previousLocal = store.coordinatorByProjectKey[input.projectKey];
  const token = nextPendingToken++;
  if (input.threadRef === null) {
    store.clearProjectCoordinator(input.projectKey);
  } else {
    store.setProjectCoordinator(input.projectKey, input.threadRef);
  }
  store.setPendingProjectCoordinator(input.projectKey, input.threadRef, token);

  const serverConfigs = registry.get(serverConfigsAtom);
  let writableEnvironmentIds = input.writableEnvironmentIds;
  if (writableEnvironmentIds === undefined) {
    const writable = new Set<EnvironmentId>();
    for (const ref of input.memberProjectRefs) {
      const session = registry.get(environmentSession.sessionStateAtom(ref.environmentId));
      if (sessionHasScope(session, AuthSettingsWriteScope)) {
        writable.add(ref.environmentId);
      }
    }
    writableEnvironmentIds = writable;
  }
  const writes = planCoordinatorBindingWrites({
    memberProjectRefs: input.memberProjectRefs,
    serverConfigs,
    writableEnvironmentIds,
    binding: input.threadRef,
    updatedAt: input.threadRef === null ? undefined : IsoDateTime.make(new Date().toISOString()),
  });

  if (writes.length === 0) {
    useCoordinatorHubStore.getState().clearPendingProjectCoordinator(input.projectKey, token);
    return true;
  }

  const executeWrite =
    input.writePatch ??
    ((write: PlannedCoordinatorBindingWrite) =>
      runAtomCommand(
        registry,
        serverEnvironment.updateSettings,
        { environmentId: write.environmentId, input: { patch: write.patch } },
        { label: "persist project coordinator binding", reportFailure: false, reportDefect: false },
      ));

  const settled = await Promise.all(
    writes.map(async (write) => {
      try {
        const result = await executeWrite(write);
        return { write, result, thrown: null as unknown };
      } catch (thrown) {
        return { write, result: null, thrown };
      }
    }),
  );

  const isTokenCurrent = () =>
    useCoordinatorHubStore.getState().pendingCoordinatorByProjectKey[input.projectKey]?.token ===
    token;

  if (!isTokenCurrent()) {
    return false;
  }

  const succeededWrites: PlannedCoordinatorBindingWrite[] = [];
  const failures: unknown[] = [];
  for (const entry of settled) {
    if (entry.result !== null && entry.result._tag === "Success") {
      succeededWrites.push(entry.write);
    } else if (entry.thrown !== null) {
      failures.push(entry.thrown);
    } else if (entry.result !== null && !isAtomCommandInterrupted(entry.result)) {
      failures.push(squashAtomCommandFailure(entry.result));
    }
  }

  if (succeededWrites.length === 0) {
    const latestStore = useCoordinatorHubStore.getState();
    if (previousLocal !== undefined) {
      latestStore.setProjectCoordinator(input.projectKey, previousLocal);
    } else {
      latestStore.clearProjectCoordinator(input.projectKey);
    }
    latestStore.clearPendingProjectCoordinator(input.projectKey, token);
    if (failures.length > 0) {
      const error = failures[0];
      input.onError?.(error);
      if (input.reportError !== false) {
        void notifyCoordinatorBindingFailure({ partial: false, error });
      }
    }
    return false;
  }

  if (failures.length > 0) {
    const error = failures[0];
    input.onError?.(error);
    if (input.reportError !== false) {
      void notifyCoordinatorBindingFailure({ partial: true, error });
    }
  }

  await waitForCoordinatorBindingSync({
    registry,
    serverConfigsAtom,
    projectKey: input.projectKey,
    token,
    writes: succeededWrites,
    binding:
      input.threadRef === null
        ? null
        : {
            environmentId: EnvironmentId.make(input.threadRef.environmentId),
            threadId: ThreadId.make(input.threadRef.threadId),
          },
    timeoutMs: input.syncTimeoutMs ?? BINDING_SYNC_TIMEOUT_MS,
  });

  useCoordinatorHubStore.getState().clearPendingProjectCoordinator(input.projectKey, token);
  return failures.length === 0;
}
