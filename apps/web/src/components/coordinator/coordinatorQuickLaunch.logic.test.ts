import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import { resolveModelPreferences } from "@t3tools/shared/serverSettings";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { describe, expect, it } from "vite-plus/test";

import { deriveProjectWorkerCards } from "./coordinatorHub.logic";
import { useCoordinatorHubStore } from "./coordinatorHubStore";
import {
  buildQuickLaunchThreadInput,
  deriveQuickLaunchTitle,
  resolveCoordinatorBoardVisibleMemberKeys,
  resolveQuickLaunchHostDelegateEnvironment,
  resolveQuickLaunchModelSelection,
  resolveQuickLaunchTarget,
  resolveQuickLaunchWorkspaceAndPermissions,
  selectCoordinatorBoardProjectThreads,
  type QuickLaunchEnvironmentInfo,
} from "./coordinatorQuickLaunch.logic";

const LOCAL_ENV = EnvironmentId.make("env-laptop");
const GCP_ENV = EnvironmentId.make("env-gcp");
const LOCAL_PROJ = ProjectId.make("proj-local");
const GCP_PROJ = ProjectId.make("proj-gcp");

function makeProject(
  overrides: Partial<EnvironmentProject> & { id: ProjectId },
): EnvironmentProject {
  return {
    environmentId: LOCAL_ENV,
    title: "T3 Code",
    workspaceRoot: "/workspace/t3code",
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    scripts: [],
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    archivedAt: null,
    isScratch: false,
    ...overrides,
  } as EnvironmentProject;
}

function makeProvider(input: {
  instanceId: string;
  driver: "codex" | "claudeAgent" | "antigravity";
  models: ReadonlyArray<string>;
  enabled?: boolean;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-20T00:00:00.000Z",
    models: input.models.map((slug, index) => ({
      slug,
      name: slug,
      isCustom: false,
      isDefault: index === 0,
      capabilities: {},
    })),
    slashCommands: [],
    skills: [],
  };
}

describe("coordinatorQuickLaunch.logic", () => {
  it("inherits defaultDelegateEnvironment when connected and operable, falling back when offline, and honors explicit override", () => {
    const localProject = makeProject({ id: LOCAL_PROJ, environmentId: LOCAL_ENV });
    const gcpProject = makeProject({
      id: GCP_PROJ,
      environmentId: GCP_ENV,
      workspaceRoot: "/srv/t3code",
    });

    const connectedEnvs = new Map<EnvironmentId, QuickLaunchEnvironmentInfo>([
      [
        LOCAL_ENV,
        {
          environmentId: LOCAL_ENV,
          label: "JaccobsLaptop",
          connected: true,
          operable: true,
          isPrimary: true,
          pinned: false,
          machine: "laptop",
        },
      ],
      [
        GCP_ENV,
        {
          environmentId: GCP_ENV,
          label: "GCP-DevBox",
          connected: true,
          operable: true,
          isPrimary: false,
          pinned: false,
          machine: "server",
        },
      ],
    ]);

    const inherited = resolveQuickLaunchTarget({
      memberProjects: [localProject, gcpProject],
      allProjects: [localProject, gcpProject],
      environmentsById: connectedEnvs,
      hostEnvironmentId: LOCAL_ENV,
      defaultDelegateEnvironment: { environmentId: GCP_ENV, projectId: GCP_PROJ },
      explicitEnvironmentId: null,
    });
    expect(inherited.project?.environmentId).toBe(GCP_ENV);
    expect(inherited.project?.id).toBe(GCP_PROJ);
    expect(inherited.inheritedDelegateEnvironment).toBe(true);
    expect(inherited.availableEnvironments.map((env) => env.environmentId)).toEqual([
      LOCAL_ENV,
      GCP_ENV,
    ]);

    const overridden = resolveQuickLaunchTarget({
      memberProjects: [localProject, gcpProject],
      allProjects: [localProject, gcpProject],
      environmentsById: connectedEnvs,
      hostEnvironmentId: LOCAL_ENV,
      defaultDelegateEnvironment: { environmentId: GCP_ENV, projectId: GCP_PROJ },
      explicitEnvironmentId: LOCAL_ENV,
    });
    expect(overridden.project?.environmentId).toBe(LOCAL_ENV);
    expect(overridden.inheritedDelegateEnvironment).toBe(false);

    const gcpOfflineEnvs = new Map(connectedEnvs);
    gcpOfflineEnvs.set(GCP_ENV, { ...connectedEnvs.get(GCP_ENV)!, connected: false });
    const fallback = resolveQuickLaunchTarget({
      memberProjects: [localProject, gcpProject],
      allProjects: [localProject, gcpProject],
      environmentsById: gcpOfflineEnvs,
      hostEnvironmentId: LOCAL_ENV,
      defaultDelegateEnvironment: { environmentId: GCP_ENV, projectId: GCP_PROJ },
      explicitEnvironmentId: null,
    });
    expect(fallback.project?.environmentId).toBe(LOCAL_ENV);
    expect(fallback.inheritedDelegateEnvironment).toBe(false);
  });

  it("inherits defaultDelegateModelSelection and skips dedicated Coordinator provider instances on fallback", () => {
    const coordInstance = ProviderInstanceId.make("antigravity-coordinator");
    const codexInstance = ProviderInstanceId.make("codex");
    const claudeInstance = ProviderInstanceId.make("claudeAgent");

    const providers = [
      makeProvider({
        instanceId: coordInstance,
        driver: "antigravity",
        models: ["gemini-4-neon"],
      }),
      makeProvider({
        instanceId: codexInstance,
        driver: "codex",
        models: ["gpt-6.3-astra"],
      }),
      makeProvider({
        instanceId: claudeInstance,
        driver: "claudeAgent",
        models: ["claude-sonnet-4-6"],
      }),
    ];
    const targetSettings: UnifiedSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      ...DEFAULT_SERVER_SETTINGS,
      ...resolveModelPreferences(DEFAULT_SERVER_SETTINGS, DEFAULT_CLIENT_SETTINGS),
      providerInstances: {
        [coordInstance]: {
          driver: ProviderDriverKind.make("antigravity"),
          displayName: "Antigravity Coordinator",
          enabled: true,
        },
        [codexInstance]: {
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          enabled: true,
        },
        [claudeInstance]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude",
          enabled: true,
        },
      },
    };

    const delegatePicked = resolveQuickLaunchModelSelection({
      providers,
      targetSettings,
      targetProjectId: LOCAL_PROJ,
      hostDefaultDelegateModelSelection: { instanceId: claudeInstance, model: "claude-sonnet-4-6" },
      targetDefaultDelegateModelSelection: null,
      targetDefaultModelSelection: { instanceId: coordInstance, model: "gemini-4-neon" },
      explicitSelection: null,
    });
    expect(delegatePicked.selection?.instanceId).toBe(claudeInstance);
    expect(delegatePicked.selection?.model).toBe("claude-sonnet-4-6");

    // When no delegate model is set, skip dedicated Coordinator instance even if set as project default.
    const fallbackNonCoordinator = resolveQuickLaunchModelSelection({
      providers,
      targetSettings,
      targetProjectId: LOCAL_PROJ,
      hostDefaultDelegateModelSelection: null,
      targetDefaultDelegateModelSelection: null,
      targetDefaultModelSelection: { instanceId: coordInstance, model: "gemini-4-neon" },
      explicitSelection: null,
    });
    expect(fallbackNonCoordinator.selection?.instanceId).toBe(codexInstance);
    expect(fallbackNonCoordinator.selection?.model).toBe("gpt-6.3-astra");
  });

  it("inherits target project workspace mode and permissions while clamping to repo and managed policy", () => {
    const project = makeProject({ id: LOCAL_PROJ });
    const serverSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultThreadEnvMode: "local" as const,
      defaultRuntimeMode: "full-access" as const,
      newWorktreesStartFromOrigin: true,
      projectSettingsOverrides: {
        [LOCAL_PROJ]: {
          defaultThreadEnvMode: "worktree" as const,
          defaultRuntimeMode: "auto-accept-edits" as const,
        },
      },
    };

    const gitDefaults = resolveQuickLaunchWorkspaceAndPermissions({
      serverSettings,
      serverConfig: {},
      project,
      projectFile: null,
      projectHasThreads: true,
      isGitRepo: true,
      supportedProviderRuntimeModes: undefined,
      explicitEnvMode: null,
      explicitRuntimeMode: null,
    });
    expect(gitDefaults.workspaceModesOffered).toBe(true);
    expect(gitDefaults.envMode).toBe("worktree");
    expect(gitDefaults.startFromOrigin).toBe(true);
    expect(gitDefaults.runtimeMode).toBe("auto-accept-edits");

    // Non-git workspace locks to local even when project default is worktree.
    const nonGit = resolveQuickLaunchWorkspaceAndPermissions({
      serverSettings,
      serverConfig: {},
      project,
      projectFile: null,
      projectHasThreads: true,
      isGitRepo: false,
      supportedProviderRuntimeModes: ["approval-required"],
      explicitEnvMode: "worktree",
      explicitRuntimeMode: null,
    });
    expect(nonGit.workspaceModesOffered).toBe(false);
    expect(nonGit.envMode).toBe("local");
    expect(nonGit.runtimeMode).toBe("approval-required");
  });

  it("builds atomic launchThread bootstrap input and isolates per-project quick-launch drafts", () => {
    const title = deriveQuickLaunchTitle(
      "  Fix CAN bus timing\nWith extra details  ",
      "New thread",
    );
    expect(title).toBe("Fix CAN bus timing");

    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.3-astra",
    };
    const worktreeLaunch = buildQuickLaunchThreadInput({
      threadId: ThreadId.make("thread-quick-1"),
      messageId: MessageId.make("msg-quick-1"),
      projectId: LOCAL_PROJ,
      workspaceRoot: "/workspace/t3code",
      prompt: "Fix CAN bus timing",
      title,
      modelSelection,
      runtimeMode: "full-access",
      envMode: "worktree",
      baseBranch: "main",
      startFromOrigin: true,
      createdAt: "2026-12-22T12:00:00.000Z",
    });
    expect(worktreeLaunch.bootstrap?.createThread?.projectId).toBe(LOCAL_PROJ);
    expect(worktreeLaunch.bootstrap?.createThread?.title).toBe("Fix CAN bus timing");
    expect(worktreeLaunch.bootstrap?.prepareWorktree).toEqual({
      projectCwd: "/workspace/t3code",
      baseBranch: "main",
      startFromOrigin: true,
    });
    expect(worktreeLaunch.bootstrap?.runSetupScript).toBe(true);

    const localLaunch = buildQuickLaunchThreadInput({
      threadId: ThreadId.make("thread-quick-2"),
      messageId: MessageId.make("msg-quick-2"),
      projectId: LOCAL_PROJ,
      workspaceRoot: "/workspace/t3code",
      prompt: "Check logs",
      title: "Check logs",
      modelSelection,
      runtimeMode: "approval-required",
      envMode: "local",
      baseBranch: "main",
      startFromOrigin: false,
      createdAt: "2026-12-22T12:01:00.000Z",
    });
    expect(localLaunch.bootstrap?.prepareWorktree).toBeUndefined();

    // Per-projectKey draft isolation in coordinatorHubStore.
    const store = useCoordinatorHubStore.getState();
    store.setQuickLaunchDraft("proj-alpha", "Draft for alpha");
    store.setQuickLaunchDraft("proj-beta", "Draft for beta");
    expect(useCoordinatorHubStore.getState().quickLaunchDraftByProjectKey["proj-alpha"]).toBe(
      "Draft for alpha",
    );
    expect(useCoordinatorHubStore.getState().quickLaunchDraftByProjectKey["proj-beta"]).toBe(
      "Draft for beta",
    );
    store.setQuickLaunchDraft("proj-alpha", "");
    expect("proj-alpha" in useCoordinatorHubStore.getState().quickLaunchDraftByProjectKey).toBe(
      false,
    );
    store.setQuickLaunchDraft("proj-beta", "");
  });

  it("includes non-member defaultDelegateEnvironment.projectId and quick-launched threads in All project board without pulling unrelated projects", () => {
    const gcpAliasProj = ProjectId.make("proj-gcp-alias");
    const gcpUnrelatedProj = ProjectId.make("proj-gcp-unrelated");
    const localUnrelatedProj = ProjectId.make("proj-local-other");

    const localProject = makeProject({ id: LOCAL_PROJ, environmentId: LOCAL_ENV });
    const gcpAliasProject = makeProject({
      id: gcpAliasProj,
      environmentId: GCP_ENV,
      workspaceRoot: "/srv/t3code-cloud-checkout",
    });
    const gcpUnrelatedProject = makeProject({
      id: gcpUnrelatedProj,
      environmentId: GCP_ENV,
      workspaceRoot: "/srv/unrelated-repo",
    });

    const serverConfigs = new Map([
      [
        LOCAL_ENV,
        {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            projectSettingsOverrides: {
              [LOCAL_PROJ]: {
                defaultDelegateEnvironment: {
                  environmentId: GCP_ENV,
                  projectId: gcpAliasProj,
                },
              },
            },
          },
        },
      ],
    ]);

    const hostDelegate = resolveQuickLaunchHostDelegateEnvironment({
      memberProjects: [localProject],
      hostEnvironmentId: LOCAL_ENV,
      hostProjectId: LOCAL_PROJ,
      serverConfigs,
    });
    expect(hostDelegate).toEqual({ environmentId: GCP_ENV, projectId: gcpAliasProj });

    const envs = new Map<EnvironmentId, QuickLaunchEnvironmentInfo>([
      [
        LOCAL_ENV,
        {
          environmentId: LOCAL_ENV,
          label: "Laptop",
          connected: true,
          operable: true,
          isPrimary: true,
          pinned: false,
          machine: "laptop",
        },
      ],
      [
        GCP_ENV,
        {
          environmentId: GCP_ENV,
          label: "GCP-DevBox",
          connected: true,
          operable: true,
          isPrimary: false,
          pinned: false,
          machine: "server",
        },
      ],
    ]);

    // Quick-launch resolves to the non-member defaultDelegateEnvironment.projectId.
    const target = resolveQuickLaunchTarget({
      memberProjects: [localProject],
      allProjects: [localProject, gcpAliasProject, gcpUnrelatedProject],
      environmentsById: envs,
      hostEnvironmentId: LOCAL_ENV,
      defaultDelegateEnvironment: hostDelegate,
      explicitEnvironmentId: null,
    });
    expect(target.project?.environmentId).toBe(GCP_ENV);
    expect(target.project?.id).toBe(gcpAliasProj);

    const makeThreadShell = (input: {
      id: string;
      environmentId: EnvironmentId;
      projectId: ProjectId;
      title: string;
      running?: boolean;
    }): EnvironmentThreadShell =>
      ({
        environmentId: input.environmentId,
        id: ThreadId.make(input.id),
        projectId: input.projectId,
        title: input.title,
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.3-astra",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        lineage: {
          rootThreadId: ThreadId.make(input.id),
          parentThreadId: null,
          relationshipToParent: null,
        },
        forkedFrom: null,
        linkOrigin: null,
        delegatedFrom: null,
        handoff: null,
        workflowRun: null,
        activeProviderThreadId: null,
        latestRun: null,
        runtime: input.running
          ? {
              status: "running",
              activeRunId: RunId.make(`run-${input.id}`),
              providerInstanceId: ProviderInstanceId.make("codex"),
              providerName: null,
              lastError: null,
              updatedAt: "2026-12-22T12:05:00.000Z",
            }
          : null,
        latestUserMessageAt: null,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        pendingSubagentRequest: null,
        hasActionableProposedPlan: false,
        pendingBackgroundTasks: [],
        providerInstanceHistory: [],
        goal: null,
        itemCount: 1,
        visibleItemCount: 1,
        createdAt: "2026-12-22T12:00:00.000Z",
        updatedAt: "2026-12-22T12:05:00.000Z",
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        unsettledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        pinnedAt: null,
        pinOrderKey: null,
        activeOrderKey: null,
        pullRequests: [],
        deletedAt: null,
        source: { latestVisibleMessage: null },
      }) as unknown as EnvironmentThreadShell;

    const coord = makeThreadShell({
      id: "coord-local",
      environmentId: LOCAL_ENV,
      projectId: LOCAL_PROJ,
      title: "[Coordinator] T3 Code",
    });
    const launchedOnDelegate = makeThreadShell({
      id: "quick-remote-1",
      environmentId: GCP_ENV,
      projectId: gcpAliasProj,
      title: "Run cloud tests",
      running: true,
    });
    const unrelatedOnSameRemoteEnv = makeThreadShell({
      id: "other-remote-1",
      environmentId: GCP_ENV,
      projectId: gcpUnrelatedProj,
      title: "Unrelated remote task",
      running: true,
    });
    const unrelatedOnLocal = makeThreadShell({
      id: "other-local-1",
      environmentId: LOCAL_ENV,
      projectId: localUnrelatedProj,
      title: "Unrelated local task",
    });
    const allThreads = [coord, launchedOnDelegate, unrelatedOnSameRemoteEnv, unrelatedOnLocal];

    const boardMemberKeys = resolveCoordinatorBoardVisibleMemberKeys({
      memberProjects: [localProject],
      defaultDelegateEnvironment: hostDelegate,
    });
    expect(boardMemberKeys.has(`${LOCAL_ENV}:${LOCAL_PROJ}`)).toBe(true);
    expect(boardMemberKeys.has(`${GCP_ENV}:${gcpAliasProj}`)).toBe(true);
    expect(boardMemberKeys.has(`${GCP_ENV}:${gcpUnrelatedProj}`)).toBe(false);

    const visibleBoardThreads = selectCoordinatorBoardProjectThreads({
      allThreads,
      boardMemberKeys,
    });
    const cards = deriveProjectWorkerCards({
      scope: "project",
      coordinatorThread: coord,
      coordinatorProjection: null,
      projectCoordinators: [coord],
      descendantSubagents: [],
      projectThreads: visibleBoardThreads,
      allThreadShellByKey: new Map(
        allThreads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread]),
      ),
      hostEnvironmentId: LOCAL_ENV,
      ownEnvironmentsById: new Map([
        [LOCAL_ENV, { label: "Laptop", connected: true }],
        [GCP_ENV, { label: "GCP-DevBox", connected: true }],
      ]),
    });
    expect(cards.map((card) => card.id)).toEqual([`${GCP_ENV}:${launchedOnDelegate.id}`]);
    expect(cards[0]).toMatchObject({
      title: "Run cloud tests",
      column: "running",
      active: true,
      isRemote: true,
      remoteEnvironmentLabel: "GCP-DevBox",
    });

    // Even if defaultDelegateEnvironment is later cleared, a thread just launched via quick-launch stays visible for its projectKey only.
    const previousLaunched = useCoordinatorHubStore.getState().quickLaunchedThreadKeysByProjectKey;
    useCoordinatorHubStore.setState({ quickLaunchedThreadKeysByProjectKey: {} });
    try {
      const store = useCoordinatorHubStore.getState();
      store.recordQuickLaunchedThread("proj-a", {
        environmentId: GCP_ENV,
        threadId: launchedOnDelegate.id,
      });
      store.recordQuickLaunchedThread("proj-a", {
        environmentId: GCP_ENV,
        threadId: launchedOnDelegate.id,
      });
      const projAKeys = new Set(
        useCoordinatorHubStore.getState().quickLaunchedThreadKeysByProjectKey["proj-a"] ?? [],
      );
      expect([...projAKeys]).toEqual([`${GCP_ENV}:${launchedOnDelegate.id}`]);
      expect(
        useCoordinatorHubStore.getState().quickLaunchedThreadKeysByProjectKey["proj-b"],
      ).toBeUndefined();

      const clearedBoardMemberKeys = resolveCoordinatorBoardVisibleMemberKeys({
        memberProjects: [localProject],
        defaultDelegateEnvironment: null,
      });
      const visibleViaQuickLaunch = selectCoordinatorBoardProjectThreads({
        allThreads,
        boardMemberKeys: clearedBoardMemberKeys,
        quickLaunchedThreadKeys: projAKeys,
      });
      expect(visibleViaQuickLaunch.map((thread) => thread.id)).toEqual([
        coord.id,
        launchedOnDelegate.id,
      ]);
    } finally {
      useCoordinatorHubStore.setState({ quickLaunchedThreadKeysByProjectKey: previousLaunched });
    }
  });
});
