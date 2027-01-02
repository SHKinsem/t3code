import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { textGenerationConfig } from "@t3tools/client-runtime/settings-models";
import {
  coordinatorProfileList,
  profileCopy,
} from "@t3tools/client-runtime/state/coordinator-profiles";
import {
  COORDINATOR_ROLLOVER_HARD_RATIO_OPTIONS,
  COORDINATOR_ROLLOVER_RECENT_TURNS_OPTIONS,
  COORDINATOR_ROLLOVER_SOFT_THRESHOLD_OPTIONS,
  COORDINATOR_ROLLOVER_TTL_MINUTE_OPTIONS,
  coordinatorSettingsCopy,
  formatAdvancedRulesSummary,
  HOT_THREAD_RUN_COUNT_GUARDRAIL,
  listConfiguredWakeCommands,
  PEER_ROUNDS_OPTIONS,
  QUESTION_TRIAGE_TIMEOUT_SECONDS,
  selectDelegateEnvironment,
  updatePeerRoundsLimit,
  updatePeerRoundsWarn,
} from "@t3tools/client-runtime/state/coordinator-settings";
import {
  addModelTierCandidate,
  addModelTierDefinition,
  addProjectTierCandidate,
  clearProjectTierOverride,
  commitQueuedGlobalModelTiers,
  commitQueuedProjectModelTierOverrides,
  formatSelectionOptionsSummary,
  isProjectTierOverrideActive,
  listEditableModelTiers,
  modelTierCopy,
  modelTierReservePercentChoices,
  moveModelTierCandidate,
  moveProjectTierCandidate,
  nextAvailableModelTierId,
  removeModelTierCandidate,
  removeModelTierDefinition,
  removeProjectTierAddition,
  resolveModelTiersLocks,
  resolveProjectTierCandidates,
  setModelTiersEnabled,
  toggleModelTierCandidateEnabled,
  toggleProjectTierCandidateDisabled,
  updateModelTierDefinition,
} from "@t3tools/client-runtime/state/model-tiers";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_COORDINATOR_ROLLOVER_SETTINGS,
  type CoordinatorRolloverSettings,
} from "@t3tools/contracts/coordinatorRollover";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_MODEL_TIERS_CONFIG,
  type ModelTiersConfig,
  type ProjectModelTierOverrides,
} from "@t3tools/contracts/modelTiers";
import {
  DEFAULT_QUOTA_PACE_ACTION_MODE,
  type QuotaPaceActionMode,
} from "@t3tools/contracts/quotaPacing";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { buildModelOptions } from "../../lib/modelOptions";
import { useEnvironments } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { CoordinatorProfilesSection } from "./CoordinatorProfiles";
import { ModelSettingRow } from "./ModelSetting";
import type { ScopedMobileSettingsTarget } from "./settings-scoped-server";
import { queueSettingsSave } from "./useSettingsWriter";

const LOCAL_EXECUTION_ENV_ID = "__local__";
const AUTO_SUMMARY_MODEL_ID = "__auto__";

function encodeSelection(selection: ModelSelection): string {
  return `${selection.instanceId}::${selection.model}`;
}

function peerRoundChoices(current: number): ReadonlyArray<number> {
  return (PEER_ROUNDS_OPTIONS as readonly number[]).includes(current)
    ? PEER_ROUNDS_OPTIONS
    : [...PEER_ROUNDS_OPTIONS, current].sort((a, b) => a - b);
}

function formatCandidateTitle(
  selection: ModelSelection,
  modelLabels: ReadonlyMap<string, string>,
): string {
  const key = encodeSelection(selection);
  const base = modelLabels.get(key) ?? `${selection.instanceId} · ${selection.model}`;
  const summary = formatSelectionOptionsSummary(selection);
  return summary ? `${base} (${summary})` : base;
}

export function CoordinatorSettingsSections(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly projectSelected: boolean;
  readonly canWriteSettings: boolean;
  readonly pending: boolean;
  readonly write: (patch: ServerSettingsPatch) => Promise<boolean>;
  readonly managed: (...keys: string[]) => string | undefined;
  readonly disabledFor: (key: keyof ServerSettings) => boolean;
  readonly isMixed: (key: keyof ServerSettings) => boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environments } = useEnvironments();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const updateEnvSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: true,
  });
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [tiersDraft, setTiersDraft] = useState<{
    readonly scopeKey: string;
    readonly value: ModelTiersConfig;
    readonly pending: number;
  } | null>(null);
  const [overridesDraft, setOverridesDraft] = useState<{
    readonly scopeKey: string;
    readonly base: ProjectModelTierOverrides;
    readonly value: ProjectModelTierOverrides;
    readonly pending: number;
  } | null>(null);

  const reference = props.targets[0] ?? null;
  const uniqueEnvIds = [
    ...new Set(props.targets.map((target) => target.environment.environmentId)),
  ];
  const singleEnvId = uniqueEnvIds.length === 1 ? (uniqueEnvIds[0] ?? null) : null;
  const singleEnvTarget = singleEnvId !== null ? props.targets[0] : null;
  const singleEnvConfig = singleEnvId !== null ? (configs.get(singleEnvId) ?? null) : null;
  const canWriteSingleEnv = useEnvironmentScope(
    singleEnvId ?? reference?.environment.environmentId ?? ("" as EnvironmentId),
    AuthSettingsWriteScope,
  );

  const wantedRemoteEnvIds: EnvironmentId[] =
    reference?.settings.defaultDelegateEnvironment != null
      ? [reference.settings.defaultDelegateEnvironment.environmentId]
      : [];
  const linkedEnvs = useLinkedEnvironments(singleEnvId, wantedRemoteEnvIds);

  if (reference === null) return null;

  const environmentLabels = new Map<string, string>(
    environments.map((environment) => [environment.environmentId, environment.label]),
  );

  const availableModelOptions = singleEnvConfig
    ? buildModelOptions(
        singleEnvConfig,
        null,
        undefined,
        singleEnvTarget?.projectId ?? null,
      ).filter((option) => !option.isUnavailable && !option.isRetired)
    : [];
  const modelLabelMap = new Map<string, string>(
    availableModelOptions.map((option) => [
      encodeSelection(option.selection),
      `${option.providerLabel} · ${option.label}`,
    ]),
  );

  const mixedExecEnv = props.isMixed("defaultDelegateEnvironment");
  const currentExecEnv = reference.settings.defaultDelegateEnvironment;
  const currentExecEnvId = currentExecEnv?.environmentId ?? null;
  const execEnvLabel = mixedExecEnv
    ? gt({ context: "values differ across targets" })`Mixed`
    : currentExecEnvId === null
      ? gt`This environment`
      : (linkedEnvs.get(currentExecEnvId) ??
        environmentLabels.get(currentExecEnvId) ??
        currentExecEnvId);

  const execEnvActions = [
    {
      id: LOCAL_EXECUTION_ENV_ID,
      title: gt`This environment`,
      state: !mixedExecEnv && currentExecEnvId === null ? ("on" as const) : ("off" as const),
    },
    ...[...linkedEnvs.entries()].map(([envId, label]) => ({
      id: envId,
      title: label,
      state: !mixedExecEnv && currentExecEnvId === envId ? ("on" as const) : ("off" as const),
    })),
  ];

  const serverTiersConfig: ModelTiersConfig =
    singleEnvConfig?.settings.modelTiers ?? DEFAULT_MODEL_TIERS_CONFIG;
  const activeProjectId = reference.projectId;
  const tierScopeKey = `${singleEnvId ?? ""}:${activeProjectId ?? ""}`;
  const tiersConfig: ModelTiersConfig =
    tiersDraft !== null &&
    tiersDraft.scopeKey === tierScopeKey &&
    (tiersDraft.pending > 0 || serverTiersConfig.version < tiersDraft.value.version)
      ? tiersDraft.value
      : serverTiersConfig;
  const { globalTiersLocked: tiersLocked, projectOverridesLocked } = resolveModelTiersLocks({
    singleEnvironment: singleEnvId !== null,
    projectId: activeProjectId,
    canWriteGlobal: canWriteSingleEnv,
    canWriteProject: props.canWriteSettings,
    pending: props.pending,
    managedPolicy: singleEnvConfig?.managedPolicy,
  });
  const serverProjectTierOverrides: ProjectModelTierOverrides =
    activeProjectId !== null
      ? (singleEnvConfig?.settings.projectSettingsOverrides[activeProjectId]?.modelTierOverrides ??
        {})
      : {};
  const projectTierOverrides: ProjectModelTierOverrides =
    overridesDraft !== null &&
    overridesDraft.scopeKey === tierScopeKey &&
    (overridesDraft.pending > 0 || overridesDraft.base === serverProjectTierOverrides)
      ? overridesDraft.value
      : serverProjectTierOverrides;

  const commitGlobalTiers = (transform: (current: ModelTiersConfig) => ModelTiersConfig) => {
    if (singleEnvId === null || singleEnvConfig === null || tiersLocked) return;
    setTiersDraft((prev) => {
      const current =
        prev !== null &&
        prev.scopeKey === tierScopeKey &&
        (prev.pending > 0 || serverTiersConfig.version < prev.value.version)
          ? prev.value
          : serverTiersConfig;
      return {
        scopeKey: tierScopeKey,
        value: transform(current),
        pending: prev?.scopeKey === tierScopeKey ? prev.pending + 1 : 1,
      };
    });
    void commitQueuedGlobalModelTiers({
      environmentId: singleEnvId,
      fallbackSettings: singleEnvConfig.settings,
      queue: queueSettingsSave,
      transform,
      persist: (patch) =>
        updateEnvSettings({
          environmentId: singleEnvId,
          input: { patch },
        }),
    }).then((result) => {
      setTiersDraft((prev) => {
        if (prev === null || prev.scopeKey !== tierScopeKey) return prev;
        const nextPending = Math.max(0, prev.pending - 1);
        if (nextPending > 0) return { ...prev, pending: nextPending };
        return result.ok && result.value !== null
          ? { scopeKey: tierScopeKey, value: result.value, pending: 0 }
          : null;
      });
    });
  };

  const commitProjectOverrides = (
    transform: (
      tiers: ModelTiersConfig,
      currentOverrides: ProjectModelTierOverrides,
    ) => ProjectModelTierOverrides,
  ) => {
    if (
      singleEnvId === null ||
      singleEnvConfig === null ||
      activeProjectId === null ||
      projectOverridesLocked
    ) {
      return;
    }
    setOverridesDraft((prev) => {
      const current =
        prev !== null &&
        prev.scopeKey === tierScopeKey &&
        (prev.pending > 0 || prev.base === serverProjectTierOverrides)
          ? prev.value
          : serverProjectTierOverrides;
      return {
        scopeKey: tierScopeKey,
        base: prev?.scopeKey === tierScopeKey ? prev.base : serverProjectTierOverrides,
        value: transform(tiersConfig, current),
        pending: prev?.scopeKey === tierScopeKey ? prev.pending + 1 : 1,
      };
    });
    void commitQueuedProjectModelTierOverrides({
      environmentId: singleEnvId,
      projectId: activeProjectId,
      fallbackSettings: singleEnvConfig.settings,
      queue: queueSettingsSave,
      transform,
      persist: (patch) =>
        updateEnvSettings({
          environmentId: singleEnvId,
          input: { patch },
        }),
    }).then((result) => {
      setOverridesDraft((prev) => {
        if (prev === null || prev.scopeKey !== tierScopeKey) return prev;
        const nextPending = Math.max(0, prev.pending - 1);
        if (nextPending > 0) return { ...prev, pending: nextPending };
        return result.ok && result.value !== null
          ? { scopeKey: tierScopeKey, base: prev.base, value: result.value, pending: 0 }
          : null;
      });
    });
  };

  const editableTiers = listEditableModelTiers(tiersConfig);
  const nextTierId = nextAvailableModelTierId(tiersConfig);

  const mixedProfile = props.isMixed("coordinatorProfileId");
  const mixedActionMode = props.isMixed("quotaPacingActionMode");
  const activeProfileId = mixedProfile ? null : reference.settings.coordinatorProfileId;
  const actionMode: QuotaPaceActionMode =
    reference.settings.quotaPacingActionMode ?? DEFAULT_QUOTA_PACE_ACTION_MODE;
  const fallbackProfileList = coordinatorProfileList(reference.settings, reference.projectId, m);

  const rollover: CoordinatorRolloverSettings =
    reference.settings.coordinatorRollover ?? DEFAULT_COORDINATOR_ROLLOVER_SETTINGS;
  const rolloverDisabled = props.disabledFor("coordinatorRollover");
  const updateRollover = (next: CoordinatorRolloverSettings) => {
    void props.write({ coordinatorRollover: next });
  };
  const summaryModelOptions = singleEnvConfig
    ? buildModelOptions(
        textGenerationConfig(singleEnvConfig),
        null,
        undefined,
        singleEnvTarget?.projectId ?? null,
      ).filter((option) => !option.isUnavailable && !option.isRetired)
    : [];
  const currentSummaryValue =
    rollover.summaryModelSelection === null
      ? AUTO_SUMMARY_MODEL_ID
      : encodeSelection(rollover.summaryModelSelection);
  const currentSummaryLabel =
    rollover.summaryModelSelection === null
      ? gt`Automatic (cheapest available)`
      : (modelLabelMap.get(currentSummaryValue) ??
        `${rollover.summaryModelSelection.instanceId} · ${rollover.summaryModelSelection.model}`);

  const peerRounds = reference.settings.peerRounds ?? DEFAULT_SERVER_SETTINGS.peerRounds;
  const mixedPeerRounds = props.isMixed("peerRounds");
  const wakeCommands = uniqueEnvIds.flatMap((envId) => {
    const config = configs.get(envId);
    return config
      ? listConfiguredWakeCommands(config.settings.peerLinkWakeCommands, environmentLabels)
      : [];
  });
  const advancedSummary = formatAdvancedRulesSummary(
    {
      peerRounds,
      wakeCommandCount: wakeCommands.length,
      mixedPeerRounds,
    },
    m,
  );

  return (
    <View className="gap-6">
      {/* 1. Default models and environment */}
      <SettingsSection
        separated
        title={m(coordinatorSettingsCopy.defaultsSectionTitle)}
        footer={props.managed(
          "defaultCoordinatorModelSelection",
          "defaultDelegateModelSelection",
          "defaultDelegateEnvironment",
        )}
      >
        <ModelSettingRow
          icon="brain"
          setting="defaultCoordinatorModelSelection"
          label={m(coordinatorSettingsCopy.defaultCoordinatorModelTitle)}
          targets={props.targets}
          disabled={props.disabledFor("defaultCoordinatorModelSelection")}
        />
        <ModelSettingRow
          icon="text.bubble"
          setting="defaultDelegateModelSelection"
          label={m(coordinatorSettingsCopy.defaultThreadModelTitle)}
          targets={props.targets}
          disabled={props.disabledFor("defaultDelegateModelSelection")}
        />
        <SettingsSelectRow
          icon="desktopcomputer"
          label={m(coordinatorSettingsCopy.defaultExecutionEnvironmentTitle)}
          value={execEnvLabel}
          disabled={props.disabledFor("defaultDelegateEnvironment") || singleEnvId === null}
          actions={execEnvActions}
          onSelect={(id) => {
            void props.write({
              defaultDelegateEnvironment: selectDelegateEnvironment(
                currentExecEnv,
                id === LOCAL_EXECUTION_ENV_ID ? null : (id as EnvironmentId),
                { mixed: mixedExecEnv },
              ),
            });
          }}
        />
      </SettingsSection>

      {/* 2. Model capability tiers (#59) */}
      <SettingsSection
        title={m(modelTierCopy.sectionTitle)}
        footer={
          props.projectSelected
            ? m(modelTierCopy.projectScopeHint)
            : m(modelTierCopy.enableDescription)
        }
      >
        {singleEnvId === null ? (
          <Text className="px-4 py-3 text-sm text-foreground-muted">
            {m(modelTierCopy.globalOnlyNotice)}
          </Text>
        ) : props.projectSelected ? (
          !tiersConfig.enabled || editableTiers.length === 0 ? (
            <Text className="px-4 py-3 text-sm text-foreground-muted">
              {m(modelTierCopy.noConfiguredTiers)}
            </Text>
          ) : (
            <View>
              {editableTiers.map(({ id: tierId, tier }, tierIdx) => {
                const override = projectTierOverrides[tierId];
                const isOverridden = isProjectTierOverrideActive(override);
                const resolved = resolveProjectTierCandidates(tier, override);
                const activeKeys = new Set(
                  resolved.map((entry) => encodeSelection(entry.candidate.selection)),
                );
                const addableModels = availableModelOptions.filter(
                  (option) => !activeKeys.has(encodeSelection(option.selection)),
                );
                return (
                  <View
                    key={tierId}
                    className={
                      tierIdx > 0 ? "border-t border-border-subtle px-4 py-3" : "px-4 py-3"
                    }
                  >
                    <View className="flex-row items-center justify-between gap-2 pb-2">
                      <Text className="font-t3-medium text-foreground">
                        {`${tierId} · ${tier.name}`}
                      </Text>
                      {isOverridden ? (
                        <Button
                          size="compact"
                          tone="text"
                          label={m(modelTierCopy.restoreInherited)}
                          disabled={projectOverridesLocked}
                          onPress={() =>
                            commitProjectOverrides((_tiers, current) =>
                              clearProjectTierOverride(current, tierId),
                            )
                          }
                        />
                      ) : (
                        <Text className="text-xs text-foreground-muted">
                          {m(modelTierCopy.inheritedBadge)}
                        </Text>
                      )}
                    </View>
                    {resolved.length === 0 ? (
                      <Text className="pb-2 text-xs text-foreground-muted">
                        {m(modelTierCopy.noCandidates)}
                      </Text>
                    ) : (
                      resolved.map((entry, idx) => (
                        <View
                          key={entry.candidate.id}
                          className="flex-row items-center gap-2 border-t border-border-subtle/60 py-2"
                        >
                          <Text className="w-5 text-xs text-foreground-muted">{idx + 1}.</Text>
                          <Text
                            className={`min-w-0 flex-1 text-sm ${
                              !entry.effectiveEnabled
                                ? "text-foreground-muted line-through"
                                : "text-foreground"
                            }`}
                            numberOfLines={1}
                          >
                            {formatCandidateTitle(entry.candidate.selection, modelLabelMap)}
                          </Text>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={m(modelTierCopy.moveUp)}
                            disabled={projectOverridesLocked || idx === 0}
                            className="p-1.5 disabled:opacity-35"
                            onPress={() =>
                              commitProjectOverrides((latestTiers, current) =>
                                moveProjectTierCandidate(
                                  latestTiers.tiers[tierId] ?? tier,
                                  current,
                                  tierId,
                                  entry.candidate.id,
                                  "up",
                                ),
                              )
                            }
                          >
                            <SymbolView
                              name="chevron.up"
                              size={14}
                              tintColorClassName="accent-icon"
                            />
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={m(modelTierCopy.moveDown)}
                            disabled={projectOverridesLocked || idx === resolved.length - 1}
                            className="p-1.5 disabled:opacity-35"
                            onPress={() =>
                              commitProjectOverrides((latestTiers, current) =>
                                moveProjectTierCandidate(
                                  latestTiers.tiers[tierId] ?? tier,
                                  current,
                                  tierId,
                                  entry.candidate.id,
                                  "down",
                                ),
                              )
                            }
                          >
                            <SymbolView
                              name="chevron.down"
                              size={14}
                              tintColorClassName="accent-icon"
                            />
                          </Pressable>
                          {!entry.globallyDisabled ? (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={m(
                                entry.projectDisabled
                                  ? modelTierCopy.enableCandidate
                                  : modelTierCopy.disableCandidate,
                              )}
                              disabled={projectOverridesLocked}
                              className="p-1.5 disabled:opacity-35"
                              onPress={() =>
                                commitProjectOverrides((latestTiers, current) =>
                                  toggleProjectTierCandidateDisabled(
                                    latestTiers.tiers[tierId] ?? tier,
                                    current,
                                    tierId,
                                    entry.candidate.id,
                                  ),
                                )
                              }
                            >
                              <SymbolView
                                name={entry.projectDisabled ? "eye.slash" : "eye"}
                                size={14}
                                tintColorClassName="accent-icon"
                              />
                            </Pressable>
                          ) : null}
                          {entry.isAddition ? (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={m(modelTierCopy.removeCandidate)}
                              disabled={projectOverridesLocked}
                              className="p-1.5 disabled:opacity-35"
                              onPress={() =>
                                commitProjectOverrides((latestTiers, current) =>
                                  removeProjectTierAddition(
                                    latestTiers.tiers[tierId] ?? tier,
                                    current,
                                    tierId,
                                    entry.candidate.id,
                                  ),
                                )
                              }
                            >
                              <SymbolView name="trash" size={14} tintColorClassName="accent-icon" />
                            </Pressable>
                          ) : null}
                        </View>
                      ))
                    )}
                    {addableModels.length > 0 ? (
                      <SettingsSelectRow
                        borderTop
                        icon="plus"
                        label={m(modelTierCopy.addCandidate)}
                        value=""
                        disabled={projectOverridesLocked}
                        actions={addableModels.slice(0, 30).map((option) => ({
                          id: encodeSelection(option.selection),
                          title: `${option.providerLabel} · ${option.label}`,
                        }))}
                        onSelect={(id) => {
                          const picked = addableModels.find(
                            (option) => encodeSelection(option.selection) === id,
                          );
                          if (picked) {
                            commitProjectOverrides((latestTiers, current) =>
                              addProjectTierCandidate(
                                latestTiers.tiers[tierId] ?? tier,
                                current,
                                tierId,
                                picked.selection,
                                "medium",
                              ),
                            );
                          }
                        }}
                      />
                    ) : null}
                  </View>
                );
              })}
            </View>
          )
        ) : (
          <View>
            <SettingsSwitchRow
              icon="list.number"
              label={m(modelTierCopy.enableTitle)}
              value={tiersConfig.enabled}
              disabled={tiersLocked}
              onValueChange={(enabled) =>
                commitGlobalTiers((current) => setModelTiersEnabled(current, enabled, m))
              }
            />
            {tiersConfig.enabled ? (
              <>
                {editableTiers.map(({ id: tierId, tier }) => {
                  const usedKeys = new Set(
                    tier.candidates.map((c) => encodeSelection(c.selection)),
                  );
                  const addableModels = availableModelOptions.filter(
                    (option) => !usedKeys.has(encodeSelection(option.selection)),
                  );
                  return (
                    <View key={tierId} className="border-t border-border-subtle px-4 py-3">
                      <View className="flex-row items-center justify-between gap-2 pb-1">
                        <View className="min-w-0 flex-1">
                          <Text className="font-t3-medium text-foreground">
                            {`${tierId} · ${tier.name}`}
                          </Text>
                          {tier.scenario ? (
                            <Text className="text-xs text-foreground-muted" numberOfLines={2}>
                              {tier.scenario}
                            </Text>
                          ) : null}
                        </View>
                        {editableTiers.length > 1 ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={m(modelTierCopy.removeTier)}
                            disabled={tiersLocked}
                            className="p-1.5 disabled:opacity-35"
                            onPress={() =>
                              commitGlobalTiers((current) =>
                                removeModelTierDefinition(current, tierId),
                              )
                            }
                          >
                            <SymbolView name="trash" size={15} tintColorClassName="accent-icon" />
                          </Pressable>
                        ) : null}
                      </View>

                      {tier.candidates.length === 0 ? (
                        <Text className="py-2 text-xs text-foreground-muted">
                          {m(modelTierCopy.noCandidates)}
                        </Text>
                      ) : (
                        tier.candidates.map((candidate, idx) => {
                          const isDisabled = candidate.enabled === false;
                          return (
                            <View
                              key={candidate.id}
                              className="flex-row items-center gap-1.5 border-t border-border-subtle/60 py-2"
                            >
                              <Text className="w-5 text-xs text-foreground-muted">{idx + 1}.</Text>
                              <Text
                                className={`min-w-0 flex-1 text-sm ${
                                  isDisabled
                                    ? "text-foreground-muted line-through"
                                    : "text-foreground"
                                }`}
                                numberOfLines={1}
                              >
                                {formatCandidateTitle(candidate.selection, modelLabelMap)}
                              </Text>
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={m(modelTierCopy.moveUp)}
                                disabled={tiersLocked || idx === 0}
                                className="p-1.5 disabled:opacity-35"
                                onPress={() =>
                                  commitGlobalTiers((current) =>
                                    moveModelTierCandidate(current, tierId, candidate.id, "up"),
                                  )
                                }
                              >
                                <SymbolView
                                  name="chevron.up"
                                  size={14}
                                  tintColorClassName="accent-icon"
                                />
                              </Pressable>
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={m(modelTierCopy.moveDown)}
                                disabled={tiersLocked || idx === tier.candidates.length - 1}
                                className="p-1.5 disabled:opacity-35"
                                onPress={() =>
                                  commitGlobalTiers((current) =>
                                    moveModelTierCandidate(current, tierId, candidate.id, "down"),
                                  )
                                }
                              >
                                <SymbolView
                                  name="chevron.down"
                                  size={14}
                                  tintColorClassName="accent-icon"
                                />
                              </Pressable>
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={m(
                                  isDisabled
                                    ? modelTierCopy.enableCandidate
                                    : modelTierCopy.disableCandidate,
                                )}
                                disabled={tiersLocked}
                                className="p-1.5 disabled:opacity-35"
                                onPress={() =>
                                  commitGlobalTiers((current) =>
                                    toggleModelTierCandidateEnabled(current, tierId, candidate.id),
                                  )
                                }
                              >
                                <SymbolView
                                  name={isDisabled ? "eye.slash" : "eye"}
                                  size={14}
                                  tintColorClassName="accent-icon"
                                />
                              </Pressable>
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={m(modelTierCopy.removeCandidate)}
                                disabled={tiersLocked}
                                className="p-1.5 disabled:opacity-35"
                                onPress={() =>
                                  commitGlobalTiers((current) =>
                                    removeModelTierCandidate(current, tierId, candidate.id),
                                  )
                                }
                              >
                                <SymbolView
                                  name="trash"
                                  size={14}
                                  tintColorClassName="accent-icon"
                                />
                              </Pressable>
                            </View>
                          );
                        })
                      )}

                      {addableModels.length > 0 ? (
                        <SettingsSelectRow
                          borderTop
                          icon="plus"
                          label={m(modelTierCopy.addCandidate)}
                          value=""
                          disabled={tiersLocked}
                          actions={addableModels.slice(0, 30).map((option) => ({
                            id: encodeSelection(option.selection),
                            title: `${option.providerLabel} · ${option.label}`,
                          }))}
                          onSelect={(id) => {
                            const picked = addableModels.find(
                              (option) => encodeSelection(option.selection) === id,
                            );
                            if (picked) {
                              commitGlobalTiers((current) =>
                                addModelTierCandidate(current, tierId, picked.selection, "medium"),
                              );
                            }
                          }}
                        />
                      ) : null}

                      <SettingsSelectRow
                        borderTop
                        label={m(modelTierCopy.onExhaustedLabel)}
                        value={m(modelTierCopy.exhaustedPolicyLabel(tier.onExhausted))}
                        disabled={tiersLocked}
                        actions={[
                          {
                            id: "ask",
                            title: m(modelTierCopy.onExhaustedAsk),
                            state: tier.onExhausted === "ask" ? "on" : "off",
                          },
                          {
                            id: "downgrade",
                            title: m(modelTierCopy.onExhaustedDowngrade),
                            state: tier.onExhausted === "downgrade" ? "on" : "off",
                          },
                        ]}
                        onSelect={(id) => {
                          if (id === "ask" || id === "downgrade") {
                            commitGlobalTiers((current) =>
                              updateModelTierDefinition(current, tierId, {
                                onExhausted: id,
                              }),
                            );
                          }
                        }}
                      />

                      <SettingsSelectRow
                        borderTop
                        label={m(modelTierCopy.minRemainingLabel)}
                        value={`${tier.minRemainingPercent}%`}
                        disabled={tiersLocked}
                        actions={modelTierReservePercentChoices(tier.minRemainingPercent).map(
                          (pct) => ({
                            id: String(pct),
                            title: `${pct}%`,
                            state: tier.minRemainingPercent === pct ? "on" : "off",
                          }),
                        )}
                        onSelect={(id) => {
                          const parsed = Number(id);
                          if (Number.isFinite(parsed)) {
                            commitGlobalTiers((current) =>
                              updateModelTierDefinition(current, tierId, {
                                minRemainingPercent: parsed,
                              }),
                            );
                          }
                        }}
                      />
                    </View>
                  );
                })}

                {nextTierId !== null ? (
                  <View className="border-t border-border-subtle px-2 py-1">
                    <Button
                      size="compact"
                      tone="text"
                      icon="plus"
                      label={`${m(modelTierCopy.addTier)} (${nextTierId})`}
                      disabled={tiersLocked}
                      onPress={() =>
                        commitGlobalTiers((current) =>
                          addModelTierDefinition(current, nextTierId, m),
                        )
                      }
                    />
                  </View>
                ) : null}
              </>
            ) : null}
          </View>
        )}
      </SettingsSection>

      {/* 3. Dispatch profiles (#80) */}
      {singleEnvId !== null ? (
        <CoordinatorProfilesSection
          key={`${singleEnvId}:${reference.projectId ?? ""}`}
          environmentId={singleEnvId}
          projectId={reference.projectId}
          activeProfileId={activeProfileId}
          actionMode={actionMode}
          mixedProfile={mixedProfile}
          mixedActionMode={mixedActionMode}
          selectionDisabled={props.disabledFor("coordinatorProfileId")}
          actionModeDisabled={props.disabledFor("quotaPacingActionMode")}
          onSelectProfile={(profileId) => void props.write({ coordinatorProfileId: profileId })}
          onSelectActionMode={(mode) => void props.write({ quotaPacingActionMode: mode })}
        />
      ) : (
        <SettingsSection
          separated
          title={m(profileCopy.title)}
          footer={m(profileCopy.chooseEnvironment)}
        >
          <SettingsSelectRow
            icon="slider.horizontal.3"
            label={m(profileCopy.title)}
            value={
              mixedProfile
                ? gt({ context: "values differ across targets" })`Mixed`
                : (fallbackProfileList.profiles.find((p) => p.id === activeProfileId)?.name ??
                  fallbackProfileList.current.name)
            }
            disabled={props.disabledFor("coordinatorProfileId")}
            actions={fallbackProfileList.profiles.map((profile) => ({
              id: profile.id,
              title: profile.name,
              state: !mixedProfile && activeProfileId === profile.id ? "on" : "off",
            }))}
            onSelect={(id) => void props.write({ coordinatorProfileId: id })}
          />
          {!mixedProfile && activeProfileId === "auto" ? (
            <SettingsSelectRow
              icon="slider.horizontal.3"
              label={m(profileCopy.paceActionLabel)}
              value={
                mixedActionMode
                  ? gt({ context: "values differ across targets" })`Mixed`
                  : actionMode === "auto_downgrade"
                    ? m(profileCopy.paceActionAutoDowngrade)
                    : m(profileCopy.paceActionAdvisory)
              }
              disabled={props.disabledFor("quotaPacingActionMode")}
              actions={[
                {
                  id: "advisory",
                  title: m(profileCopy.paceActionAdvisory),
                  state: !mixedActionMode && actionMode === "advisory" ? "on" : "off",
                },
                {
                  id: "auto_downgrade",
                  title: m(profileCopy.paceActionAutoDowngrade),
                  state: !mixedActionMode && actionMode === "auto_downgrade" ? "on" : "off",
                },
              ]}
              onSelect={(id) => {
                if (id === "advisory" || id === "auto_downgrade") {
                  void props.write({ quotaPacingActionMode: id });
                }
              }}
            />
          ) : null}
        </SettingsSection>
      )}

      {/* 4. Rollover & context */}
      <SettingsSection
        separated
        title={m(coordinatorSettingsCopy.rolloverSectionTitle)}
        footer={props.managed("coordinatorRollover")}
      >
        <SettingsSwitchRow
          icon="arrow.triangle.2.circlepath"
          label={gt`Coordinator rolling sessions`}
          subtitle={gt`Start a fresh session with a rolling handoff summary when cache goes cold or nears limit.`}
          value={rollover.enabled}
          disabled={rolloverDisabled}
          onValueChange={(enabled) => updateRollover({ ...rollover, enabled })}
        />
        {rollover.enabled ? (
          <>
            <SettingsSelectRow
              label={gt`Cold-cache rollover threshold`}
              value={gt`${{ count: Math.round(rollover.softThresholdTokens / 1_000) }}k tokens`}
              disabled={rolloverDisabled}
              actions={COORDINATOR_ROLLOVER_SOFT_THRESHOLD_OPTIONS.map((tokens) => ({
                id: String(tokens),
                title: gt`${{ count: tokens / 1_000 }}k tokens`,
                state: rollover.softThresholdTokens === tokens ? "on" : "off",
              }))}
              onSelect={(id) => {
                const parsed = Number(id);
                if (Number.isFinite(parsed)) {
                  updateRollover({ ...rollover, softThresholdTokens: Math.round(parsed) });
                }
              }}
            />
            <SettingsSelectRow
              label={gt`Hard context limit`}
              value={`${Math.round(rollover.hardThresholdRatio * 100)}%`}
              disabled={rolloverDisabled}
              actions={COORDINATOR_ROLLOVER_HARD_RATIO_OPTIONS.map((ratio) => ({
                id: String(ratio),
                title: `${Math.round(ratio * 100)}%`,
                state: rollover.hardThresholdRatio === ratio ? "on" : "off",
              }))}
              onSelect={(id) => {
                const parsed = Number(id);
                if (Number.isFinite(parsed)) {
                  updateRollover({ ...rollover, hardThresholdRatio: parsed });
                }
              }}
            />
            <SettingsSelectRow
              label={gt`Recent turns kept verbatim`}
              value={gt`${{ count: rollover.recentTurnsToKeep }} turns`}
              disabled={rolloverDisabled}
              actions={COORDINATOR_ROLLOVER_RECENT_TURNS_OPTIONS.map((turns) => ({
                id: String(turns),
                title: gt`${{ count: turns }} turns`,
                state: rollover.recentTurnsToKeep === turns ? "on" : "off",
              }))}
              onSelect={(id) => {
                const parsed = Number(id);
                if (Number.isFinite(parsed)) {
                  updateRollover({ ...rollover, recentTurnsToKeep: Math.round(parsed) });
                }
              }}
            />
            <SettingsSelectRow
              label={gt`Antigravity prompt cache TTL`}
              value={gt`${{ count: rollover.cacheTtlMinutes.antigravity }} min`}
              disabled={rolloverDisabled}
              actions={COORDINATOR_ROLLOVER_TTL_MINUTE_OPTIONS.map((minutes) => ({
                id: String(minutes),
                title: gt`${{ count: minutes }} min`,
                state: rollover.cacheTtlMinutes.antigravity === minutes ? "on" : "off",
              }))}
              onSelect={(id) => {
                const parsed = Number(id);
                if (Number.isFinite(parsed)) {
                  updateRollover({
                    ...rollover,
                    cacheTtlMinutes: {
                      ...rollover.cacheTtlMinutes,
                      antigravity: Math.round(parsed),
                    },
                  });
                }
              }}
            />
            <SettingsSelectRow
              label={gt`Codex prompt cache TTL`}
              value={gt`${{ count: rollover.cacheTtlMinutes.codex }} min`}
              disabled={rolloverDisabled}
              actions={COORDINATOR_ROLLOVER_TTL_MINUTE_OPTIONS.map((minutes) => ({
                id: String(minutes),
                title: gt`${{ count: minutes }} min`,
                state: rollover.cacheTtlMinutes.codex === minutes ? "on" : "off",
              }))}
              onSelect={(id) => {
                const parsed = Number(id);
                if (Number.isFinite(parsed)) {
                  updateRollover({
                    ...rollover,
                    cacheTtlMinutes: { ...rollover.cacheTtlMinutes, codex: Math.round(parsed) },
                  });
                }
              }}
            />
            <SettingsSelectRow
              label={gt`Other prompt cache TTL`}
              value={gt`${{ count: rollover.cacheTtlMinutes.other }} min`}
              disabled={rolloverDisabled}
              actions={COORDINATOR_ROLLOVER_TTL_MINUTE_OPTIONS.map((minutes) => ({
                id: String(minutes),
                title: gt`${{ count: minutes }} min`,
                state: rollover.cacheTtlMinutes.other === minutes ? "on" : "off",
              }))}
              onSelect={(id) => {
                const parsed = Number(id);
                if (Number.isFinite(parsed)) {
                  updateRollover({
                    ...rollover,
                    cacheTtlMinutes: { ...rollover.cacheTtlMinutes, other: Math.round(parsed) },
                  });
                }
              }}
            />
            <SettingsSelectRow
              label={gt`Summary model`}
              value={currentSummaryLabel}
              disabled={rolloverDisabled}
              actions={[
                {
                  id: AUTO_SUMMARY_MODEL_ID,
                  title: gt`Automatic (cheapest available)`,
                  state: rollover.summaryModelSelection === null ? "on" : "off",
                },
                ...summaryModelOptions.slice(0, 25).map((option) => ({
                  id: encodeSelection(option.selection),
                  title: `${option.providerLabel} · ${option.label}`,
                  state:
                    currentSummaryValue === encodeSelection(option.selection)
                      ? ("on" as const)
                      : ("off" as const),
                })),
              ]}
              onSelect={(id) => {
                if (id === AUTO_SUMMARY_MODEL_ID) {
                  updateRollover({ ...rollover, summaryModelSelection: null });
                  return;
                }
                const picked = summaryModelOptions.find(
                  (option) => encodeSelection(option.selection) === id,
                );
                if (picked) {
                  updateRollover({ ...rollover, summaryModelSelection: picked.selection });
                }
              }}
            />
          </>
        ) : null}
      </SettingsSection>

      {/* 5. Advanced rules (collapsed by default) */}
      <SettingsSection>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: advancedOpen }}
          className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70"
          onPress={() => setAdvancedOpen((open) => !open)}
        >
          <SymbolView name="slider.horizontal.3" size={20} tintColorClassName="accent-icon" />
          <View className="min-w-0 flex-1 gap-0.5">
            <Text textRole="body" className="text-foreground">
              {m(coordinatorSettingsCopy.advancedSectionTitle)}
            </Text>
            <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
              {advancedSummary}
            </Text>
          </View>
          <SymbolView
            name={advancedOpen ? "chevron.down" : "chevron.right"}
            size={16}
            tintColorClassName="accent-chevron"
          />
        </Pressable>

        {advancedOpen ? (
          <View className="border-t border-border-subtle">
            <SettingsSelectRow
              label={`${m(coordinatorSettingsCopy.peerRoundsTitle)} · ${m(coordinatorSettingsCopy.peerRoundsWarnLabel)}`}
              value={
                mixedPeerRounds
                  ? gt({ context: "values differ across targets" })`Mixed`
                  : String(peerRounds.warn)
              }
              disabled={props.disabledFor("peerRounds")}
              actions={peerRoundChoices(peerRounds.warn).map((count) => ({
                id: String(count),
                title: String(count),
                state: !mixedPeerRounds && peerRounds.warn === count ? "on" : "off",
              }))}
              onSelect={(id) => {
                const parsed = Number(id);
                if (Number.isFinite(parsed)) {
                  void props.write({ peerRounds: updatePeerRoundsWarn(peerRounds, parsed) });
                }
              }}
            />
            <SettingsSelectRow
              borderTop
              label={`${m(coordinatorSettingsCopy.peerRoundsTitle)} · ${m(coordinatorSettingsCopy.peerRoundsLimitLabel)}`}
              value={
                mixedPeerRounds
                  ? gt({ context: "values differ across targets" })`Mixed`
                  : String(peerRounds.limit)
              }
              disabled={props.disabledFor("peerRounds")}
              actions={peerRoundChoices(peerRounds.limit).map((count) => ({
                id: String(count),
                title: String(count),
                state: !mixedPeerRounds && peerRounds.limit === count ? "on" : "off",
              }))}
              onSelect={(id) => {
                const parsed = Number(id);
                if (Number.isFinite(parsed)) {
                  void props.write({ peerRounds: updatePeerRoundsLimit(peerRounds, parsed) });
                }
              }}
            />

            <Pressable
              accessibilityRole="button"
              className="flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
              onPress={() => {
                if (singleEnvId !== null) {
                  navigation.navigate("SettingsLinkedEnvironments", { environmentId: singleEnvId });
                } else {
                  navigation.navigate("SettingsEnvironments");
                }
              }}
            >
              <View className="min-w-0 flex-1 gap-0.5">
                <Text textRole="body" className="text-foreground">
                  {m(coordinatorSettingsCopy.wakeCommandsTitle)}
                </Text>
                <Text textRole="footnote" className="text-foreground-muted">
                  {wakeCommands.length > 0
                    ? wakeCommands
                        .map((item) => `${item.label} (${item.timeoutSeconds}s)`)
                        .join(" · ")
                    : m(coordinatorSettingsCopy.wakeCommandsNone)}
                </Text>
              </View>
              <SymbolView name="chevron.right" size={16} tintColorClassName="accent-chevron" />
            </Pressable>

            <View className="gap-1 border-t border-border-subtle px-4 py-3">
              <Text textRole="body" className="text-foreground">
                {m(coordinatorSettingsCopy.contextGuardrailsTitle)}
              </Text>
              <Text textRole="footnote" className="text-foreground-muted">
                {m(coordinatorSettingsCopy.contextGuardrailsDescription)}
              </Text>
              <Text textRole="footnote" className="text-foreground">
                {gt`${{ runs: HOT_THREAD_RUN_COUNT_GUARDRAIL }} runs · ${{ tokens: Math.round(rollover.softThresholdTokens / 1_000) }}k / ${{ percent: Math.round(rollover.hardThresholdRatio * 100) }}%`}
              </Text>
            </View>

            <View className="gap-1 border-t border-border-subtle px-4 py-3">
              <Text textRole="body" className="text-foreground">
                {m(coordinatorSettingsCopy.questionTriageTitle)}
              </Text>
              <Text textRole="footnote" className="text-foreground-muted">
                {m(coordinatorSettingsCopy.questionTriageDescription)}
              </Text>
              <Text textRole="footnote" className="text-foreground">
                {gt`${{ seconds: QUESTION_TRIAGE_TIMEOUT_SECONDS }}s`}
              </Text>
            </View>
          </View>
        ) : null}
      </SettingsSection>
    </View>
  );
}
