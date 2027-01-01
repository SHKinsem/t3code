import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SIDEBAR_LAYOUT_SETTINGS,
  DEFAULT_SIDEBAR_PROJECT_SECTIONS,
  type SidebarLayoutSettings,
} from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentProject } from "./models.ts";
import {
  buildProjectCollapsePatch,
  buildProjectGroupingOverridePatch,
  buildSidebarLayoutMigrationPatch,
  createDebouncedCollapseSync,
  createSidebarLayoutOptimisticOverlay,
  legacyProjectCwdKey,
  orderProjectGroupsManually,
  reorderProjectOrder,
  resolveEffectiveSidebarLayout,
  resolveProjectCollapsed,
  selectSidebarSyncAnchor,
  sidebarProjectLookupKeys,
  type LocalSidebarLayoutSnapshot,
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

  it("coalesces rapid collapse toggles into one sparse delta and overlays optimistic layout patches", () => {
    vi.useFakeTimers();
    try {
      const flushed: Array<unknown> = [];
      const sync = createDebouncedCollapseSync({
        debounceMs: 500,
        onFlush: (delta) => flushed.push(delta),
      });
      sync.enqueue({ collapsedProjects: { a: true } });
      sync.enqueue({ collapsedProjects: { b: true } });
      sync.enqueue({ collapsedProjects: { a: null }, collapsedSections: { s1: true } });
      expect(flushed).toEqual([]);
      vi.advanceTimersByTime(500);
      expect(flushed).toEqual([
        {
          collapsedSections: { s1: true },
          collapsedProjects: { a: null, b: true },
        },
      ]);

      // Immediate flush sends pending delta right away (unload / background).
      sync.enqueue({ collapsedProjects: { c: true } });
      sync.flush();
      expect(flushed).toHaveLength(2);
      expect(flushed[1]).toEqual({ collapsedProjects: { c: true } });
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
});
