import { EnvironmentId, IsoDateTime, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "../ui/toast";
import {
  persistProjectCoordinatorBinding,
  readResolvedCoordinatorBindings,
} from "./coordinatorBindingSync";
import { useCoordinatorHubStore } from "./coordinatorHubStore";

const ENV_LAPTOP = EnvironmentId.make("env-laptop");
const ENV_BOX = EnvironmentId.make("env-box");
const PROJ_LAPTOP = ProjectId.make("proj-laptop");
const PROJ_BOX = ProjectId.make("proj-box");
const PROJECT_KEY = "repo:coord-sync-test";

function makeServerConfig(overrides: typeof DEFAULT_SERVER_SETTINGS.projectSettingsOverrides = {}) {
  return {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: overrides,
    },
    environment: {
      capabilities: {
        repositoryIdentity: true,
        projectCoordinatorBinding: true,
      },
    },
  };
}

describe("persistProjectCoordinatorBinding", () => {
  let toastAdd: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    toastAdd = vi.spyOn(toastManager, "add").mockImplementation(() => "" as never);
    useCoordinatorHubStore.setState({
      coordinatorByProjectKey: {},
      pendingCoordinatorByProjectKey: {},
    });
  });

  afterEach(() => {
    toastAdd.mockRestore();
  });

  it("holds pending binding until serverConfigsAtom receives the synced snapshot", async () => {
    const oldThread = ThreadId.make("coord-old");
    const nextThread = ThreadId.make("coord-next");
    const registry = AtomRegistry.make();
    const serverConfigsAtom = Atom.make(
      new Map([
        [
          ENV_LAPTOP,
          makeServerConfig({
            [PROJ_LAPTOP]: {
              activeCoordinator: {
                environmentId: ENV_LAPTOP,
                threadId: oldThread,
                updatedAt: IsoDateTime.make("2026-12-21T09:00:00.000Z"),
              },
            },
          }),
        ],
      ]),
    );

    useCoordinatorHubStore.getState().setProjectCoordinator(PROJECT_KEY, {
      environmentId: ENV_LAPTOP,
      threadId: oldThread,
    });

    const rpcResolved = Promise.withResolvers<void>();
    const persistPromise = persistProjectCoordinatorBinding({
      projectKey: PROJECT_KEY,
      memberProjectRefs: [{ environmentId: ENV_LAPTOP, projectId: PROJ_LAPTOP }],
      threadRef: { environmentId: ENV_LAPTOP, threadId: nextThread },
      registry,
      serverConfigsAtom,
      writableEnvironmentIds: new Set([ENV_LAPTOP]),
      syncTimeoutMs: 2_000,
      writePatch: async () => {
        rpcResolved.resolve();
        return AsyncResult.success({});
      },
    });

    // Wait for the RPC call itself to settle while serverConfigsAtom still has oldThread.
    await rpcResolved.promise;
    await Promise.resolve();
    await Promise.resolve();

    // Pending MUST remain active so resolved bindings do not flicker back to oldThread.
    const stateBeforeSync = useCoordinatorHubStore.getState();
    expect(stateBeforeSync.pendingCoordinatorByProjectKey[PROJECT_KEY]?.binding).toEqual({
      environmentId: ENV_LAPTOP,
      threadId: nextThread,
    });
    expect(stateBeforeSync.coordinatorByProjectKey[PROJECT_KEY]).toEqual({
      environmentId: ENV_LAPTOP,
      threadId: nextThread,
    });

    // Deliver the synced settings snapshot into serverConfigsAtom -> pending clears cleanly.
    registry.set(
      serverConfigsAtom,
      new Map([
        [
          ENV_LAPTOP,
          makeServerConfig({
            [PROJ_LAPTOP]: {
              activeCoordinator: {
                environmentId: ENV_LAPTOP,
                threadId: nextThread,
                updatedAt: IsoDateTime.make("2026-12-21T10:00:00.000Z"),
              },
            },
          }),
        ],
      ]),
    );

    await expect(persistPromise).resolves.toBe(true);
    expect(
      useCoordinatorHubStore.getState().pendingCoordinatorByProjectKey[PROJECT_KEY],
    ).toBeUndefined();
    expect(useCoordinatorHubStore.getState().coordinatorByProjectKey[PROJECT_KEY]).toEqual({
      environmentId: ENV_LAPTOP,
      threadId: nextThread,
    });
    expect(toastAdd).not.toHaveBeenCalled();
  });

  it("rolls back local cache and reports an error when all server writes fail", async () => {
    const oldThread = ThreadId.make("coord-old");
    const failedThread = ThreadId.make("coord-failed");
    const registry = AtomRegistry.make();
    const serverConfigsAtom = Atom.make(
      new Map([
        [
          ENV_LAPTOP,
          makeServerConfig({
            [PROJ_LAPTOP]: {
              activeCoordinator: {
                environmentId: ENV_LAPTOP,
                threadId: oldThread,
              },
            },
          }),
        ],
      ]),
    );

    useCoordinatorHubStore.getState().setProjectCoordinator(PROJECT_KEY, {
      environmentId: ENV_LAPTOP,
      threadId: oldThread,
    });
    const onError = vi.fn();

    const ok = await persistProjectCoordinatorBinding({
      projectKey: PROJECT_KEY,
      memberProjectRefs: [{ environmentId: ENV_LAPTOP, projectId: PROJ_LAPTOP }],
      threadRef: { environmentId: ENV_LAPTOP, threadId: failedThread },
      registry,
      serverConfigsAtom,
      writableEnvironmentIds: new Set([ENV_LAPTOP]),
      onError,
      writePatch: async () => AsyncResult.failure(Cause.fail(new Error("Settings locked"))),
    });

    expect(ok).toBe(false);
    expect(
      useCoordinatorHubStore.getState().pendingCoordinatorByProjectKey[PROJECT_KEY],
    ).toBeUndefined();
    // Local cache rolled back to the prior binding instead of staying on the failed write.
    expect(useCoordinatorHubStore.getState().coordinatorByProjectKey[PROJECT_KEY]).toEqual({
      environmentId: ENV_LAPTOP,
      threadId: oldThread,
    });
    expect(onError).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(toastAdd).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "error",
          description: "Settings locked",
        }),
      );
    });
  });

  it("does not let a superseded failed write clobber a newer Coordinator selection", async () => {
    const threadA = ThreadId.make("coord-a");
    const threadB = ThreadId.make("coord-b");
    const threadC = ThreadId.make("coord-c");
    const registry = AtomRegistry.make();
    const serverConfigsAtom = Atom.make(
      new Map([
        [
          ENV_LAPTOP,
          makeServerConfig({
            [PROJ_LAPTOP]: {
              activeCoordinator: { environmentId: ENV_LAPTOP, threadId: threadA },
            },
          }),
        ],
      ]),
    );

    useCoordinatorHubStore.getState().setProjectCoordinator(PROJECT_KEY, {
      environmentId: ENV_LAPTOP,
      threadId: threadA,
    });

    const writeBDeferred = Promise.withResolvers<AsyncResult.Failure<never, Error>>();
    const firstPersist = persistProjectCoordinatorBinding({
      projectKey: PROJECT_KEY,
      memberProjectRefs: [{ environmentId: ENV_LAPTOP, projectId: PROJ_LAPTOP }],
      threadRef: { environmentId: ENV_LAPTOP, threadId: threadB },
      registry,
      serverConfigsAtom,
      writableEnvironmentIds: new Set([ENV_LAPTOP]),
      writePatch: () => writeBDeferred.promise,
    });

    // User immediately switches again to threadC before threadB finishes.
    const secondPersist = persistProjectCoordinatorBinding({
      projectKey: PROJECT_KEY,
      memberProjectRefs: [{ environmentId: ENV_LAPTOP, projectId: PROJ_LAPTOP }],
      threadRef: { environmentId: ENV_LAPTOP, threadId: threadC },
      registry,
      serverConfigsAtom,
      writableEnvironmentIds: new Set([ENV_LAPTOP]),
      syncTimeoutMs: 2_000,
      writePatch: async () => AsyncResult.success({}),
    });

    // Stale threadB write now fails; it must NOT roll back threadC or show a stale error.
    writeBDeferred.resolve(AsyncResult.failure(Cause.fail(new Error("Stale failure"))));
    await expect(firstPersist).resolves.toBe(false);
    expect(useCoordinatorHubStore.getState().coordinatorByProjectKey[PROJECT_KEY]).toEqual({
      environmentId: ENV_LAPTOP,
      threadId: threadC,
    });
    expect(
      useCoordinatorHubStore.getState().pendingCoordinatorByProjectKey[PROJECT_KEY]?.binding,
    ).toEqual({
      environmentId: ENV_LAPTOP,
      threadId: threadC,
    });
    expect(toastAdd).not.toHaveBeenCalled();

    registry.set(
      serverConfigsAtom,
      new Map([
        [
          ENV_LAPTOP,
          makeServerConfig({
            [PROJ_LAPTOP]: {
              activeCoordinator: { environmentId: ENV_LAPTOP, threadId: threadC },
            },
          }),
        ],
      ]),
    );
    await expect(secondPersist).resolves.toBe(true);
    expect(useCoordinatorHubStore.getState().coordinatorByProjectKey[PROJECT_KEY]).toEqual({
      environmentId: ENV_LAPTOP,
      threadId: threadC,
    });
  });

  it("warns on partial multi-env sync failure while waiting for succeeded envs to reflect", async () => {
    const oldThread = ThreadId.make("coord-old");
    const nextThread = ThreadId.make("coord-next");
    const registry = AtomRegistry.make();
    const serverConfigsAtom = Atom.make(
      new Map([
        [
          ENV_LAPTOP,
          makeServerConfig({
            [PROJ_LAPTOP]: {
              activeCoordinator: { environmentId: ENV_LAPTOP, threadId: oldThread },
            },
          }),
        ],
        [
          ENV_BOX,
          makeServerConfig({
            [PROJ_BOX]: {
              activeCoordinator: { environmentId: ENV_LAPTOP, threadId: oldThread },
            },
          }),
        ],
      ]),
    );

    const persistPromise = persistProjectCoordinatorBinding({
      projectKey: PROJECT_KEY,
      memberProjectRefs: [
        { environmentId: ENV_LAPTOP, projectId: PROJ_LAPTOP },
        { environmentId: ENV_BOX, projectId: PROJ_BOX },
      ],
      threadRef: { environmentId: ENV_BOX, threadId: nextThread },
      registry,
      serverConfigsAtom,
      writableEnvironmentIds: new Set([ENV_LAPTOP, ENV_BOX]),
      syncTimeoutMs: 2_000,
      writePatch: async (write) =>
        write.environmentId === ENV_LAPTOP
          ? AsyncResult.success({})
          : AsyncResult.failure(Cause.fail(new Error("Box offline"))),
    });

    await vi.waitFor(() => {
      expect(toastAdd).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "warning",
          description: "Box offline",
        }),
      );
    });

    // Pending stays active until succeeded ENV_LAPTOP reflects nextThread in serverConfigsAtom.
    expect(
      useCoordinatorHubStore.getState().pendingCoordinatorByProjectKey[PROJECT_KEY]?.binding,
    ).toEqual({
      environmentId: ENV_BOX,
      threadId: nextThread,
    });

    registry.set(
      serverConfigsAtom,
      new Map([
        [
          ENV_LAPTOP,
          makeServerConfig({
            [PROJ_LAPTOP]: {
              activeCoordinator: {
                environmentId: ENV_BOX,
                threadId: nextThread,
                updatedAt: IsoDateTime.make("2026-12-21T11:00:00.000Z"),
              },
            },
          }),
        ],
        [
          ENV_BOX,
          makeServerConfig({
            [PROJ_BOX]: {
              activeCoordinator: {
                environmentId: ENV_LAPTOP,
                threadId: oldThread,
                updatedAt: IsoDateTime.make("2026-12-21T09:00:00.000Z"),
              },
            },
          }),
        ],
      ]),
    );

    await expect(persistPromise).resolves.toBe(false);
    expect(
      useCoordinatorHubStore.getState().pendingCoordinatorByProjectKey[PROJECT_KEY],
    ).toBeUndefined();
    // Sanity check readResolvedCoordinatorBindings does not crash.
    expect(readResolvedCoordinatorBindings([], registry)).toEqual({
      [PROJECT_KEY]: { environmentId: ENV_BOX, threadId: nextThread },
    });
  });
});
