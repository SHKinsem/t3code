import {
  coordinatorSettingsCopy,
  formatAdvancedRulesSummary,
  HOT_THREAD_RUN_COUNT_GUARDRAIL,
  listConfiguredWakeCommands,
  PEER_ROUNDS_OPTIONS,
  QUESTION_TRIAGE_TIMEOUT_SECONDS,
  updatePeerRoundsLimit,
  updatePeerRoundsWarn,
} from "@t3tools/client-runtime/state/coordinator-settings";
import { DEFAULT_COORDINATOR_ROLLOVER_SETTINGS } from "@t3tools/contracts/coordinatorRollover";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { useNavigate } from "@tanstack/react-router";
import * as Equal from "effect/Equal";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";

import { useEnvironments } from "../../state/environments";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

function peerRoundChoices(current: number): ReadonlyArray<number> {
  return (PEER_ROUNDS_OPTIONS as readonly number[]).includes(current)
    ? PEER_ROUNDS_OPTIONS
    : [...PEER_ROUNDS_OPTIONS, current].toSorted((a, b) => a - b);
}

export function PeerRoundsRow() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["peerRounds"]);
  const peerRounds = settings.peerRounds ?? DEFAULT_SERVER_SETTINGS.peerRounds;
  const isDirty = !Equal.equals(peerRounds, DEFAULT_SERVER_SETTINGS.peerRounds);
  const warnOptions = peerRoundChoices(peerRounds.warn);
  const limitOptions = peerRoundChoices(peerRounds.limit);

  return (
    <SettingsRow
      serverScoped
      settingKeys={["peerRounds"]}
      mixed={mixed}
      {...setting("peer-rounds")}
      title={m(coordinatorSettingsCopy.peerRoundsTitle)}
      description={m(coordinatorSettingsCopy.peerRoundsDescription)}
      resetAction={
        isDirty ? (
          <SettingResetButton
            ariaLabel={gt`Reset peer message rounds to default`}
            onClick={() => updateSettings({ peerRounds: DEFAULT_SERVER_SETTINGS.peerRounds })}
          />
        ) : null
      }
      control={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-muted-foreground">
              {m(coordinatorSettingsCopy.peerRoundsWarnLabel)}
            </span>
            <Select
              value={mixed ? null : String(peerRounds.warn)}
              onValueChange={(value) => {
                const parsed = Number(value);
                if (Number.isFinite(parsed)) {
                  updateSettings({ peerRounds: updatePeerRoundsWarn(peerRounds, parsed) });
                }
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-20 min-w-20!"
                aria-label={gt`Peer warning round`}
              >
                <SelectValue>
                  {mixed
                    ? gt({ context: "values differ across targets" })`Mixed`
                    : String(peerRounds.warn)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {warnOptions.map((count) => (
                  <SelectItem key={count} value={String(count)}>
                    {String(count)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="text-xs text-muted-foreground">
              {m(coordinatorSettingsCopy.peerRoundsLimitLabel)}
            </span>
            <Select
              value={mixed ? null : String(peerRounds.limit)}
              onValueChange={(value) => {
                const parsed = Number(value);
                if (Number.isFinite(parsed)) {
                  updateSettings({ peerRounds: updatePeerRoundsLimit(peerRounds, parsed) });
                }
              }}
            >
              <SelectTrigger size="sm" className="w-20 min-w-20!" aria-label={gt`Peer hard limit`}>
                <SelectValue>
                  {mixed
                    ? gt({ context: "values differ across targets" })`Mixed`
                    : String(peerRounds.limit)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {limitOptions.map((count) => (
                  <SelectItem key={count} value={String(count)}>
                    {String(count)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        </div>
      }
    />
  );
}

export function CoordinatorAdvancedRulesSettings() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const settings = useScopedSettings();
  const mixedPeerRounds = useScopedSettingsMixed(["peerRounds"]);
  const { connectedEnvironments } = useSettingsScope();
  const { environments } = useEnvironments();

  const environmentLabels = new Map<string, string>(
    environments.map((environment) => [environment.environmentId, environment.label]),
  );
  const wakeCommands = connectedEnvironments.flatMap((environment) =>
    environment.serverConfig
      ? listConfiguredWakeCommands(
          environment.serverConfig.settings.peerLinkWakeCommands,
          environmentLabels,
        )
      : [],
  );
  const peerRounds = settings.peerRounds ?? DEFAULT_SERVER_SETTINGS.peerRounds;
  const rollover = settings.coordinatorRollover ?? DEFAULT_COORDINATOR_ROLLOVER_SETTINGS;
  const summary = formatAdvancedRulesSummary(
    {
      peerRounds,
      wakeCommandCount: wakeCommands.length,
      mixedPeerRounds,
    },
    m,
  );

  return (
    <FoldedSettingsSection
      id="coordinator-advanced-rules"
      title={m(coordinatorSettingsCopy.advancedSectionTitle)}
      summary={summary}
    >
      <PeerRoundsRow />

      <SettingsRow
        id="coordinator-wake-commands"
        title={m(coordinatorSettingsCopy.wakeCommandsTitle)}
        description={
          wakeCommands.length > 0 ? (
            <span className="block space-y-1">
              <span className="block">{m(coordinatorSettingsCopy.wakeCommandsDescription)}</span>
              <span className="block font-mono text-foreground/80">
                {wakeCommands.map((item) => `${item.label} (${item.timeoutSeconds}s)`).join(" · ")}
              </span>
            </span>
          ) : (
            `${m(coordinatorSettingsCopy.wakeCommandsNone)}. ${m(coordinatorSettingsCopy.wakeCommandsDescription)}`
          )
        }
        control={
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              void navigate({
                to: "/settings/connections",
                hash: "linked-environments",
                hashScrollIntoView: false,
                state: { settingsTargetHighlight: true },
              })
            }
          >
            {m(coordinatorSettingsCopy.wakeCommandsManageAction)}
            <ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
          </Button>
        }
      />

      <SettingsRow
        id="coordinator-context-guardrails"
        title={m(coordinatorSettingsCopy.contextGuardrailsTitle)}
        description={m(coordinatorSettingsCopy.contextGuardrailsDescription)}
        control={
          <span className="text-xs text-muted-foreground tabular-nums">
            {gt`${{ count: Math.round(rollover.softThresholdTokens / 1_000) }}k · ${{ runs: HOT_THREAD_RUN_COUNT_GUARDRAIL }} runs`}
          </span>
        }
      />

      <SettingsRow
        id="coordinator-question-triage"
        title={m(coordinatorSettingsCopy.questionTriageTitle)}
        description={m(coordinatorSettingsCopy.questionTriageDescription)}
        control={
          <span className="text-xs text-muted-foreground tabular-nums">
            {`${QUESTION_TRIAGE_TIMEOUT_SECONDS}s`}
          </span>
        }
      />
    </FoldedSettingsSection>
  );
}
