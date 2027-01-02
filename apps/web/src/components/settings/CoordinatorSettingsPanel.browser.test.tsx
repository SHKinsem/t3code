import { coordinatorProfileList } from "@t3tools/client-runtime/state/coordinator-profiles";
import {
  moveModelTierCandidate,
  setModelTiersEnabled,
} from "@t3tools/client-runtime/state/model-tiers";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_MODEL_TIERS_CONFIG,
  type ModelTiersConfig,
  type ProjectModelTierOverrides,
} from "@t3tools/contracts/modelTiers";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { QuotaPaceActionMode } from "@t3tools/contracts/quotaPacing";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
} from "@t3tools/contracts/settings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { mSource } from "gt-react";
import { useState, type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { deriveProviderInstanceEntries } from "~/providerInstances";
import { buildSidebarProjectSnapshots } from "~/sidebarProjectGrouping";
import { __resetWhatsNewStoreForTests, startWhatsNewSpotlight } from "~/whatsNewStore";
import { render } from "../../../test/render";
import {
  CoordinatorProfileMenu,
  resolveCoordinatorProfileManageSearch,
} from "../coordinator/CoordinatorProfilePicker";
import { ToastProvider } from "../ui/toast";
import { WhatsNewSpotlightOverlay } from "../whatsNew/WhatsNewSpotlightOverlay";
import {
  CoordinatorModelTiersSectionView,
  GlobalTierRow,
  ProjectTierRow,
} from "./CoordinatorModelTiersSettings";
import {
  CoordinatorProfileListView,
  resolveRouteScopedProfileState,
} from "./CoordinatorProfileSettings";
import { COORDINATOR_SEARCH_TARGET_FALLBACKS } from "./CoordinatorSettingsPanel";
import { ProjectModelTiersSummaryRow } from "./ProjectCoordinatorOverridesSection";
import { SettingsPageContainer } from "./settingsLayout";
import { retainSettingsScope, validateSettingsRouteSearch } from "./settingsScopeNavigation";

const ENV_ID = EnvironmentId.make("env-local");
const PROJECT_A = ProjectId.make("project-alpha");
const PROJECT_B = ProjectId.make("project-beta");
const CLAUDE_INSTANCE = ProviderInstanceId.make("claudeAgent");
const CODEX_INSTANCE = ProviderInstanceId.make("codex");
const EMPTY_INSTANCE = ProviderInstanceId.make("opencode");

const PROVIDERS: ReadonlyArray<ServerProvider> = [
  {
    instanceId: CLAUDE_INSTANCE,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [
      { slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false, capabilities: null },
      { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: CODEX_INSTANCE,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [
      { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null },
      { slug: "gpt-5.4-mini", name: "GPT-5.4 Mini", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
  },
];

const ENTRIES = deriveProviderInstanceEntries(PROVIDERS);

const SAMPLE_TIERS: ModelTiersConfig = {
  ...setModelTiersEnabled(DEFAULT_MODEL_TIERS_CONFIG, true),
  version: 2,
  tiers: {
    T1: {
      name: "Flagship",
      scenario: "High-complexity architecture",
      candidates: [
        {
          id: "claude-opus-4-6",
          selection: { instanceId: CLAUDE_INSTANCE, model: "claude-opus-4-6" },
          cost: "high",
        },
        {
          id: "codex-gpt-5-4",
          selection: { instanceId: CODEX_INSTANCE, model: "gpt-5.4" },
          cost: "high",
        },
      ],
      onExhausted: "ask",
      minRemainingPercent: 17,
    },
  },
};

async function renderCoordinatorRouter(initialEntry: string, component: () => ReactNode) {
  const rootRoute = createRootRoute();
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "settings",
    validateSearch: validateSettingsRouteSearch,
    search: { middlewares: [retainSettingsScope] },
  });
  const coordinatorRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "coordinator",
    validateSearch: (raw: Record<string, unknown>): { profileProject?: ProjectId } =>
      typeof raw.profileProject === "string" && raw.profileProject.trim()
        ? { profileProject: ProjectId.make(raw.profileProject.trim()) }
        : {},
    component,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([settingsRoute.addChildren([coordinatorRoute])]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
  await router.load();
  const screen = await render(<RouterProvider router={router} />, { router: false });
  return { ...screen, router };
}

it("renders flat dispatch profiles with Auto Pace first, toggles conditional Auto Pace action, supports inline prompt editing, decouples locks, and attaches What's New spotlight", async () => {
  __resetWhatsNewStoreForTests();
  const savedPatches: Array<Record<string, unknown>> = [];

  function Harness({
    selectionWritable = true,
    actionModeWritable = true,
  }: {
    readonly selectionWritable?: boolean;
    readonly actionModeWritable?: boolean;
  }) {
    const [profileId, setProfileId] = useState("auto");
    const [actionMode, setActionMode] = useState<QuotaPaceActionMode>("advisory");
    const list = coordinatorProfileList(
      { ...DEFAULT_SERVER_SETTINGS, coordinatorProfileId: profileId },
      null,
      mSource,
    );
    return (
      <ToastProvider>
        <CoordinatorProfileListView
          list={list}
          activeProfileId={profileId}
          mixedActionMode={false}
          actionMode={actionMode}
          selectionWritable={selectionWritable}
          actionModeWritable={actionModeWritable}
          canEditPrompts
          serverScoped={false}
          draftScopeKey={ENV_ID}
          onSelectProfile={(next) => {
            setProfileId(next);
            savedPatches.push({ coordinatorProfileId: next });
          }}
          onSelectActionMode={(mode) => {
            setActionMode(mode);
            savedPatches.push({ quotaPacingActionMode: mode });
          }}
          onSaveLibraryPatch={async (patch) => {
            savedPatches.push(patch as Record<string, unknown>);
            return true;
          }}
        />
        <WhatsNewSpotlightOverlay resolveTimeoutMs={50} />
      </ToastProvider>
    );
  }

  await using screen = await render(<Harness />, { router: "/settings/coordinator" });

  // Single flat radio list: Auto Pace first, no duplicate lists
  const radios = document.querySelectorAll<HTMLElement>('[role="radio"]');
  expect(radios).toHaveLength(4);
  expect(radios[0]?.textContent).toContain("Auto Pace");
  expect(radios[0]?.getAttribute("aria-checked")).toBe("true");

  // Auto Pace action row appears conditionally when Auto Pace is active
  await expect.element(screen.getByText("Auto Pace action")).toBeVisible();
  await userEvent.click(screen.getByRole("combobox", { name: "Auto Pace action" }));
  await userEvent.click(page.getByRole("option", { name: /Auto downgrade/ }));
  expect(savedPatches).toContainEqual({ quotaPacingActionMode: "auto_downgrade" });

  // P1-4: Locking selection keeps Auto Pace action enabled, and locking Auto Pace action keeps radios enabled.
  await screen.rerender(<Harness selectionWritable={false} actionModeWritable />);
  expect(
    [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].every((r) => r.disabled),
  ).toBe(true);
  await expect.element(screen.getByRole("combobox", { name: "Auto Pace action" })).toBeEnabled();

  await screen.rerender(<Harness selectionWritable actionModeWritable={false} />);
  expect(
    [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].every((r) => !r.disabled),
  ).toBe(true);
  await expect.element(screen.getByRole("combobox", { name: "Auto Pace action" })).toBeDisabled();

  await screen.rerender(<Harness selectionWritable actionModeWritable />);

  // Inline prompt editing opens without switching active profile or creating duplicates
  await userEvent.click(screen.getByRole("button", { name: "Edit prompt" }).first());
  await expect.element(screen.getByRole("button", { name: "Save" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

  // Verify #79 What's New spotlight resolves the real coordinator-profile-selector anchor
  startWhatsNewSpotlight({
    anchor: "coordinator-profile-selector",
    targetPath: "/settings/coordinator",
    title: "Coordinator dispatch profiles",
    body: "Switch profiles here.",
    fallbackHint: "Fallback",
  });
  await expect.element(page.getByRole("dialog", { name: "Feature highlight guide" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="whats-new-spotlight"]')).toBeNull();
  });

  // Switching to Economy saves coordinatorProfileId and hides Auto Pace action
  await userEvent.click(screen.getByRole("radio", { name: /Economy/ }));
  expect(savedPatches).toContainEqual({ coordinatorProfileId: "economy" });
  expect(document.body.textContent).not.toContain("Auto Pace action");
});

it("reorders global model tier candidates with incremented version, applies P2-2 UX fixes, and restores project tier overrides", async () => {
  let latestConfig = SAMPLE_TIERS;
  let latestOverrides: ProjectModelTierOverrides = {};
  const onUpdateTier = vi.fn();
  const emptyFirstProviders: ReadonlyArray<ServerProvider> = [
    {
      instanceId: EMPTY_INSTANCE,
      driver: ProviderDriverKind.make("opencode"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    },
    ...PROVIDERS,
  ];
  const entriesWithEmptyFirst = deriveProviderInstanceEntries(emptyFirstProviders);

  function TierHarness() {
    const [config, setConfig] = useState(SAMPLE_TIERS);
    const [overrides, setOverrides] = useState<ProjectModelTierOverrides>({});
    const tier = config.tiers.T1!;
    return (
      <div className="space-y-6">
        <section data-testid="global-tier">
          <GlobalTierRow
            tierId="T1"
            tier={tier}
            environmentId={ENV_ID}
            entries={entriesWithEmptyFirst}
            providers={emptyFirstProviders}
            settings={DEFAULT_UNIFIED_SETTINGS}
            disabled={false}
            canRemoveTier={false}
            onUpdateTier={onUpdateTier}
            onRemoveTier={() => {}}
            onAddCandidate={() => {}}
            onMoveCandidate={(candidateId, direction) => {
              const next = moveModelTierCandidate(config, "T1", candidateId, direction);
              latestConfig = next;
              setConfig(next);
            }}
            onUpdateCandidate={() => {}}
            onRemoveCandidate={() => {}}
          />
        </section>
        <section data-testid="project-tier">
          <ProjectTierRow
            tierId="T1"
            tier={tier}
            overrides={overrides}
            environmentId={ENV_ID}
            entries={ENTRIES}
            providers={PROVIDERS}
            settings={DEFAULT_UNIFIED_SETTINGS}
            disabled={false}
            onSaveOverrides={(next) => {
              latestOverrides = next;
              setOverrides(next);
            }}
          />
        </section>
      </div>
    );
  }

  await using screen = await render(<TierHarness />, { router: "/settings/coordinator" });

  const globalSection = screen.getByTestId("global-tier");

  // P2-2: Non-preset stored minRemainingPercent (17%) is included in the Reserve dropdown.
  await userEvent.click(globalSection.getByRole("combobox", { name: "T1 minimum quota reserve" }));
  await expect.element(page.getByRole("option", { name: "Reserve 17%" })).toBeVisible();
  await userEvent.keyboard("{Escape}");

  // P2-2: Rename toggle uses Cancel (never Done) and discards unsaved edits cleanly.
  await userEvent.click(globalSection.getByRole("button", { name: "Rename" }));
  const cancelBtn = globalSection.getByRole("button", { name: "Cancel" });
  await expect.element(cancelBtn).toBeVisible();
  await userEvent.fill(globalSection.getByPlaceholder("e.g. Specialist"), "Unsaved Draft");
  await userEvent.click(cancelBtn);
  expect(onUpdateTier).not.toHaveBeenCalled();

  // P2-2: CandidateAdder skips an empty enabled provider and selects the first provider with models.
  const addModelButton = globalSection.getByRole("button", { name: "Add model" });
  await expect.element(addModelButton).toBeEnabled();
  await userEvent.click(addModelButton);
  await expect
    .element(globalSection.getByRole("button", { name: "Add", exact: true }))
    .toBeVisible();
  await userEvent.click(globalSection.getByRole("button", { name: "Cancel" }));

  // Move GPT-5.4 up inside GlobalTierRow
  await expect.element(globalSection.getByText(/Claude Opus 4\.6/)).toBeVisible();
  await expect.element(globalSection.getByText(/GPT-5\.4/)).toBeVisible();
  await userEvent.click(globalSection.getByRole("button", { name: /Move .*GPT-5\.4 up/ }));

  expect(latestConfig.version).toBe(3);
  expect(latestConfig.tiers.T1?.candidates.map((c) => c.selection.model)).toEqual([
    "gpt-5.4",
    "claude-opus-4-6",
  ]);

  // Inside ProjectTierRow, move Claude Opus 4.6 up (creates project override), then restore inherited
  const projectSection = screen.getByTestId("project-tier");
  await expect.element(projectSection.getByText("Inherited")).toBeVisible();
  await userEvent.click(projectSection.getByRole("button", { name: /Move .*Claude Opus 4\.6 up/ }));
  await expect.element(projectSection.getByText("Overridden")).toBeVisible();
  expect(latestOverrides.T1?.order).toEqual(["claude-opus-4-6", "codex-gpt-5-4"]);

  await userEvent.click(projectSection.getByRole("button", { name: "Restore inherited" }));
  await expect.element(projectSection.getByText("Inherited")).toBeVisible();
  expect(latestOverrides).toEqual({});
});

it("resolves #model-tiers anchor in project scope, guards multi-environment global tiers, and enforces modelTiers managed lock", async () => {
  // P1-5A + P1-4: Project scope #model-tiers focuses #model-tiers-section and honors modelTiers managed lock.
  {
    await using screen = await renderCoordinatorRouter(
      `/settings/coordinator?project=alpha&machine=${ENV_ID}#model-tiers`,
      () => (
        <SettingsPageContainer searchTargetFallbacks={COORDINATOR_SEARCH_TARGET_FALLBACKS}>
          <CoordinatorModelTiersSectionView
            isProjectScope
            requiresSingleEnvironment={false}
            modelTiers={SAMPLE_TIERS}
            activeProjectOverrides={{ T1: { order: ["codex-gpt-5-4", "claude-opus-4-6"] } }}
            environmentId={ENV_ID}
            entries={ENTRIES}
            providers={PROVIDERS}
            settings={DEFAULT_UNIFIED_SETTINGS}
            globalWritable={false}
            projectOverridesWritable={false}
            modelTiersManagedBy="Acme Corp"
            serverScoped={false}
            onSaveGlobalTiers={() => {}}
            onSaveProjectOverrides={() => {}}
          />
        </SettingsPageContainer>
      ),
    );
    const section = document.getElementById("model-tiers-section");
    expect(section).not.toBeNull();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(section);
      expect(screen.router.state.location.hash).toBe("");
    });
    await expect.element(screen.getByText("Managed by Acme Corp.")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Restore inherited" })).toBeDisabled();
  }

  // P1-3 Web: Multi-environment global scope displays globalOnlyNotice and hides global edit controls.
  {
    await using screen = await renderCoordinatorRouter("/settings/coordinator", () => (
      <CoordinatorModelTiersSectionView
        isProjectScope={false}
        requiresSingleEnvironment
        modelTiers={SAMPLE_TIERS}
        activeProjectOverrides={undefined}
        environmentId={ENV_ID}
        entries={ENTRIES}
        providers={PROVIDERS}
        settings={DEFAULT_UNIFIED_SETTINGS}
        globalWritable
        projectOverridesWritable={false}
        serverScoped={false}
        onSaveGlobalTiers={() => {}}
        onSaveProjectOverrides={() => {}}
      />
    ));
    await expect
      .element(screen.getByText("Select one environment to edit global model tiers."))
      .toBeVisible();
    expect(document.querySelector('[role="switch"]')).toBeNull();
    expect(document.querySelector('[data-testid="model-tier-T1"]')).toBeNull();
  }
});

it("aligns ?profileProject= read/write scope and navigates CoordinatorProfileMenu directly to project scope", async () => {
  // P1-5B: Direct ?machine=&profileProject= reads and writes the target project (not environment).
  const envSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    coordinatorProfileId: "balanced",
    quotaPacingActionMode: "advisory" as const,
    projectSettingsOverrides: {
      [PROJECT_B]: {
        coordinatorProfileId: "auto",
        quotaPacingActionMode: "auto_downgrade" as const,
      },
    },
  };
  const routeState = resolveRouteScopedProfileState({
    scopeKind: "environment",
    scopedProjectId: null,
    routeProjectId: PROJECT_B,
    scopedSettings: envSettings,
    singleEnvironmentConfig: {
      settings: envSettings,
      managedPolicy: {
        organization: "Acme Corp",
        lockedSettings: [`projectSettingsOverrides.${PROJECT_B}.quotaPacingActionMode`],
      },
    },
    mixedProfile: false,
    mixedActionMode: false,
    profileSelectionWritable: true,
    actionModeLockWritable: true,
    m: mSource,
  });

  expect(routeState.routeScopedProjectId).toBe(PROJECT_B);
  expect(routeState.activeProfileId).toBe("auto");
  expect(routeState.actionMode).toBe("auto_downgrade");
  expect(routeState.selectionWritable).toBe(true);
  expect(routeState.actionModeWritable).toBe(false);
  expect(routeState.buildProfilePatch("economy")).toEqual({
    selectCoordinatorProfile: {
      projectId: PROJECT_B,
      previousId: "auto",
      id: "economy",
    },
  });
  expect(routeState.buildActionModePatch("advisory")).toEqual({
    projectSettingsOverrides: {
      [PROJECT_B]: {
        coordinatorProfileId: "auto",
        quotaPacingActionMode: "advisory",
      },
    },
  });

  // P1-5B: CoordinatorProfileMenu resolves project group and navigates directly to ?project=&machine=.
  const groups = buildSidebarProjectSnapshots({
    projects: [
      {
        id: PROJECT_A,
        environmentId: ENV_ID,
        title: "Alpha",
        workspaceRoot: "/work/alpha",
        repositoryIdentity: null,
        defaultModelSelection: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        scripts: [],
      },
      {
        id: PROJECT_B,
        environmentId: ENV_ID,
        title: "Beta",
        workspaceRoot: "/work/beta",
        repositoryIdentity: null,
        defaultModelSelection: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        scripts: [],
      },
    ],
    settings: DEFAULT_CLIENT_SETTINGS,
    primaryEnvironmentId: ENV_ID,
    resolveEnvironmentLabel: () => "Local",
  });
  const betaGroup = groups.find((group) => group.memberProjects.some((m) => m.id === PROJECT_B))!;
  expect(resolveCoordinatorProfileManageSearch(groups, ENV_ID, PROJECT_B)).toEqual({
    project: betaGroup.projectKey,
    machine: ENV_ID,
  });
  expect(
    resolveCoordinatorProfileManageSearch(groups, ENV_ID, ProjectId.make("unlisted-project")),
  ).toEqual({
    machine: ENV_ID,
    profileProject: ProjectId.make("unlisted-project"),
  });

  const list = coordinatorProfileList(envSettings, PROJECT_B, mSource);
  await using screen = await renderCoordinatorRouter("/settings/coordinator", () => (
    <CoordinatorProfileMenu
      picker={{
        active: list.current,
        profiles: list.profiles,
        locked: false,
        saving: false,
        select: async () => {},
        environmentId: ENV_ID,
        projectId: PROJECT_B,
        label: "Dispatch profile · Auto Pace",
      }}
      resolveManageSearch={() => resolveCoordinatorProfileManageSearch(groups, ENV_ID, PROJECT_B)}
    />
  ));
  await userEvent.click(screen.getByRole("button", { name: "Dispatch profile · Auto Pace" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Manage profile prompts…" }));
  await vi.waitFor(() => {
    expect(screen.router.state.location.pathname).toBe("/settings/coordinator");
    expect(screen.router.state.location.search).toEqual({
      project: betaGroup.projectKey,
      machine: ENV_ID,
    });
    expect(screen.router.state.location.hash).toBe("coordinator-profiles");
  });
});

it("prevents re-entrant resetAllTierOverrides clicks and shows error toast on failure in ProjectModelTiersSummaryRow", async () => {
  const pending = Promise.withResolvers<boolean>();
  const onReset = vi.fn(() => pending.promise);

  await using screen = await render(
    <ToastProvider>
      <ProjectModelTiersSummaryRow
        modelTiersEnabled
        overriddenTierCount={1}
        canClearTierOverrides
        onResetAllTierOverrides={onReset}
        onOpenConfigureTiers={() => {}}
      />
    </ToastProvider>,
    { router: "/settings/projects" },
  );

  const resetButton = screen.getByRole("button", { name: "Restore inherited" });
  await userEvent.click(resetButton);
  await expect.element(resetButton).toBeDisabled();
  expect(onReset).toHaveBeenCalledOnce();

  pending.resolve(false);
  await expect.element(page.getByText("Could not save project model tier overrides")).toBeVisible();
  await expect.element(resetButton).toBeEnabled();

  // When modelTiers is managed-locked (canClearTierOverrides: false), Restore inherited is hidden.
  await screen.rerender(
    <ToastProvider>
      <ProjectModelTiersSummaryRow
        modelTiersEnabled
        overriddenTierCount={1}
        canClearTierOverrides={false}
        onResetAllTierOverrides={onReset}
        onOpenConfigureTiers={() => {}}
      />
    </ToastProvider>,
  );
  await expect
    .element(screen.getByRole("button", { name: "Restore inherited" }))
    .not.toBeInTheDocument();
});
