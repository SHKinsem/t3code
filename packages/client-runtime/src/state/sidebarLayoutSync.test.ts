import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
  DEFAULT_SIDEBAR_PROJECT_SECTIONS,
  type SidebarLayoutSettings,
} from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentProject } from "./models.ts";
import { resolveExplicitProjectGroupingOverride } from "./projectGrouping.ts";
import {
  buildProjectCollapsePatch,
  buildProjectGroupingOverridePatch,
  buildSidebarLayoutMigrationPatch,
  canAutoMigrateSidebarLayout,
  createDebouncedCollapseSync,
  createSidebarLayoutMigrationCoordinator,
  createSidebarLayoutOptimisticOverlay,
  isEnvironmentCandidateSettling,
  legacyProjectCwdKey,
  orderProjectGroupsManually,
  prepareSidebarLayoutUpdatePatch,
  reorderProjectOrder,
  resolveEffectiveSidebarLayout,
  resolveProjectCollapsed,
  selectSidebarSyncAnchor,
  sidebarProjectLookupKeys,
  type LocalSidebarLayoutSnapshot,
  type SidebarSyncEnvironmentCandidate,
} from "./sidebarLayoutSync.ts";

const envWin = EnvironmentId.make("env-win");
const envLinux = EnvironmentId.make("env-linux");
const envCloud = EnvironmentId.make("env-cloud");

function makeProject(
  id: string,
  environmentId: EnvironmentId,
  workspaceRoot: string,
  canonicalKey: string | null,
  rootPath?: string,
): EnvironmentProject {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: id,
    workspaceRoot,
    repositoryIdentity:
      canonicalKey === null
        ? null
        : {
            canonicalKey,
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: `https://${canonicalKey}.git`,
            },
            ...(rootPath !== undefined ? { rootPath } : {}),
          },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  };
}

const emptyLocal: LocalSidebarLayoutSnapshot = {
  boringSidebarEnabled: false,
  projectGroupingMode: "repository",
  projectGroupingOverrides: {},
  projectSortOrder: "updated_at",
  projectOrder: [],
  collapsedSections: {},
  collapsedProjects: {},
};

describe("sidebarLayoutSync", () => {
  it("picks a deterministic anchor across primary, hosted multi-env, explicit preference, and legacy servers", () => {
    const initializedLayout: SidebarLayoutSettings = {
      ...DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
      initialized: true,
      updatedAt: "2026-08-02T10:00:00.000Z",
    };
    const olderLayout: SidebarLayoutSettings = {
      ...DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
      initialized: true,
      updatedAt: "2026-08-01T10:00:00.000Z",
    };

    // Hosted app / mobile with no primary picks the initialized environment with the newest updatedAt.
    const autoHosted = selectSidebarSyncAnchor({
      candidates: [
        {
          environmentId: envLinux,
          connected: true,
          hasConfig: true,
          supportsSidebarLayoutSync: true,
          settings: {
            sidebarLayout: olderLayout,
            sidebarProjectSections: DEFAULT_SIDEBAR_PROJECT_SECTIONS,
          },
        },
        {
          environmentId: envCloud,
          connected: true,
          hasConfig: true,
          supportsSidebarLayoutSync: true,
          settings: {
            sidebarLayout: initializedLayout,
            sidebarProjectSections: DEFAULT_SIDEBAR_PROJECT_SECTIONS,
          },
        },
      ],
    });
    expect(autoHosted).toEqual({
      environmentId: envCloud,
      supportsSidebarLayoutSync: true,
      live: true,
      writable: true,
      explicit: false,
    });

    // Explicit preference wins over automatic selection and primary.
    const explicit = selectSidebarSyncAnchor({
      primaryEnvironmentId: envWin,
      preferredAnchorEnvironmentId: envLinux,
      candidates: [
        {
          environmentId: envWin,
          connected: true,
          hasConfig: true,
          supportsSidebarLayoutSync: true,
          settings: {
            sidebarLayout: initializedLayout,
            sidebarProjectSections: DEFAULT_SIDEBAR_PROJECT_SECTIONS,
          },
        },
        {
          environmentId: envLinux,
          connected: true,
          hasConfig: true,
          supportsSidebarLayoutSync: true,
          settings: {
            sidebarLayout: DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
            sidebarProjectSections: DEFAULT_SIDEBAR_PROJECT_SECTIONS,
          },
        },
      ],
    });
    expect(explicit.environmentId).toBe(envLinux);
    expect(explicit.explicit).toBe(true);

    // Connecting only to a legacy server reports supportsSidebarLayoutSync: false so clients fall back cleanly.
    const legacy = selectSidebarSyncAnchor({
      primaryEnvironmentId: envWin,
      candidates: [
        {
          environmentId: envWin,
          connected: true,
          hasConfig: true,
          supportsSidebarLayoutSync: false,
          settings: {
            sidebarLayout: DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
            sidebarProjectSections: DEFAULT_SIDEBAR_PROJECT_SECTIONS,
          },
        },
      ],
    });
    expect(legacy).toEqual({
      environmentId: envWin,
      supportsSidebarLayoutSync: false,
      live: true,
      writable: true,
      explicit: false,
    });
  });

  it("matches manual project order and collapse keys across Windows and Linux paths for the same repository", () => {
    const winAlpha = makeProject(
      "alpha-w",
      envWin,
      "D:\\Projects\\alpha",
      "github.com/org/alpha",
      "D:\\Projects\\alpha",
    );
    const linuxAlpha = makeProject(
      "alpha-l",
      envLinux,
      "/home/dev/alpha",
      "github.com/org/alpha",
      "/home/dev/alpha",
    );
    const linuxBeta = makeProject(
      "beta-l",
      envLinux,
      "/home/dev/beta",
      "github.com/org/beta",
      "/home/dev/beta",
    );

    const winGroups = [
      { key: "github.com/org/alpha", members: [winAlpha] },
      { key: "github.com/org/beta", members: [linuxBeta] },
    ];
    // Reorder on Windows stores canonical repository keys while preserving offline slots.
    const order = reorderProjectOrder({
      currentOrder: [
        "github.com/org/offline",
        legacyProjectCwdKey("D:\\Projects\\alpha"),
        `${envLinux}:/home/dev/beta`,
      ],
      groups: winGroups,
      fromIndex: 1,
      toIndex: 0,
      getStorageKey: (group) => group.key,
      getLookupKeys: (group) =>
        sidebarProjectLookupKeys({ key: group.key, members: group.members }),
    });
    expect(order).toEqual([
      "github.com/org/offline",
      "github.com/org/beta",
      "github.com/org/alpha",
    ]);

    // Linux machine orders the same repositories identically despite different workspaceRoot & environmentId.
    const linuxGroups = [
      { key: "github.com/org/alpha", members: [linuxAlpha] },
      { key: "github.com/org/beta", members: [linuxBeta] },
    ];
    const sortedOnLinux = orderProjectGroupsManually({
      groups: linuxGroups,
      preferredOrder: order,
      getLookupKeys: (group) =>
        sidebarProjectLookupKeys({ key: group.key, members: group.members }),
    });
    expect(sortedOnLinux.map((group) => group.key)).toEqual([
      "github.com/org/beta",
      "github.com/org/alpha",
    ]);

    // Collapse state written under repo key hits on Linux; expanding clears stale physical aliases too.
    const lookupOnLinux = sidebarProjectLookupKeys({
      key: "github.com/org/alpha",
      members: [linuxAlpha],
    });
    expect(resolveProjectCollapsed({ "github.com/org/alpha": true }, lookupOnLinux)).toBe(true);
    const expandPatch = buildProjectCollapsePatch({
      storageKey: "github.com/org/alpha",
      lookupKeys: lookupOnLinux,
      collapsed: false,
      currentCollapsedProjects: {
        "github.com/org/alpha": true,
        [`${envLinux}:/home/dev/alpha`]: true,
      },
    });
    expect(expandPatch).toEqual({
      "github.com/org/alpha": null,
      [`${envLinux}:/home/dev/alpha`]: null,
    });
  });

  it("migrates non-empty local storage once with key upgrades and never clobbers initialized servers", () => {
    const winAlpha = makeProject(
      "alpha-w",
      envWin,
      "D:\\Projects\\alpha",
      "github.com/org/alpha",
      "D:\\Projects\\alpha",
    );
    const defaults = {
      boringSidebarEnabled: false,
      projectGroupingMode: "repository" as const,
      projectSortOrder: "updated_at" as const,
    };

    // Fresh device with untouched defaults does not claim ownership on an uninitialized server.
    expect(
      buildSidebarLayoutMigrationPatch({
        serverLayout: DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
        anchorSupportsSync: true,
        local: emptyLocal,
        defaults,
        projects: [winAlpha],
        updatedAt: "2026-08-01T00:00:00.000Z",
      }),
    ).toBeNull();

    // Device with local customizations upgrades physical & legacy cwd keys to canonical repo keys.
    const migration = buildSidebarLayoutMigrationPatch({
      serverLayout: DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
      anchorSupportsSync: true,
      local: {
        boringSidebarEnabled: false,
        projectGroupingMode: "repository",
        projectGroupingOverrides: {
          [`${envWin}:d:\\projects\\alpha`]: "separate",
          "env-offline:/old": "repository_path",
        },
        projectSortOrder: "manual",
        projectOrder: [legacyProjectCwdKey("D:\\Projects\\alpha"), "env-offline:/old"],
        collapsedSections: { "sec-1": true },
        collapsedProjects: { [`${envWin}:d:\\projects\\alpha`]: true },
      },
      defaults,
      projects: [winAlpha],
      updatedAt: "2026-08-01T00:00:00.000Z",
    });
    expect(migration).toEqual({
      initialized: true,
      updatedAt: "2026-08-01T00:00:00.000Z",
      projectGroupingOverrides: {
        "github.com/org/alpha": "separate",
        "env-offline:/old": "repository_path",
      },
      projectSortOrder: "manual",
      projectOrder: ["github.com/org/alpha", "env-offline:/old"],
      collapsedSections: { "sec-1": true },
      collapsedProjects: { "github.com/org/alpha": true },
    });
    // Untouched default boringSidebarEnabled stays unset so #77 default changes still apply cleanly.
    expect(migration?.boringSidebarEnabled).toBeUndefined();

    // Under #77 (default boringSidebarEnabled = true): fresh install does not claim migration,
    // while an old device with explicit `false` migrates `boringSidebarEnabled: false`.
    const post77Defaults = {
      boringSidebarEnabled: true,
      projectGroupingMode: "repository" as const,
      projectSortOrder: "updated_at" as const,
    };
    expect(
      buildSidebarLayoutMigrationPatch({
        serverLayout: DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
        anchorSupportsSync: true,
        local: {
          ...emptyLocal,
          boringSidebarEnabled: true,
          explicitBoringSidebarEnabled: false,
        },
        defaults: post77Defaults,
        updatedAt: "2026-08-01T00:00:00.000Z",
      }),
    ).toBeNull();
    expect(
      buildSidebarLayoutMigrationPatch({
        serverLayout: DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
        anchorSupportsSync: true,
        local: {
          ...emptyLocal,
          boringSidebarEnabled: false,
          explicitBoringSidebarEnabled: true,
        },
        defaults: post77Defaults,
        updatedAt: "2026-08-01T00:00:00.000Z",
      }),
    ).toEqual({
      initialized: true,
      updatedAt: "2026-08-01T00:00:00.000Z",
      boringSidebarEnabled: false,
    });

    // Already-initialized server returns null and server wins in resolveEffectiveSidebarLayout.
    const serverLayout: SidebarLayoutSettings = {
      ...DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
      initialized: true,
      boringSidebarEnabled: null,
      projectGroupingMode: "repository_path",
      projectSortOrder: "manual",
      projectOrder: ["github.com/org/server-first"],
      collapsedSections: { "sec-remote": true },
      collapsedProjects: { "github.com/org/remote-closed": true },
    };
    expect(
      buildSidebarLayoutMigrationPatch({
        serverLayout,
        anchorSupportsSync: true,
        local: { ...emptyLocal, projectOrder: ["stale-local"] },
        defaults,
        updatedAt: "2026-08-02T00:00:00.000Z",
      }),
    ).toBeNull();

    const effective = resolveEffectiveSidebarLayout({
      serverLayout,
      anchorSupportsSync: true,
      syncCollapseState: true,
      local: { ...emptyLocal, boringSidebarEnabled: false, projectOrder: ["stale-local"] },
      defaultBoringSidebarEnabled: true,
    });
    expect(effective.source).toBe("server");
    // When server boringSidebarEnabled is null, client inherits its default (e.g. #77 true).
    expect(effective.boringSidebarEnabled).toBe(true);
    expect(effective.projectOrder).toEqual(["github.com/org/server-first"]);

    // Device opt-out for collapse sync keeps collapse state local while syncing structure.
    const localCollapseOnly = resolveEffectiveSidebarLayout({
      serverLayout,
      anchorSupportsSync: true,
      syncCollapseState: false,
      local: {
        ...emptyLocal,
        collapsedSections: { "sec-local": true },
        collapsedProjects: { "local-proj": true },
      },
      defaultBoringSidebarEnabled: false,
    });
    expect(localCollapseOnly.projectOrder).toEqual(["github.com/org/server-first"]);
    expect(localCollapseOnly.collapsedSections).toEqual({ "sec-local": true });
    expect(localCollapseOnly.collapsedProjects).toEqual({ "local-proj": true });
  });

  it("coalesces rapid collapse toggles per anchor without cross-writing when switching anchors", () => {
    vi.useFakeTimers();
    try {
      const flushed: Array<{ readonly environmentId: EnvironmentId; readonly delta: unknown }> = [];
      const sync = createDebouncedCollapseSync({
        debounceMs: 500,
        onFlush: (environmentId, delta) => flushed.push({ environmentId, delta }),
      });
      sync.enqueue(envWin, { collapsedProjects: { a: true } });
      sync.enqueue(envWin, { collapsedProjects: { b: true } });
      sync.enqueue(envWin, { collapsedProjects: { a: null }, collapsedSections: { s1: true } });
      expect(flushed).toEqual([]);
      vi.advanceTimersByTime(500);
      expect(flushed).toEqual([
        {
          environmentId: envWin,
          delta: {
            collapsedSections: { s1: true },
            collapsedProjects: { a: null, b: true },
          },
        },
      ]);

      // Switching anchors flushes pending edits to the original anchor and never cross-writes to the new one.
      sync.enqueue(envWin, { collapsedProjects: { c: true } });
      sync.syncAnchor(envLinux);
      expect(flushed).toHaveLength(2);
      expect(flushed[1]).toEqual({
        environmentId: envWin,
        delta: { collapsedProjects: { c: true } },
      });

      // Enqueueing for a new anchor while an old one is pending flushes the old anchor first.
      sync.enqueue(envWin, { collapsedProjects: { d: true } });
      sync.enqueue(envLinux, { collapsedProjects: { e: true } });
      expect(flushed).toHaveLength(3);
      expect(flushed[2]).toEqual({
        environmentId: envWin,
        delta: { collapsedProjects: { d: true } },
      });
      sync.flush();
      expect(flushed).toHaveLength(4);
      expect(flushed[3]).toEqual({
        environmentId: envLinux,
        delta: { collapsedProjects: { e: true } },
      });
    } finally {
      vi.useRealTimers();
    }

    const overlay = createSidebarLayoutOptimisticOverlay();
    const id = overlay.begin({ collapsedProjects: { "github.com/org/alpha": true } });
    expect(overlay.apply(DEFAULT_SIDEBAR_LAYOUT_SETTINGS).collapsedProjects).toEqual({
      "github.com/org/alpha": true,
    });
    overlay.settle(id, DEFAULT_SIDEBAR_LAYOUT_SETTINGS);
    overlay.onServerUpdate({
      ...DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
      initialized: true,
      collapsedProjects: { "github.com/org/alpha": true },
    });
    expect(overlay.getEntries()).toHaveLength(0);
    overlay.dispose();

    const winAlpha = makeProject(
      "alpha-w",
      envWin,
      "D:\\Projects\\alpha",
      "github.com/org/alpha",
      "D:\\Projects\\alpha",
    );
    expect(
      buildProjectGroupingOverridePatch({
        member: winAlpha,
        selection: "separate",
        currentOverrides: { [`${envWin}:d:\\projects\\alpha`]: "repository_path" },
      }),
    ).toEqual({
      "github.com/org/alpha": "separate",
      [`${envWin}:d:\\projects\\alpha`]: null,
    });
  });

  it("distinguishes cold-start cache from live config, keeps offline/read-only edits local, and retries transient migration failures", () => {
    const cachedServerLayout: SidebarLayoutSettings = {
      ...DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
      initialized: true,
      updatedAt: "2026-08-01T10:00:00.000Z",
      boringSidebarEnabled: false,
      projectSortOrder: "updated_at",
    };

    // Cold start with disk cache (`hasLiveConfig: false`) is NOT live or writable even while connected.
    const cachedAnchor = selectSidebarSyncAnchor({
      primaryEnvironmentId: envWin,
      candidates: [
        {
          environmentId: envWin,
          connected: true,
          hasConfig: true,
          hasLiveConfig: false,
          supportsSidebarLayoutSync: true,
          canWriteSettings: true,
          settings: {
            sidebarLayout: cachedServerLayout,
            sidebarProjectSections: DEFAULT_SIDEBAR_PROJECT_SECTIONS,
          },
        },
      ],
    });
    expect(cachedAnchor).toEqual({
      environmentId: envWin,
      supportsSidebarLayoutSync: true,
      live: false,
      writable: false,
      explicit: false,
    });

    // Read-only live session (`canWriteSettings: false`) is live but NOT writable.
    const readOnlyAnchor = selectSidebarSyncAnchor({
      primaryEnvironmentId: envWin,
      candidates: [
        {
          environmentId: envWin,
          connected: true,
          hasConfig: true,
          hasLiveConfig: true,
          supportsSidebarLayoutSync: true,
          canWriteSettings: false,
          settings: {
            sidebarLayout: cachedServerLayout,
            sidebarProjectSections: DEFAULT_SIDEBAR_PROJECT_SECTIONS,
          },
        },
      ],
    });
    expect(readOnlyAnchor.live).toBe(true);
    expect(readOnlyAnchor.writable).toBe(false);

    // Offline or read-only edits keep local values instead of reverting to stale cached server config.
    const offlineResolved = resolveEffectiveSidebarLayout({
      serverLayout: cachedServerLayout,
      anchorSupportsSync: true,
      serverAuthoritative: cachedAnchor.live && cachedAnchor.writable,
      syncCollapseState: true,
      local: {
        ...emptyLocal,
        boringSidebarEnabled: true,
        projectSortOrder: "manual",
        projectOrder: ["github.com/org/local-edit"],
      },
      defaultBoringSidebarEnabled: false,
    });
    expect(offlineResolved.source).toBe("local");
    expect(offlineResolved.boringSidebarEnabled).toBe(true);
    expect(offlineResolved.projectSortOrder).toBe("manual");
    expect(offlineResolved.projectOrder).toEqual(["github.com/org/local-edit"]);

    // Migration coordinator retries transient failures on the same generation and resets on reconnect.
    vi.useFakeTimers();
    try {
      const coordinator = createSidebarLayoutMigrationCoordinator({
        maxRetriesPerGeneration: 3,
        retryDelayMs: 500,
      });
      const retry = vi.fn();
      expect(coordinator.shouldAttempt(envWin, 1)).toBe(true);
      coordinator.begin(envWin, 1);
      expect(coordinator.shouldAttempt(envWin, 1)).toBe(false);

      // Transient failure unlocks after backoff instead of permanently locking generation 1.
      coordinator.markFailed(envWin, 1, retry);
      expect(coordinator.shouldAttempt(envWin, 1)).toBe(false);
      vi.advanceTimersByTime(500);
      expect(retry).toHaveBeenCalledTimes(1);
      expect(coordinator.shouldAttempt(envWin, 1)).toBe(true);

      // Succeeding on retry locks generation 1 cleanly.
      coordinator.begin(envWin, 1);
      coordinator.markSucceeded(envWin, 1);
      expect(coordinator.shouldAttempt(envWin, 1)).toBe(false);
      // Reconnecting with a new generation can check again.
      expect(coordinator.shouldAttempt(envWin, 2)).toBe(true);
      coordinator.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("prevents multi-environment split-brain when an empty secondary connects before the main host with sections", () => {
    const mainSections = {
      sections: [{ id: "sec-work", name: "Work", parentId: null, order: 0 }],
      projectSectionByKey: { "github.com/org/alpha": "sec-work" },
    };
    const mainLayout: SidebarLayoutSettings = {
      ...DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
      initialized: true,
      updatedAt: "2026-08-01T10:00:00.000Z",
      projectSortOrder: "manual",
      projectOrder: ["github.com/org/alpha"],
    };
    const secondaryMigratedLayout: SidebarLayoutSettings = {
      ...DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
      initialized: true,
      // Newer timestamp than main host, but zero custom sections!
      updatedAt: "2026-08-05T12:00:00.000Z",
    };

    // Phase 1: empty secondary (envLinux) connects live first while main host (envCloud) is still settling.
    const candidatesWhileSettling: SidebarSyncEnvironmentCandidate[] = [
      {
        environmentId: envLinux,
        connected: true,
        hasConfig: true,
        hasLiveConfig: true,
        settling: false,
        supportsSidebarLayoutSync: true,
        canWriteSettings: true,
        settings: {
          sidebarLayout: DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
          sidebarProjectSections: DEFAULT_SIDEBAR_PROJECT_SECTIONS,
        },
      },
      {
        environmentId: envCloud,
        connected: false,
        hasConfig: false,
        hasLiveConfig: false,
        settling: isEnvironmentCandidateSettling({
          rawPhase: "connecting",
          hasLiveConfig: false,
        }),
        supportsSidebarLayoutSync: true,
        canWriteSettings: true,
        settings: null,
      },
    ];
    const provisionalAnchor = selectSidebarSyncAnchor({ candidates: candidatesWhileSettling });
    expect(provisionalAnchor.environmentId).toBe(envLinux);
    expect(
      canAutoMigrateSidebarLayout({
        anchor: provisionalAnchor,
        candidates: candidatesWhileSettling,
        catalogReady: true,
      }),
    ).toBe(false);

    // Phase 1b: even if main host is offline with cached sections, do NOT migrate mirrored cache onto empty secondary.
    const candidatesWithOfflineMain: SidebarSyncEnvironmentCandidate[] = [
      candidatesWhileSettling[0]!,
      {
        environmentId: envCloud,
        connected: false,
        hasConfig: true,
        hasLiveConfig: false,
        settling: false,
        supportsSidebarLayoutSync: true,
        canWriteSettings: true,
        settings: {
          sidebarLayout: mainLayout,
          sidebarProjectSections: mainSections,
        },
      },
    ];
    expect(
      canAutoMigrateSidebarLayout({
        anchor: provisionalAnchor,
        candidates: candidatesWithOfflineMain,
        catalogReady: true,
      }),
    ).toBe(false);

    // Phase 2: main host with custom sections comes online — it beats empty secondary even if secondary has a newer updatedAt.
    const candidatesBothLive: SidebarSyncEnvironmentCandidate[] = [
      {
        environmentId: envLinux,
        connected: true,
        hasConfig: true,
        hasLiveConfig: true,
        settling: false,
        supportsSidebarLayoutSync: true,
        canWriteSettings: true,
        settings: {
          sidebarLayout: secondaryMigratedLayout,
          sidebarProjectSections: DEFAULT_SIDEBAR_PROJECT_SECTIONS,
        },
      },
      {
        environmentId: envCloud,
        connected: true,
        hasConfig: true,
        hasLiveConfig: true,
        settling: false,
        supportsSidebarLayoutSync: true,
        canWriteSettings: true,
        settings: {
          sidebarLayout: mainLayout,
          sidebarProjectSections: mainSections,
        },
      },
    ];
    const elected = selectSidebarSyncAnchor({ candidates: candidatesBothLive });
    expect(elected.environmentId).toBe(envCloud);
    expect(elected.live).toBe(true);
    expect(elected.writable).toBe(true);

    // When both environments are live and neither holds persisted data, auto-migration is allowed.
    const candidatesBothEmptyLive: SidebarSyncEnvironmentCandidate[] = [
      candidatesWhileSettling[0]!,
      {
        environmentId: envCloud,
        connected: true,
        hasConfig: true,
        hasLiveConfig: true,
        settling: false,
        supportsSidebarLayoutSync: true,
        canWriteSettings: true,
        settings: {
          sidebarLayout: DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
          sidebarProjectSections: DEFAULT_SIDEBAR_PROJECT_SECTIONS,
        },
      },
    ];
    const deterministicEmptyAnchor = selectSidebarSyncAnchor({
      candidates: candidatesBothEmptyLive,
    });
    expect(
      canAutoMigrateSidebarLayout({
        anchor: deterministicEmptyAnchor,
        candidates: candidatesBothEmptyLive,
        catalogReady: true,
      }),
    ).toBe(true);
  });

  it("bundles full local migration with single-field writes on an uninitialized server without losing sibling local preferences", () => {
    const winAlpha = makeProject(
      "alpha-w",
      envWin,
      "D:\\Projects\\alpha",
      "github.com/org/alpha",
      "D:\\Projects\\alpha",
    );
    const localWithExistingPrefs: LocalSidebarLayoutSnapshot = {
      boringSidebarEnabled: true,
      projectGroupingMode: "repository_path",
      projectGroupingOverrides: { [`${envWin}:d:\\projects\\alpha`]: "separate" },
      projectSortOrder: "manual",
      projectOrder: [legacyProjectCwdKey("D:\\Projects\\alpha")],
      collapsedSections: { "sec-1": true },
      collapsedProjects: { [`${envWin}:d:\\projects\\alpha`]: true },
    };

    const prepared = prepareSidebarLayoutUpdatePatch({
      serverLayout: DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
      patch: { boringSidebarEnabled: true },
      local: localWithExistingPrefs,
      defaults: {
        boringSidebarEnabled: false,
        projectGroupingMode: "repository",
        projectSortOrder: "updated_at",
      },
      projects: [winAlpha],
      updatedAt: "2026-08-03T10:00:00.000Z",
    });

    expect(prepared.migrateSidebarLayout).not.toBeNull();
    expect(prepared.serverSettingsPatch.migrateSidebarLayout).toBeDefined();

    // Uninitialized server receives both migration and the single-field edit atomically.
    const onUninitialized = applyServerSettingsPatch(
      DEFAULT_SERVER_SETTINGS,
      prepared.serverSettingsPatch,
    );
    expect(onUninitialized.sidebarLayout).toMatchObject({
      initialized: true,
      boringSidebarEnabled: true,
      projectGroupingMode: "repository_path",
      projectGroupingOverrides: { "github.com/org/alpha": "separate" },
      projectSortOrder: "manual",
      projectOrder: ["github.com/org/alpha"],
      collapsedSections: { "sec-1": true },
      collapsedProjects: { "github.com/org/alpha": true },
    });

    // Optimistic overlay also preserves migrated fields while the RPC is in flight.
    const overlay = createSidebarLayoutOptimisticOverlay();
    overlay.begin(prepared.overlayPatch, {
      environmentId: envWin,
      baseServer: DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
    });
    expect(overlay.apply(DEFAULT_SIDEBAR_LAYOUT_SETTINGS, envWin)).toMatchObject({
      initialized: true,
      boringSidebarEnabled: true,
      projectSortOrder: "manual",
      projectOrder: ["github.com/org/alpha"],
      collapsedSections: { "sec-1": true },
    });
    overlay.dispose();

    // If another device already initialized the server, migrateSidebarLayout is ignored and only the edit applies.
    const alreadyInitialized = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      sidebarLayout: {
        initialized: true,
        updatedAt: "2026-08-03T09:00:00.000Z",
        boringSidebarEnabled: false,
        projectSortOrder: "created_at",
        projectOrder: ["github.com/org/server-owned"],
      },
    });
    const afterRace = applyServerSettingsPatch(alreadyInitialized, prepared.serverSettingsPatch);
    expect(afterRace.sidebarLayout.boringSidebarEnabled).toBe(true);
    expect(afterRace.sidebarLayout.projectSortOrder).toBe("created_at");
    expect(afterRace.sidebarLayout.projectOrder).toEqual(["github.com/org/server-owned"]);
  });

  it("handles concurrent optimistic echoes without flashing back and clears immediately on remote overwrites", () => {
    const s0: SidebarLayoutSettings = {
      ...DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
      initialized: true,
      updatedAt: "2026-08-01T00:00:00.000Z",
      boringSidebarEnabled: false,
      projectSortOrder: "updated_at",
    };

    const overlay = createSidebarLayoutOptimisticOverlay({ timeoutMs: 4_000 });
    const id1 = overlay.begin(
      { boringSidebarEnabled: true, updatedAt: "2026-08-01T00:00:01.000Z" },
      { environmentId: envWin, baseServer: s0 },
    );
    const id2 = overlay.begin(
      { projectSortOrder: "manual", updatedAt: "2026-08-01T00:00:02.000Z" },
      { environmentId: envWin, baseServer: s0 },
    );
    overlay.settle(id1, s0);
    overlay.settle(id2, s0);

    // Server echoes patch 1 only: patch 1 is cleared, patch 2 stays overlaid (no flash-back!).
    const s1: SidebarLayoutSettings = {
      ...s0,
      boringSidebarEnabled: true,
      updatedAt: "2026-08-01T00:00:01.000Z",
    };
    overlay.onServerUpdate(s1, envWin);
    expect(overlay.getEntries()).toHaveLength(1);
    expect(overlay.apply(s1, envWin)).toMatchObject({
      boringSidebarEnabled: true,
      projectSortOrder: "manual",
    });

    // Different anchor never sees envWin's optimistic entries.
    expect(overlay.apply(s0, envLinux).projectSortOrder).toBe("updated_at");

    // Remote device overwrites projectSortOrder with a newer timestamp -> cleared immediately (no 4s stale hold!).
    const sRemoteNewer: SidebarLayoutSettings = {
      ...s1,
      projectSortOrder: "created_at",
      updatedAt: "2026-08-01T00:00:03.000Z",
    };
    overlay.onServerUpdate(sRemoteNewer, envWin);
    expect(overlay.getEntries()).toHaveLength(0);
    expect(overlay.apply(sRemoteNewer, envWin).projectSortOrder).toBe("created_at");

    // Rapid toggle ON -> OFF keeps patch 2 alive even though S0 already has false.
    const tOn = overlay.begin(
      { boringSidebarEnabled: true, updatedAt: "2026-08-01T00:00:04.000Z" },
      { environmentId: envWin, baseServer: s0 },
    );
    const tOff = overlay.begin(
      { boringSidebarEnabled: false, updatedAt: "2026-08-01T00:00:05.000Z" },
      { environmentId: envWin, baseServer: s0 },
    );
    overlay.settle(tOn, s0);
    overlay.settle(tOff, s0);
    const sOnEcho: SidebarLayoutSettings = {
      ...s0,
      boringSidebarEnabled: true,
      updatedAt: "2026-08-01T00:00:04.000Z",
    };
    overlay.onServerUpdate(sOnEcho, envWin);
    expect(overlay.getEntries()).toHaveLength(1);
    expect(overlay.apply(sOnEcho, envWin).boringSidebarEnabled).toBe(false);
    const sOffEcho: SidebarLayoutSettings = {
      ...s0,
      boringSidebarEnabled: false,
      updatedAt: "2026-08-01T00:00:05.000Z",
    };
    overlay.onServerUpdate(sOffEcho, envWin);
    expect(overlay.getEntries()).toHaveLength(0);

    // Remote overwrite arriving BEFORE settle clears immediately inside settle without waiting 4s.
    const id3 = overlay.begin(
      { projectSortOrder: "manual", updatedAt: "2026-08-01T00:00:06.000Z" },
      { environmentId: envWin, baseServer: sOffEcho },
    );
    const sAlreadyOverwritten: SidebarLayoutSettings = {
      ...sOffEcho,
      projectSortOrder: "created_at",
      updatedAt: "2026-08-01T00:00:07.000Z",
    };
    overlay.settle(id3, sAlreadyOverwritten);
    expect(overlay.getEntries()).toHaveLength(0);
    overlay.dispose();
  });

  it("isolates monorepo subdirectory grouping overrides from repo-root overrides when switching back to inherit", () => {
    const repoRoot = makeProject(
      "mono-root",
      envLinux,
      "/home/dev/mono",
      "github.com/org/mono",
      "/home/dev/mono",
    );
    const subApp = makeProject(
      "mono-web",
      envLinux,
      "/home/dev/mono/apps/web",
      "github.com/org/mono",
      "/home/dev/mono",
    );

    const overrides = {
      "github.com/org/mono": "separate" as const,
      "github.com/org/mono::apps/web": "repository_path" as const,
      [`${envLinux}:/home/dev/mono/apps/web`]: "separate" as const,
    };

    const inheritPatch = buildProjectGroupingOverridePatch({
      member: subApp,
      selection: "inherit",
      currentOverrides: overrides,
    });
    expect(inheritPatch).toEqual({
      "github.com/org/mono::apps/web": null,
      [`${envLinux}:/home/dev/mono/apps/web`]: null,
    });

    const nextOverrides: Record<string, "repository" | "repository_path" | "separate"> = {
      ...overrides,
    };
    for (const [key, value] of Object.entries(inheritPatch)) {
      if (value === null) delete nextOverrides[key];
      else nextOverrides[key] = value;
    }

    // Subdirectory resolves back to inherit (undefined) instead of snapping to the root override,
    // while the repository root retains its own override.
    expect(resolveExplicitProjectGroupingOverride(subApp, nextOverrides)).toBeUndefined();
    expect(resolveExplicitProjectGroupingOverride(repoRoot, nextOverrides)).toBe("separate");
  });
});
