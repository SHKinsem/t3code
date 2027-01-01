import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  formatElapsedMinutesSince,
  hasAllMemberServerConfigsLoaded,
  mergeCoordinatorBindings,
  planCoordinatorBindingWrites,
  resolveRemotePeerOfflineAlert,
  resolveServerCoordinatorBinding,
} from "./coordinatorBinding.ts";

const ENV_LAPTOP = EnvironmentId.make("env-laptop");
const ENV_BOX = EnvironmentId.make("env-box");
const PROJ_LAPTOP = ProjectId.make("proj-laptop");
const PROJ_BOX = ProjectId.make("proj-box");

function makeConfig(options?: {
  readonly projectCoordinatorBinding?: boolean;
  readonly overrides?: typeof DEFAULT_SERVER_SETTINGS.projectSettingsOverrides;
}) {
  return {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: options?.overrides ?? {},
    },
    environment: {
      capabilities: {
        repositoryIdentity: true,
        ...(options?.projectCoordinatorBinding === undefined
          ? {}
          : { projectCoordinatorBinding: options.projectCoordinatorBinding }),
      },
    },
  };
}

describe("coordinatorBinding shared state helpers", () => {
  it("resolves the newest server-persisted coordinator binding across member environments", () => {
    const olderThread = ThreadId.make("coord-old");
    const newerThread = ThreadId.make("coord-new");
    const configs = new Map([
      [
        ENV_LAPTOP,
        makeConfig({
          projectCoordinatorBinding: true,
          overrides: {
            [PROJ_LAPTOP]: {
              activeCoordinator: {
                environmentId: ENV_LAPTOP,
                threadId: olderThread,
                updatedAt: IsoDateTime.make("2026-12-21T09:00:00.000Z"),
              },
            },
          },
        }),
      ],
      [
        ENV_BOX,
        makeConfig({
          projectCoordinatorBinding: true,
          overrides: {
            [PROJ_BOX]: {
              activeCoordinator: {
                environmentId: ENV_BOX,
                threadId: newerThread,
                updatedAt: IsoDateTime.make("2026-12-21T10:00:00.000Z"),
              },
            },
          },
        }),
      ],
    ]);

    expect(
      resolveServerCoordinatorBinding(
        [
          { environmentId: ENV_LAPTOP, projectId: PROJ_LAPTOP },
          { environmentId: ENV_BOX, projectId: PROJ_BOX },
        ],
        configs,
      ),
    ).toEqual({
      environmentId: ENV_BOX,
      threadId: newerThread,
      updatedAt: IsoDateTime.make("2026-12-21T10:00:00.000Z"),
    });
  });

  it("prefers pending writes, then server bindings, then localStorage fallback", () => {
    const serverThread = ThreadId.make("coord-server");
    const localThread = ThreadId.make("coord-local");
    const pendingThread = ThreadId.make("coord-pending");
    const legacyGroup = {
      projectKey: "repo:legacy",
      memberProjectRefs: [{ environmentId: ENV_BOX, projectId: PROJ_BOX }],
    };
    const syncedGroup = {
      projectKey: "repo:synced",
      memberProjectRefs: [{ environmentId: ENV_LAPTOP, projectId: PROJ_LAPTOP }],
    };
    const configs = new Map([
      [
        ENV_LAPTOP,
        makeConfig({
          projectCoordinatorBinding: true,
          overrides: {
            [PROJ_LAPTOP]: {
              activeCoordinator: {
                environmentId: ENV_LAPTOP,
                threadId: serverThread,
                updatedAt: IsoDateTime.make("2026-12-21T10:00:00.000Z"),
              },
            },
          },
        }),
      ],
      // Legacy / unset server has no activeCoordinator override.
      [ENV_BOX, makeConfig()],
    ]);

    // Server binding overrides stale browser localStorage for syncedGroup, while legacyGroup falls back.
    const merged = mergeCoordinatorBindings({
      projectGroups: [syncedGroup, legacyGroup],
      serverConfigs: configs,
      localBindings: {
        "repo:synced": { environmentId: ENV_LAPTOP, threadId: localThread },
        "repo:legacy": { environmentId: ENV_BOX, threadId: localThread },
      },
    });
    expect(merged["repo:synced"]).toEqual({ environmentId: ENV_LAPTOP, threadId: serverThread });
    expect(merged["repo:legacy"]).toEqual({ environmentId: ENV_BOX, threadId: localThread });

    // In-flight local optimistic switch wins until server echoes, and null clears.
    const withPending = mergeCoordinatorBindings({
      projectGroups: [syncedGroup, legacyGroup],
      serverConfigs: configs,
      localBindings: {
        "repo:synced": { environmentId: ENV_LAPTOP, threadId: localThread },
        "repo:legacy": { environmentId: ENV_BOX, threadId: localThread },
      },
      pendingBindings: {
        "repo:synced": { environmentId: ENV_BOX, threadId: pendingThread },
        "repo:legacy": null,
      },
    });
    expect(withPending["repo:synced"]).toEqual({
      environmentId: ENV_BOX,
      threadId: pendingThread,
    });
    expect(withPending["repo:legacy"]).toBeUndefined();
  });

  it("plans writes only for capable, writable member environments whose binding changed", () => {
    const existingThread = ThreadId.make("coord-1");
    const nextThread = ThreadId.make("coord-2");
    const updatedAt = IsoDateTime.make("2026-12-21T12:00:00.000Z");
    const configs = new Map([
      [
        ENV_LAPTOP,
        makeConfig({
          projectCoordinatorBinding: true,
          overrides: {
            [PROJ_LAPTOP]: {
              activeCoordinator: { environmentId: ENV_LAPTOP, threadId: existingThread },
            },
          },
        }),
      ],
      // Older server without projectCoordinatorBinding capability must be skipped.
      [ENV_BOX, makeConfig({ projectCoordinatorBinding: false })],
    ]);

    expect(
      hasAllMemberServerConfigsLoaded(
        [{ environmentId: ENV_LAPTOP }, { environmentId: ENV_BOX }],
        configs,
      ),
    ).toBe(true);
    expect(
      hasAllMemberServerConfigsLoaded(
        [{ environmentId: EnvironmentId.make("env-missing") }],
        configs,
      ),
    ).toBe(false);

    // No-op when binding matches already persisted value.
    expect(
      planCoordinatorBindingWrites({
        memberProjectRefs: [
          { environmentId: ENV_LAPTOP, projectId: PROJ_LAPTOP },
          { environmentId: ENV_BOX, projectId: PROJ_BOX },
        ],
        serverConfigs: configs,
        writableEnvironmentIds: new Set([ENV_LAPTOP, ENV_BOX]),
        binding: { environmentId: ENV_LAPTOP, threadId: existingThread },
        updatedAt,
      }),
    ).toEqual([]);

    // Switching writes only to capable + writable ENV_LAPTOP, skipping older ENV_BOX.
    expect(
      planCoordinatorBindingWrites({
        memberProjectRefs: [
          { environmentId: ENV_LAPTOP, projectId: PROJ_LAPTOP },
          { environmentId: ENV_BOX, projectId: PROJ_BOX },
        ],
        serverConfigs: configs,
        writableEnvironmentIds: new Set([ENV_LAPTOP, ENV_BOX]),
        binding: { environmentId: ENV_LAPTOP, threadId: nextThread },
        updatedAt,
      }),
    ).toEqual([
      {
        environmentId: ENV_LAPTOP,
        patch: {
          setProjectCoordinator: {
            projectId: PROJ_LAPTOP,
            binding: {
              environmentId: ENV_LAPTOP,
              threadId: nextThread,
              updatedAt,
            },
          },
        },
      },
    ]);

    // Read-only session produces no writes.
    expect(
      planCoordinatorBindingWrites({
        memberProjectRefs: [{ environmentId: ENV_LAPTOP, projectId: PROJ_LAPTOP }],
        serverConfigs: configs,
        writableEnvironmentIds: new Set(),
        binding: { environmentId: ENV_LAPTOP, threadId: nextThread },
        updatedAt,
      }),
    ).toEqual([]);
  });

  it("projects remote peer offline alert only while active and computes elapsed minutes", () => {
    const subagent = {
      remoteChild: {
        environmentId: ENV_BOX,
        threadId: ThreadId.make("worker-1"),
        label: "Box",
        peerOfflineAlert: {
          unreachableSince: IsoDateTime.make("2026-12-21T10:00:00.000Z"),
          alertedAt: IsoDateTime.make("2026-12-21T10:03:00.000Z"),
          failureCount: NonNegativeInt.make(4),
          reason: TrimmedNonEmptyString.make("unreachable"),
        },
      },
    };
    expect(resolveRemotePeerOfflineAlert(subagent, true)).toEqual({
      unreachableSince: "2026-12-21T10:00:00.000Z",
      alertedAt: "2026-12-21T10:03:00.000Z",
      failureCount: 4,
      reason: "unreachable",
    });
    expect(resolveRemotePeerOfflineAlert(subagent, false)).toBeNull();
    expect(
      formatElapsedMinutesSince("2026-12-21T10:00:00.000Z", Date.parse("2026-12-21T10:04:45.000Z")),
    ).toBe(4);
    expect(
      formatElapsedMinutesSince("2026-12-21T10:00:00.000Z", Date.parse("2026-12-21T10:00:15.000Z")),
    ).toBe(1);
  });
});
