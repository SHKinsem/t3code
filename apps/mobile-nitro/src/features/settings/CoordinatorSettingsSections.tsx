import { useAtomValue } from "@effect/atom-react";
import {
  linkedEnvironmentNames,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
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
  updatePeerRoundsLimit,
  updatePeerRoundsWarn,
} from "@t3tools/client-runtime/state/coordinator-settings";
import {
  addModelTierCandidate,
  addModelTierDefinition,
  addProjectTierCandidate,
  clearProjectTierOverride,
  formatSelectionOptionsSummary,
  isProjectTierOverrideActive,
  listEditableModelTiers,
  MODEL_TIER_RESERVE_PERCENT_OPTIONS,
  modelTierCopy,
  moveModelTierCandidate,
  moveProjectTierCandidate,
  nextAvailableModelTierId,
  removeModelTierCandidate,
  removeModelTierDefinition,
  removeProjectTierAddition,
  resolveProjectTierCandidates,
  setModelTiersEnabled,
  toggleProjectTierCandidateDisabled,
  updateModelTierCandidate,
  updateModelTierDefinition,
} from "@t3tools/client-runtime/state/model-tiers";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_COORDINATOR_ROLLOVER_SETTINGS,
  type CoordinatorRolloverSettings,
} from "@t3tools/contracts/coordinatorRollover";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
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
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { RowButton } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { buildModelOptions } from "../modelPicker/modelOptions.ts";
import { ChoiceMenuRow, Note, SETTINGS_SECTION_GAP, ToggleRow, ValueRow } from "./controls.tsx";
import { CoordinatorProfilesSection } from "./CoordinatorProfiles.tsx";
import { type KeepsSetting, ModelSettingRow } from "./ModelSettingRow.tsx";
import type { ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";

const LOCAL_EXECUTION_ENV_ID = "__local__";
const AUTO_SUMMARY_MODEL_ID = "__auto__";
const NO_LINK_NAMES = Atom.make(AsyncResult.initial<{ readonly links: ReadonlyArray<never> }>());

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
  readonly targets: ReadonlyArray<ScopedMobileSettingsTarget>;
  readonly projectSelected: boolean;
  readonly canWrite: boolean;
  readonly pending: boolean;
  readonly write: (patch: ServerSettingsPatch, keeps?: KeepsSetting) => void;
  readonly managed: (...keys: ReadonlyArray<string>) => string | undefined;
  readonly disabledFor: (key: keyof ServerSettings) => boolean;
  readonly isMixed: (key: keyof ServerSettings) => boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [advancedOpen, setAdvancedOpen] = useState(false);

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

  const linksOffered =
    singleEnvId !== null && offersLinkedEnvironments(singleEnvConfig ?? undefined);
  const linkNamesResult = useAtomValue(
    linksOffered && singleEnvId !== null
      ? peerLinkEnvironment.names({ environmentId: singleEnvId, input: {} })
      : NO_LINK_NAMES,
  );

  if (reference === null) return null;

  const environmentLabels = new Map<string, string>(
    [...presentations.entries()].map(([id, presentation]) => [id, presentation.entry.target.label]),
  );
  const linkRows = linksOffered
    ? (AsyncResult.getOrElse(linkNamesResult, () => null)?.links ?? [])
    : [];
  const linkedEnvs = linkedEnvironmentNames({
    links: linkRows,
    environments: [...presentations.entries()].map(([id, presentation]) => ({
      environmentId: id,
      label: presentation.entry.target.label,
    })),
  });

  const availableModelOptions = singleEnvConfig
    ? buildModelOptions(singleEnvConfig, null, singleEnvTarget?.projectId ?? null)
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
  const execEnvOptions = [
    { id: LOCAL_EXECUTION_ENV_ID, title: msg("This environment") },
    ...[...linkedEnvs.entries()].map(([envId, label]) => ({
      id: envId,
      title: label,
    })),
  ];

  const tiersConfig: ModelTiersConfig =
    singleEnvConfig?.settings.modelTiers ?? DEFAULT_MODEL_TIERS_CONFIG;
  const tiersLocked =
    singleEnvId === null ||
    !canWriteSingleEnv ||
    props.pending ||
    isManagedSettingPath(singleEnvConfig?.managedPolicy, "modelTiers");
  const activeProjectId = reference.projectId;
  const projectTierOverrides: ProjectModelTierOverrides =
    activeProjectId !== null
      ? (singleEnvConfig?.settings.projectSettingsOverrides[activeProjectId]?.modelTierOverrides ??
        {})
      : {};
  const projectOverridesLocked =
    singleEnvId === null ||
    activeProjectId === null ||
    !canWriteSingleEnv ||
    !props.canWrite ||
    props.pending ||
    isManagedSettingPath(singleEnvConfig?.managedPolicy, "projectSettingsOverrides");

  const commitGlobalTiers = (next: ModelTiersConfig) => {
    if (singleEnvId === null || tiersLocked) return;
    void runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId: singleEnvId, input: { patch: { modelTiers: next } } },
      { reportFailure: true },
    );
  };

  const commitProjectOverrides = (next: ProjectModelTierOverrides) => {
    if (singleEnvId === null || activeProjectId === null || projectOverridesLocked) return;
    void runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      {
        environmentId: singleEnvId,
        input: {
          patch: {
            projectSettingsOverrides: {
              [activeProjectId]: {
                ...singleEnvConfig?.settings.projectSettingsOverrides[activeProjectId],
                modelTierOverrides: next,
              },
            },
          },
        },
      },
      { reportFailure: true },
    );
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
    props.write({ coordinatorRollover: next });
  };
  const currentSummaryValue =
    rollover.summaryModelSelection === null
      ? AUTO_SUMMARY_MODEL_ID
      : encodeSelection(rollover.summaryModelSelection);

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
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      {/* 1. Default models and environment */}
      <GroupedSection
        separated
        title={m(coordinatorSettingsCopy.defaultsSectionTitle)}
        {...(props.managed(
          "defaultCoordinatorModelSelection",
          "defaultDelegateModelSelection",
          "defaultDelegateEnvironment",
        ) === undefined
          ? {}
          : {
              footer: props.managed(
                "defaultCoordinatorModelSelection",
                "defaultDelegateModelSelection",
                "defaultDelegateEnvironment",
              ),
            })}
      >
        <ModelSettingRow
          icon="brain"
          setting="defaultCoordinatorModelSelection"
          label={m(coordinatorSettingsCopy.defaultCoordinatorModelTitle)}
          targets={props.targets}
          disabled={props.disabledFor("defaultCoordinatorModelSelection")}
          onChange={props.write}
        />
        <ModelSettingRow
          icon="text.bubble"
          setting="defaultDelegateModelSelection"
          label={m(coordinatorSettingsCopy.defaultThreadModelTitle)}
          targets={props.targets}
          disabled={props.disabledFor("defaultDelegateModelSelection")}
          onChange={props.write}
        />
        <ChoiceMenuRow
          icon="desktopcomputer"
          label={m(coordinatorSettingsCopy.defaultExecutionEnvironmentTitle)}
          selected={mixedExecEnv ? null : (currentExecEnvId ?? LOCAL_EXECUTION_ENV_ID)}
          unselected={
            mixedExecEnv
              ? m(msg({ context: "values differ across targets" })`Mixed`)
              : (environmentLabels.get(currentExecEnvId ?? "") ?? currentExecEnvId ?? "")
          }
          disabled={props.disabledFor("defaultDelegateEnvironment") || singleEnvId === null}
          options={execEnvOptions}
          onSelect={(id) => {
            if (id === LOCAL_EXECUTION_ENV_ID) {
              props.write({ defaultDelegateEnvironment: null });
              return;
            }
            props.write({
              defaultDelegateEnvironment: {
                environmentId: id as EnvironmentId,
              },
            });
          }}
        />
      </GroupedSection>

      {/* 2. Model capability tiers (#59) */}
      <GroupedSection
        separated
        title={m(modelTierCopy.sectionTitle)}
        footer={
          props.projectSelected
            ? m(modelTierCopy.projectScopeHint)
            : m(modelTierCopy.enableDescription)
        }
      >
        {singleEnvId === null ? (
          <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
            <Note>{m(modelTierCopy.globalOnlyNotice)}</Note>
          </View>
        ) : props.projectSelected ? (
          !tiersConfig.enabled || editableTiers.length === 0 ? (
            <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
              <Note>{m(modelTierCopy.noConfiguredTiers)}</Note>
            </View>
          ) : (
            editableTiers.map(({ id: tierId, tier }) => {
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
                  layout={{
                    gap: 8,
                    paddingLeft: 16,
                    paddingRight: 16,
                    paddingTop: 12,
                    paddingBottom: 12,
                  }}
                >
                  <View
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
                      {`${tierId} · ${tier.name}`}
                    </Text>
                    {isOverridden ? (
                      <RowButton
                        label={m(modelTierCopy.restoreInherited)}
                        disabled={projectOverridesLocked}
                        onPress={() =>
                          commitProjectOverrides(
                            clearProjectTierOverride(projectTierOverrides, tierId),
                          )
                        }
                      />
                    ) : (
                      <Text fontSize={13} color={theme.muted}>
                        {m(modelTierCopy.inheritedBadge)}
                      </Text>
                    )}
                  </View>
                  {resolved.length === 0 ? (
                    <Text fontSize={13} color={theme.muted}>
                      {m(modelTierCopy.noCandidates)}
                    </Text>
                  ) : (
                    resolved.map((entry, idx) => (
                      <View
                        key={entry.candidate.id}
                        layout={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 8,
                          paddingTop: 4,
                          paddingBottom: 4,
                        }}
                      >
                        <Text fontSize={13} color={theme.muted}>
                          {`${idx + 1}.`}
                        </Text>
                        <Text
                          fontSize={14}
                          color={entry.effectiveEnabled ? theme.foreground : theme.muted}
                          numberOfLines={1}
                          layout={{ flex: 1 }}
                        >
                          {formatCandidateTitle(entry.candidate.selection, modelLabelMap)}
                        </Text>
                        <Pressable
                          disabled={projectOverridesLocked || idx === 0}
                          onPress={() =>
                            commitProjectOverrides(
                              moveProjectTierCandidate(
                                tier,
                                projectTierOverrides,
                                tierId,
                                entry.candidate.id,
                                "up",
                              ),
                            )
                          }
                          layout={{ padding: 6 }}
                          style={{ opacity: projectOverridesLocked || idx === 0 ? 0.35 : 1 }}
                        >
                          <Icon name="chevron.up" size={14} color={theme.iconMuted} />
                        </Pressable>
                        <Pressable
                          disabled={projectOverridesLocked || idx === resolved.length - 1}
                          onPress={() =>
                            commitProjectOverrides(
                              moveProjectTierCandidate(
                                tier,
                                projectTierOverrides,
                                tierId,
                                entry.candidate.id,
                                "down",
                              ),
                            )
                          }
                          layout={{ padding: 6 }}
                          style={{
                            opacity:
                              projectOverridesLocked || idx === resolved.length - 1 ? 0.35 : 1,
                          }}
                        >
                          <Icon name="chevron.down" size={14} color={theme.iconMuted} />
                        </Pressable>
                        {!entry.globallyDisabled ? (
                          <Pressable
                            disabled={projectOverridesLocked}
                            onPress={() =>
                              commitProjectOverrides(
                                toggleProjectTierCandidateDisabled(
                                  tier,
                                  projectTierOverrides,
                                  tierId,
                                  entry.candidate.id,
                                ),
                              )
                            }
                            layout={{ padding: 6 }}
                            style={{ opacity: projectOverridesLocked ? 0.35 : 1 }}
                          >
                            <Icon
                              name={entry.projectDisabled ? "eye.slash" : "eye"}
                              size={14}
                              color={theme.iconMuted}
                            />
                          </Pressable>
                        ) : null}
                        {entry.isAddition ? (
                          <Pressable
                            disabled={projectOverridesLocked}
                            onPress={() =>
                              commitProjectOverrides(
                                removeProjectTierAddition(
                                  tier,
                                  projectTierOverrides,
                                  tierId,
                                  entry.candidate.id,
                                ),
                              )
                            }
                            layout={{ padding: 6 }}
                            style={{ opacity: projectOverridesLocked ? 0.35 : 1 }}
                          >
                            <Icon name="trash" size={14} color={theme.iconMuted} />
                          </Pressable>
                        ) : null}
                      </View>
                    ))
                  )}
                  {addableModels.length > 0 ? (
                    <ChoiceMenuRow
                      icon="plus"
                      label={m(modelTierCopy.addCandidate)}
                      selected={null}
                      unselected=""
                      disabled={projectOverridesLocked}
                      options={addableModels.slice(0, 30).map((option) => ({
                        id: encodeSelection(option.selection),
                        title: `${option.providerLabel} · ${option.label}`,
                      }))}
                      onSelect={(id) => {
                        const picked = addableModels.find(
                          (option) => encodeSelection(option.selection) === id,
                        );
                        if (picked) {
                          commitProjectOverrides(
                            addProjectTierCandidate(
                              tier,
                              projectTierOverrides,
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
            })
          )
        ) : (
          <>
            <ToggleRow
              icon="list.number"
              title={m(modelTierCopy.enableTitle)}
              value={tiersConfig.enabled}
              disabled={tiersLocked}
              onChange={(enabled) =>
                commitGlobalTiers(setModelTiersEnabled(tiersConfig, enabled, m))
              }
            />
            {tiersConfig.enabled
              ? editableTiers.map(({ id: tierId, tier }) => {
                  const usedKeys = new Set(
                    tier.candidates.map((c) => encodeSelection(c.selection)),
                  );
                  const addableModels = availableModelOptions.filter(
                    (option) => !usedKeys.has(encodeSelection(option.selection)),
                  );
                  return (
                    <View
                      key={tierId}
                      layout={{
                        gap: 8,
                        paddingLeft: 16,
                        paddingRight: 16,
                        paddingTop: 12,
                        paddingBottom: 12,
                      }}
                    >
                      <View
                        layout={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <View layout={{ flex: 1, gap: 2 }}>
                          <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
                            {`${tierId} · ${tier.name}`}
                          </Text>
                          {tier.scenario ? (
                            <Text fontSize={13} color={theme.muted} numberOfLines={2}>
                              {tier.scenario}
                            </Text>
                          ) : null}
                        </View>
                        {editableTiers.length > 1 ? (
                          <Pressable
                            disabled={tiersLocked}
                            onPress={() =>
                              commitGlobalTiers(removeModelTierDefinition(tiersConfig, tierId))
                            }
                            layout={{ padding: 6 }}
                            style={{ opacity: tiersLocked ? 0.35 : 1 }}
                          >
                            <Icon name="trash" size={15} color={theme.iconMuted} />
                          </Pressable>
                        ) : null}
                      </View>

                      {tier.candidates.length === 0 ? (
                        <Text fontSize={13} color={theme.muted}>
                          {m(modelTierCopy.noCandidates)}
                        </Text>
                      ) : (
                        tier.candidates.map((candidate, idx) => {
                          const isDisabled = candidate.enabled === false;
                          return (
                            <View
                              key={candidate.id}
                              layout={{
                                flexDirection: "row",
                                alignItems: "center",
                                gap: 8,
                                paddingTop: 4,
                                paddingBottom: 4,
                              }}
                            >
                              <Text fontSize={13} color={theme.muted}>
                                {`${idx + 1}.`}
                              </Text>
                              <Text
                                fontSize={14}
                                color={isDisabled ? theme.muted : theme.foreground}
                                numberOfLines={1}
                                layout={{ flex: 1 }}
                              >
                                {formatCandidateTitle(candidate.selection, modelLabelMap)}
                              </Text>
                              <Pressable
                                disabled={tiersLocked || idx === 0}
                                onPress={() =>
                                  commitGlobalTiers(
                                    moveModelTierCandidate(tiersConfig, tierId, candidate.id, "up"),
                                  )
                                }
                                layout={{ padding: 6 }}
                                style={{ opacity: tiersLocked || idx === 0 ? 0.35 : 1 }}
                              >
                                <Icon name="chevron.up" size={14} color={theme.iconMuted} />
                              </Pressable>
                              <Pressable
                                disabled={tiersLocked || idx === tier.candidates.length - 1}
                                onPress={() =>
                                  commitGlobalTiers(
                                    moveModelTierCandidate(
                                      tiersConfig,
                                      tierId,
                                      candidate.id,
                                      "down",
                                    ),
                                  )
                                }
                                layout={{ padding: 6 }}
                                style={{
                                  opacity:
                                    tiersLocked || idx === tier.candidates.length - 1 ? 0.35 : 1,
                                }}
                              >
                                <Icon name="chevron.down" size={14} color={theme.iconMuted} />
                              </Pressable>
                              <Pressable
                                disabled={tiersLocked}
                                onPress={() =>
                                  commitGlobalTiers(
                                    updateModelTierCandidate(tiersConfig, tierId, candidate.id, {
                                      enabled: isDisabled,
                                    }),
                                  )
                                }
                                layout={{ padding: 6 }}
                                style={{ opacity: tiersLocked ? 0.35 : 1 }}
                              >
                                <Icon
                                  name={isDisabled ? "eye.slash" : "eye"}
                                  size={14}
                                  color={theme.iconMuted}
                                />
                              </Pressable>
                              <Pressable
                                disabled={tiersLocked}
                                onPress={() =>
                                  commitGlobalTiers(
                                    removeModelTierCandidate(tiersConfig, tierId, candidate.id),
                                  )
                                }
                                layout={{ padding: 6 }}
                                style={{ opacity: tiersLocked ? 0.35 : 1 }}
                              >
                                <Icon name="trash" size={14} color={theme.iconMuted} />
                              </Pressable>
                            </View>
                          );
                        })
                      )}

                      {addableModels.length > 0 ? (
                        <ChoiceMenuRow
                          icon="plus"
                          label={m(modelTierCopy.addCandidate)}
                          selected={null}
                          unselected=""
                          disabled={tiersLocked}
                          options={addableModels.slice(0, 30).map((option) => ({
                            id: encodeSelection(option.selection),
                            title: `${option.providerLabel} · ${option.label}`,
                          }))}
                          onSelect={(id) => {
                            const picked = addableModels.find(
                              (option) => encodeSelection(option.selection) === id,
                            );
                            if (picked) {
                              commitGlobalTiers(
                                addModelTierCandidate(
                                  tiersConfig,
                                  tierId,
                                  picked.selection,
                                  "medium",
                                ),
                              );
                            }
                          }}
                        />
                      ) : null}

                      <ChoiceMenuRow
                        label={m(modelTierCopy.onExhaustedLabel)}
                        selected={tier.onExhausted}
                        disabled={tiersLocked}
                        options={[
                          { id: "ask" as const, title: modelTierCopy.onExhaustedAsk },
                          { id: "downgrade" as const, title: modelTierCopy.onExhaustedDowngrade },
                        ]}
                        onSelect={(policy) =>
                          commitGlobalTiers(
                            updateModelTierDefinition(tiersConfig, tierId, { onExhausted: policy }),
                          )
                        }
                      />

                      <ChoiceMenuRow
                        label={m(modelTierCopy.minRemainingLabel)}
                        selected={String(tier.minRemainingPercent)}
                        disabled={tiersLocked}
                        options={MODEL_TIER_RESERVE_PERCENT_OPTIONS.map((pct) => ({
                          id: String(pct),
                          title: `${pct}%`,
                        }))}
                        onSelect={(id) => {
                          const parsed = Number(id);
                          if (Number.isFinite(parsed)) {
                            commitGlobalTiers(
                              updateModelTierDefinition(tiersConfig, tierId, {
                                minRemainingPercent: parsed,
                              }),
                            );
                          }
                        }}
                      />
                    </View>
                  );
                })
              : null}
            {tiersConfig.enabled && nextTierId !== null ? (
              <GroupedRow
                title={`${m(modelTierCopy.addTier)} (${nextTierId})`}
                icon="plus"
                disabled={tiersLocked}
                onPress={() =>
                  commitGlobalTiers(addModelTierDefinition(tiersConfig, nextTierId, m))
                }
              />
            ) : null}
          </>
        )}
      </GroupedSection>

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
          onSelectProfile={(profileId) => props.write({ coordinatorProfileId: profileId })}
          onSelectActionMode={(mode) => props.write({ quotaPacingActionMode: mode })}
        />
      ) : (
        <GroupedSection
          separated
          title={m(profileCopy.title)}
          footer={m(profileCopy.chooseEnvironment)}
        >
          <ChoiceMenuRow
            icon="slider.horizontal.3"
            label={m(profileCopy.title)}
            selected={mixedProfile ? null : activeProfileId}
            unselected={m(msg({ context: "values differ across targets" })`Mixed`)}
            disabled={props.disabledFor("coordinatorProfileId")}
            options={fallbackProfileList.profiles.map((profile) => ({
              id: profile.id,
              title: profile.name,
            }))}
            onSelect={(id) => props.write({ coordinatorProfileId: id })}
          />
          {!mixedProfile && activeProfileId === "auto" ? (
            <ChoiceMenuRow
              icon="slider.horizontal.3"
              label={m(profileCopy.paceActionLabel)}
              selected={mixedActionMode ? null : actionMode}
              unselected={m(msg({ context: "values differ across targets" })`Mixed`)}
              disabled={props.disabledFor("quotaPacingActionMode")}
              options={[
                {
                  id: "advisory" as const,
                  title: profileCopy.paceActionAdvisory,
                  description: profileCopy.paceActionAdvisoryDescription,
                },
                {
                  id: "auto_downgrade" as const,
                  title: profileCopy.paceActionAutoDowngrade,
                  description: profileCopy.paceActionAutoDowngradeDescription,
                },
              ]}
              onSelect={(mode) => props.write({ quotaPacingActionMode: mode })}
            />
          ) : null}
        </GroupedSection>
      )}

      {/* 4. Rollover & context */}
      <GroupedSection
        separated
        title={m(coordinatorSettingsCopy.rolloverSectionTitle)}
        {...(props.managed("coordinatorRollover") === undefined
          ? {}
          : { footer: props.managed("coordinatorRollover") })}
      >
        <ToggleRow
          icon="arrow.triangle.2.circlepath"
          title={m(msg("Coordinator rolling sessions"))}
          description={m(
            msg(
              "Start a fresh session with a rolling handoff summary when cache goes cold or nears limit.",
            ),
          )}
          value={rollover.enabled}
          disabled={rolloverDisabled}
          onChange={(enabled) => updateRollover({ ...rollover, enabled })}
        />
        {rollover.enabled ? (
          <>
            <ChoiceMenuRow
              label={m(msg("Cold-cache rollover threshold"))}
              selected={String(rollover.softThresholdTokens)}
              disabled={rolloverDisabled}
              options={COORDINATOR_ROLLOVER_SOFT_THRESHOLD_OPTIONS.map((tokens) => ({
                id: String(tokens),
                title: msg`${{ count: tokens / 1_000 }}k tokens`,
              }))}
              onSelect={(id) => {
                const parsed = Number(id);
                if (Number.isFinite(parsed)) {
                  updateRollover({ ...rollover, softThresholdTokens: Math.round(parsed) });
                }
              }}
            />
            <ChoiceMenuRow
              label={m(msg("Hard context limit"))}
              selected={String(rollover.hardThresholdRatio)}
              disabled={rolloverDisabled}
              options={COORDINATOR_ROLLOVER_HARD_RATIO_OPTIONS.map((ratio) => ({
                id: String(ratio),
                title: `${Math.round(ratio * 100)}%`,
              }))}
              onSelect={(id) => {
                const parsed = Number(id);
                if (Number.isFinite(parsed)) {
                  updateRollover({ ...rollover, hardThresholdRatio: parsed });
                }
              }}
            />
            <ChoiceMenuRow
              label={m(msg("Recent turns kept verbatim"))}
              selected={String(rollover.recentTurnsToKeep)}
              disabled={rolloverDisabled}
              options={COORDINATOR_ROLLOVER_RECENT_TURNS_OPTIONS.map((turns) => ({
                id: String(turns),
                title: msg`${{ count: turns }} turns`,
              }))}
              onSelect={(id) => {
                const parsed = Number(id);
                if (Number.isFinite(parsed)) {
                  updateRollover({ ...rollover, recentTurnsToKeep: Math.round(parsed) });
                }
              }}
            />
            <ChoiceMenuRow
              label={m(msg("Antigravity prompt cache TTL"))}
              selected={String(rollover.cacheTtlMinutes.antigravity)}
              disabled={rolloverDisabled}
              options={COORDINATOR_ROLLOVER_TTL_MINUTE_OPTIONS.map((minutes) => ({
                id: String(minutes),
                title: msg`${{ count: minutes }} min`,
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
            <ChoiceMenuRow
              label={m(msg("Codex prompt cache TTL"))}
              selected={String(rollover.cacheTtlMinutes.codex)}
              disabled={rolloverDisabled}
              options={COORDINATOR_ROLLOVER_TTL_MINUTE_OPTIONS.map((minutes) => ({
                id: String(minutes),
                title: msg`${{ count: minutes }} min`,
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
            <ChoiceMenuRow
              label={m(msg("Other prompt cache TTL"))}
              selected={String(rollover.cacheTtlMinutes.other)}
              disabled={rolloverDisabled}
              options={COORDINATOR_ROLLOVER_TTL_MINUTE_OPTIONS.map((minutes) => ({
                id: String(minutes),
                title: msg`${{ count: minutes }} min`,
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
            <ChoiceMenuRow
              label={m(msg("Summary model"))}
              selected={currentSummaryValue}
              unselected={
                rollover.summaryModelSelection
                  ? `${rollover.summaryModelSelection.instanceId} · ${rollover.summaryModelSelection.model}`
                  : m(msg("Automatic (cheapest available)"))
              }
              disabled={rolloverDisabled}
              options={[
                { id: AUTO_SUMMARY_MODEL_ID, title: msg("Automatic (cheapest available)") },
                ...availableModelOptions.slice(0, 25).map((option) => ({
                  id: encodeSelection(option.selection),
                  title: `${option.providerLabel} · ${option.label}`,
                })),
              ]}
              onSelect={(id) => {
                if (id === AUTO_SUMMARY_MODEL_ID) {
                  updateRollover({ ...rollover, summaryModelSelection: null });
                  return;
                }
                const picked = availableModelOptions.find(
                  (option) => encodeSelection(option.selection) === id,
                );
                if (picked) {
                  updateRollover({ ...rollover, summaryModelSelection: picked.selection });
                }
              }}
            />
          </>
        ) : null}
      </GroupedSection>

      {/* 5. Advanced rules (collapsed by default) */}
      <GroupedSection separated>
        <GroupedRow
          icon="slider.horizontal.3"
          title={m(coordinatorSettingsCopy.advancedSectionTitle)}
          subtitle={advancedSummary}
          chevron
          onPress={() => setAdvancedOpen((open) => !open)}
        />
        {advancedOpen ? (
          <>
            <ChoiceMenuRow
              label={`${m(coordinatorSettingsCopy.peerRoundsTitle)} · ${m(coordinatorSettingsCopy.peerRoundsWarnLabel)}`}
              selected={mixedPeerRounds ? null : String(peerRounds.warn)}
              unselected={m(msg({ context: "values differ across targets" })`Mixed`)}
              disabled={props.disabledFor("peerRounds")}
              options={peerRoundChoices(peerRounds.warn).map((count) => ({
                id: String(count),
                title: String(count),
              }))}
              onSelect={(id) => {
                const parsed = Number(id);
                if (Number.isFinite(parsed)) {
                  props.write({ peerRounds: updatePeerRoundsWarn(peerRounds, parsed) });
                }
              }}
            />
            <ChoiceMenuRow
              label={`${m(coordinatorSettingsCopy.peerRoundsTitle)} · ${m(coordinatorSettingsCopy.peerRoundsLimitLabel)}`}
              selected={mixedPeerRounds ? null : String(peerRounds.limit)}
              unselected={m(msg({ context: "values differ across targets" })`Mixed`)}
              disabled={props.disabledFor("peerRounds")}
              options={peerRoundChoices(peerRounds.limit).map((count) => ({
                id: String(count),
                title: String(count),
              }))}
              onSelect={(id) => {
                const parsed = Number(id);
                if (Number.isFinite(parsed)) {
                  props.write({ peerRounds: updatePeerRoundsLimit(peerRounds, parsed) });
                }
              }}
            />
            <ValueRow
              label={m(coordinatorSettingsCopy.wakeCommandsTitle)}
              line={
                wakeCommands.length > 0
                  ? wakeCommands
                      .map((item) => `${item.label} (${item.timeoutSeconds}s)`)
                      .join(" · ")
                  : m(coordinatorSettingsCopy.wakeCommandsNone)
              }
              value={m(coordinatorSettingsCopy.wakeCommandsManageAction)}
              chevron="right"
              onPress={() => {
                if (singleEnvId !== null) {
                  navigation.push("LinkedEnvironments", { environmentId: singleEnvId });
                } else {
                  navigation.push("Environments");
                }
              }}
            />
            <ValueRow
              label={m(coordinatorSettingsCopy.contextGuardrailsTitle)}
              line={m(coordinatorSettingsCopy.contextGuardrailsDescription)}
              value={m(
                msg`${{ runs: HOT_THREAD_RUN_COUNT_GUARDRAIL }} runs · ${{ tokens: Math.round(rollover.softThresholdTokens / 1_000) }}k / ${{ percent: Math.round(rollover.hardThresholdRatio * 100) }}%`,
              )}
            />
            <ValueRow
              label={m(coordinatorSettingsCopy.questionTriageTitle)}
              line={m(coordinatorSettingsCopy.questionTriageDescription)}
              value={m(msg`${{ seconds: QUESTION_TRIAGE_TIMEOUT_SECONDS }}s`)}
            />
          </>
        ) : null}
      </GroupedSection>
    </View>
  );
}
