import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_COORDINATOR_ROLLOVER_SETTINGS } from "@t3tools/contracts/coordinatorRollover";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { DEFAULT_QUOTA_PACE_ACTION_MODE } from "@t3tools/contracts/quotaPacing";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  coordinatorProfileList,
  profileCopy,
} from "@t3tools/client-runtime/state/coordinator-profiles";
import {
  coordinatorSettingsCopy,
  formatModelTiersOverrideCount,
} from "@t3tools/client-runtime/state/coordinator-settings";
import {
  countProjectModelTierOverrides,
  modelTierCopy,
} from "@t3tools/client-runtime/state/model-tiers";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, RotateCcwIcon } from "lucide-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { PeerRoundsRow } from "./CoordinatorAdvancedRulesSettings";
import { CoordinatorDefaultsRows } from "./CoordinatorDefaultsSettings";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function ProjectModelTiersSummaryRow({
  modelTiersEnabled,
  overriddenTierCount,
  canClearTierOverrides,
  onResetAllTierOverrides,
  onOpenConfigureTiers,
}: {
  readonly modelTiersEnabled: boolean;
  readonly overriddenTierCount: number;
  readonly canClearTierOverrides: boolean;
  readonly onResetAllTierOverrides: () => Promise<boolean>;
  readonly onOpenConfigureTiers: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [resettingTiers, setResettingTiers] = useState(false);

  const handleReset = async () => {
    if (!canClearTierOverrides || resettingTiers) return;
    setResettingTiers(true);
    const ok = await onResetAllTierOverrides().catch(() => false);
    setResettingTiers(false);
    if (!ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not save project model tier overrides`,
      });
    }
  };

  return (
    <SettingsRow
      title={m(coordinatorSettingsCopy.modelTiersOverrideTitle)}
      description={
        !modelTiersEnabled
          ? m(coordinatorSettingsCopy.modelTiersDisabledSummary)
          : overriddenTierCount > 0
            ? formatModelTiersOverrideCount(overriddenTierCount, m)
            : m(coordinatorSettingsCopy.modelTiersInheritedSummary)
      }
      control={
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {canClearTierOverrides ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={resettingTiers}
              onClick={() => void handleReset()}
            >
              <RotateCcwIcon className="size-3" aria-hidden="true" />
              {m(modelTierCopy.restoreInherited)}
            </Button>
          ) : null}
          <Button type="button" size="xs" variant="outline" onClick={onOpenConfigureTiers}>
            {m(coordinatorSettingsCopy.modelTiersManageAction)}
          </Button>
        </div>
      }
    />
  );
}

export function ProjectCoordinatorOverridesSection({
  projectKey,
}: {
  readonly projectKey: string;
}) {
  if (useOptionalSettingsScope() === null) return null;
  return <ProjectCoordinatorOverridesContent projectKey={projectKey} />;
}

function ProjectCoordinatorOverridesContent({ projectKey }: { readonly projectKey: string }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { search, target, targets, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const updateEnvironmentSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const writableIds = useEnvironmentsWithScope(connectedEnvironments, AuthSettingsWriteScope);

  const mixedProfile = useScopedSettingsMixed(["coordinatorProfileId"]);
  const mixedActionMode = useScopedSettingsMixed(["quotaPacingActionMode"]);
  const mixedRollover = useScopedSettingsMixed(["coordinatorRollover"]);

  const profileList = coordinatorProfileList(settings, target?.projectId ?? null, m);
  const activeProfileId = mixedProfile ? null : settings.coordinatorProfileId;
  const activeProfile =
    activeProfileId !== null
      ? (profileList.profiles.find((profile) => profile.id === activeProfileId) ??
        profileList.current)
      : null;
  const rollover = settings.coordinatorRollover ?? DEFAULT_COORDINATOR_ROLLOVER_SETTINGS;
  const actionMode = settings.quotaPacingActionMode ?? DEFAULT_QUOTA_PACE_ACTION_MODE;

  const projectTierOverrides =
    target?.projectId != null
      ? connectedEnvironments.find((env) => env.environmentId === target.environmentId)
          ?.serverConfig?.settings.projectSettingsOverrides[target.projectId]?.modelTierOverrides
      : undefined;
  const overriddenTierCount = countProjectModelTierOverrides(projectTierOverrides);
  const modelTiersManaged = connectedEnvironments.some((env) =>
    isManagedSettingPath(env.serverConfig?.managedPolicy, "modelTiers"),
  );
  const canClearTierOverrides =
    overriddenTierCount > 0 &&
    !modelTiersManaged &&
    targets.length > 0 &&
    targets.every((entry) => entry.projectId !== null && writableIds.has(entry.environmentId));

  const openCoordinatorSettings = (hash = "") => {
    void navigate({
      to: "/settings/coordinator",
      search: {
        project: projectKey,
        ...(search.machine ? { machine: search.machine } : {}),
        ...(search.checkout ? { checkout: search.checkout } : {}),
      },
      hash,
      hashScrollIntoView: false,
      state: { settingsTargetHighlight: hash.length > 0 },
    });
  };

  const resetAllTierOverrides = async (): Promise<boolean> => {
    const byEnv = new Map<
      EnvironmentId,
      Record<ProjectId, ServerSettings["projectSettingsOverrides"][ProjectId]>
    >();
    for (const candidate of targets) {
      if (candidate.projectId === null) continue;
      const envConfig = connectedEnvironments.find(
        (env) => env.environmentId === candidate.environmentId,
      )?.serverConfig;
      if (!envConfig) continue;
      const currentEntry = envConfig.settings.projectSettingsOverrides[candidate.projectId] ?? {};
      const existing = byEnv.get(candidate.environmentId) ?? {};
      existing[candidate.projectId] = { ...currentEntry, modelTierOverrides: {} };
      byEnv.set(candidate.environmentId, existing);
    }
    const results = await Promise.all(
      [...byEnv.entries()].map(([environmentId, projectSettingsOverrides]) =>
        updateEnvironmentSettings({
          environmentId,
          input: { patch: { projectSettingsOverrides } },
        }),
      ),
    );
    return !results.some((result) => result._tag === "Failure");
  };

  return (
    <SettingsSection
      title={m(coordinatorSettingsCopy.projectOverridesSectionTitle)}
      headerAction={
        <Button type="button" size="xs" variant="outline" onClick={() => openCoordinatorSettings()}>
          {m(coordinatorSettingsCopy.openCoordinatorSettings)}
          <ArrowUpRightIcon className="size-3" aria-hidden="true" />
        </Button>
      }
    >
      <CoordinatorDefaultsRows />

      <SettingsRow
        serverScoped
        settingKeys={["coordinatorProfileId"]}
        mixed={mixedProfile}
        title={m(profileCopy.title)}
        description={m(profileCopy.description)}
        control={
          <Select
            value={mixedProfile ? null : (activeProfile?.id ?? null)}
            onValueChange={(value) => {
              if (value) updateSettings({ coordinatorProfileId: value });
            }}
          >
            <SelectTrigger size="sm" aria-label={m(profileCopy.title)}>
              <SelectValue>
                {mixedProfile
                  ? gt({ context: "values differ across targets" })`Mixed`
                  : (activeProfile?.name ?? profileList.current.name)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {profileList.profiles.map((profile) => (
                <SelectItem key={profile.id} value={profile.id}>
                  {profile.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />

      {!mixedProfile && activeProfile?.id === "auto" ? (
        <SettingsRow
          serverScoped
          settingKeys={["quotaPacingActionMode"]}
          mixed={mixedActionMode}
          title={m(profileCopy.paceActionLabel)}
          description={m(profileCopy.paceActionDescription)}
          control={
            <Select
              value={mixedActionMode ? null : actionMode}
              onValueChange={(value) => {
                if (value === "advisory" || value === "auto_downgrade") {
                  updateSettings({ quotaPacingActionMode: value });
                }
              }}
            >
              <SelectTrigger size="sm" aria-label={m(profileCopy.paceActionLabel)}>
                <SelectValue>
                  {mixedActionMode
                    ? gt({ context: "values differ across targets" })`Mixed`
                    : actionMode === "auto_downgrade"
                      ? m(profileCopy.paceActionAutoDowngrade)
                      : m(profileCopy.paceActionAdvisory)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value="advisory">{m(profileCopy.paceActionAdvisory)}</SelectItem>
                <SelectItem value="auto_downgrade">
                  {m(profileCopy.paceActionAutoDowngrade)}
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      ) : null}

      <ProjectModelTiersSummaryRow
        modelTiersEnabled={settings.modelTiers.enabled}
        overriddenTierCount={overriddenTierCount}
        canClearTierOverrides={canClearTierOverrides}
        onResetAllTierOverrides={resetAllTierOverrides}
        onOpenConfigureTiers={() => openCoordinatorSettings("model-tiers")}
      />

      <SettingsRow
        serverScoped
        settingKeys={["coordinatorRollover"]}
        mixed={mixedRollover}
        title={m(coordinatorSettingsCopy.rolloverSectionTitle)}
        description={gt`Automatically refresh long Coordinator sessions with a rolling summary when the prompt cache expires or approaches the context limit.`}
        control={
          <Switch
            checked={rollover.enabled}
            disabled={connectedEnvironments.length === 0}
            aria-label={gt`Enable Coordinator rolling sessions`}
            onCheckedChange={(checked) =>
              updateSettings({ coordinatorRollover: { ...rollover, enabled: Boolean(checked) } })
            }
          />
        }
      />

      <PeerRoundsRow />
    </SettingsSection>
  );
}
