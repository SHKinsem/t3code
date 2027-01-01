import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  IsoDateTime,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  mergeCoordinatorBindings,
  planCoordinatorBindingWrites,
  type CoordinatorBindingProjectGroup,
} from "@t3tools/client-runtime/state/coordinator-binding";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useServerConfigs } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { sessionHasScope, environmentSession } from "../../state/session";
import {
  useCoordinatorHubStore,
  type PendingCoordinatorBindingEntry,
  type StoredCoordinatorBinding,
} from "./coordinatorHubStore";

let nextPendingToken = 1;

function extractPendingBindings(
  entries: Readonly<Record<string, PendingCoordinatorBindingEntry>>,
): Record<string, StoredCoordinatorBinding | null> {
  const result: Record<string, StoredCoordinatorBinding | null> = {};
  for (const [key, entry] of Object.entries(entries)) {
    result[key] = entry.binding;
  }
  return result;
}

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
 * Lightweight check for sidebar thread rows without subscribing to every project group:
 * returns true if `thread` is bound on its own server project override or in the local hub cache.
 */
export function useIsCoordinatorThreadBound(thread: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly id: ThreadId;
  readonly enabled: boolean;
}): boolean {
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(thread.environmentId));
  const localBound = useCoordinatorHubStore(
    (state) =>
      thread.enabled &&
      Object.values(state.coordinatorByProjectKey).some(
        (binding) =>
          binding.environmentId === thread.environmentId && binding.threadId === thread.id,
      ),
  );
  if (!thread.enabled) return false;
  const serverBinding =
    serverConfig?.settings.projectSettingsOverrides[thread.projectId]?.activeCoordinator;
  if (serverBinding !== undefined) {
    return (
      serverBinding.environmentId === thread.environmentId && serverBinding.threadId === thread.id
    );
  }
  return localBound;
}

/**
 * Updates the browser cache immediately and persists the project's active Coordinator binding
 * to every capable, writable member environment via `server.updateSettings`.
 * Older servers without `projectCoordinatorBinding` or sessions without `settings:write`
 * degrade silently to the local browser cache.
 */
export function persistProjectCoordinatorBinding(input: {
  readonly projectKey: string;
  readonly memberProjectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }>;
  readonly threadRef: ScopedThreadRef;
  readonly registry?: typeof appAtomRegistry;
}): void {
  const registry = input.registry ?? appAtomRegistry;
  const store = useCoordinatorHubStore.getState();
  const token = nextPendingToken++;
  store.setProjectCoordinator(input.projectKey, input.threadRef);
  store.setPendingProjectCoordinator(input.projectKey, input.threadRef, token);

  const serverConfigs = registry.get(environmentPresentations.serverConfigsAtom);
  const writableEnvironmentIds = new Set<EnvironmentId>();
  for (const ref of input.memberProjectRefs) {
    const session = registry.get(environmentSession.sessionStateAtom(ref.environmentId));
    if (sessionHasScope(session, AuthSettingsWriteScope)) {
      writableEnvironmentIds.add(ref.environmentId);
    }
  }
  const writes = planCoordinatorBindingWrites({
    memberProjectRefs: input.memberProjectRefs,
    serverConfigs,
    writableEnvironmentIds,
    binding: input.threadRef,
    updatedAt: IsoDateTime.make(new Date().toISOString()),
  });

  if (writes.length === 0) {
    useCoordinatorHubStore.getState().clearPendingProjectCoordinator(input.projectKey, token);
    return;
  }

  void Promise.allSettled(
    writes.map((write) =>
      runAtomCommand(
        registry,
        serverEnvironment.updateSettings,
        { environmentId: write.environmentId, input: { patch: write.patch } },
        { label: "persist project coordinator binding", reportFailure: false, reportDefect: false },
      ),
    ),
  ).finally(() => {
    useCoordinatorHubStore.getState().clearPendingProjectCoordinator(input.projectKey, token);
  });
}
