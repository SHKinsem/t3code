import { coordinatorProfileList } from "@t3tools/client-runtime/state/coordinator-profiles";
import {
  moveModelTierCandidate,
  setModelTiersEnabled,
} from "@t3tools/client-runtime/state/model-tiers";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_MODEL_TIERS_CONFIG,
  type ModelTiersConfig,
  type ProjectModelTierOverrides,
} from "@t3tools/contracts/modelTiers";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { QuotaPaceActionMode } from "@t3tools/contracts/quotaPacing";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { mSource } from "gt-react";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { deriveProviderInstanceEntries } from "~/providerInstances";
import { __resetWhatsNewStoreForTests, startWhatsNewSpotlight } from "~/whatsNewStore";
import { render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { WhatsNewSpotlightOverlay } from "../whatsNew/WhatsNewSpotlightOverlay";
import { GlobalTierRow, ProjectTierRow } from "./CoordinatorModelTiersSettings";
import { CoordinatorProfileListView } from "./CoordinatorProfileSettings";

const ENV_ID = EnvironmentId.make("env-local");
const CLAUDE_INSTANCE = ProviderInstanceId.make("claudeAgent");
const CODEX_INSTANCE = ProviderInstanceId.make("codex");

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

it("renders flat dispatch profiles with Auto Pace first, toggles conditional Auto Pace action, supports inline prompt editing, and attaches What's New spotlight", async () => {
  __resetWhatsNewStoreForTests();
  const savedPatches: Array<Record<string, unknown>> = [];

  function Harness() {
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
          selectionWritable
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

it("reorders global model tier candidates with incremented version and restores project tier overrides", async () => {
  const initialConfig: ModelTiersConfig = {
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
        minRemainingPercent: 10,
      },
    },
  };

  let latestConfig = initialConfig;
  let latestOverrides: ProjectModelTierOverrides = {};

  function TierHarness() {
    const [config, setConfig] = useState(initialConfig);
    const [overrides, setOverrides] = useState<ProjectModelTierOverrides>({});
    const tier = config.tiers.T1!;
    return (
      <div className="space-y-6">
        <section data-testid="global-tier">
          <GlobalTierRow
            tierId="T1"
            tier={tier}
            environmentId={ENV_ID}
            entries={ENTRIES}
            providers={PROVIDERS}
            settings={DEFAULT_UNIFIED_SETTINGS}
            disabled={false}
            canRemoveTier={false}
            onUpdateTier={() => {}}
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

  // Move GPT-5.4 up inside GlobalTierRow
  const globalSection = screen.getByTestId("global-tier");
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
