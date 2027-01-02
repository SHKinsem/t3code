import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import { resolveModelPreferences } from "@t3tools/shared/serverSettings";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { describe, expect, it } from "vite-plus/test";

import { useCoordinatorHubStore } from "./coordinatorHubStore";
import {
  buildQuickLaunchThreadInput,
  deriveQuickLaunchTitle,
  resolveQuickLaunchModelSelection,
  resolveQuickLaunchTarget,
  resolveQuickLaunchWorkspaceAndPermissions,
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
});
