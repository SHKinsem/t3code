import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PEER_LINK_WAKE_TIMEOUT_SECONDS,
  type PeerLinkWakeConfig,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { mSource, msg, part, plural, type M } from "gt-i18n";

export const COORDINATOR_ROLLOVER_SOFT_THRESHOLD_OPTIONS = [
  30_000, 60_000, 100_000, 150_000, 200_000,
] as const;
export const COORDINATOR_ROLLOVER_HARD_RATIO_OPTIONS = [0.6, 0.75, 0.85, 0.9] as const;
export const COORDINATOR_ROLLOVER_RECENT_TURNS_OPTIONS = [2, 4, 6, 8] as const;
export const COORDINATOR_ROLLOVER_TTL_MINUTE_OPTIONS = [3, 5, 10, 15, 30, 60] as const;
export const PEER_ROUNDS_OPTIONS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20] as const;
export const QUESTION_TRIAGE_TIMEOUT_SECONDS = 30;
export const HOT_THREAD_RUN_COUNT_GUARDRAIL = 5;

export type PeerRoundsValue = ServerSettings["peerRounds"];

export const coordinatorSettingsCopy = {
  pageTitle: msg("Coordinator"),
  defaultsSectionTitle: msg("Default models and environment"),
  defaultCoordinatorModelTitle: msg("Default Coordinator model"),
  defaultCoordinatorModelDescription: msg(
    "Model and reasoning effort used when starting a new Coordinator session. Independent of regular threads.",
  ),
  defaultCoordinatorModelProjectDescription: msg(
    "Model and reasoning effort used when starting a new Coordinator session in this project.",
  ),
  defaultThreadModelTitle: msg("Default thread model"),
  defaultThreadModelDescription: msg(
    "Default model and reasoning effort for Coordinator-dispatched threads and board quick launches. Unset inherits the Coordinator model.",
  ),
  defaultThreadModelProjectDescription: msg(
    "Default model and reasoning effort for dispatched threads and quick launches in this project. Unset inherits the Coordinator model.",
  ),
  defaultExecutionEnvironmentTitle: msg("Default execution environment"),
  defaultExecutionEnvironmentDescription: msg(
    "Machine and remote project mapping where dispatched threads run by default. Unset runs on this environment.",
  ),
  defaultExecutionEnvironmentProjectDescription: msg(
    "Machine and remote project mapping where dispatched threads run in this project. Unset runs on this environment.",
  ),
  rolloverSectionTitle: msg("Rollover & context"),
  advancedSectionTitle: msg("Advanced rules"),
  peerRoundsTitle: msg("Peer message rounds"),
  peerRoundsDescription: msg(
    "Warn and hard-stop back-and-forth exchanges between linked environments before runaway loops burn quota.",
  ),
  peerRoundsWarnLabel: msg("Warn"),
  peerRoundsLimitLabel: msg("Limit"),
  wakeCommandsTitle: msg("Cross-environment wake commands"),
  wakeCommandsDescription: msg(
    "Managed in Environments so each linked machine keeps a single source of truth.",
  ),
  wakeCommandsManageAction: msg("Manage in Environments"),
  wakeCommandsNone: msg("No wake commands configured"),
  contextGuardrailsTitle: msg("Follow-up cache & context guardrails"),
  contextGuardrailsDescription: msg(
    "Worker follow-ups reuse the prompt cache TTLs and token limits above, and suggest a fresh handoff once a session reaches 5 runs.",
  ),
  questionTriageTitle: msg("Worker question quiet triage"),
  questionTriageDescription: msg(
    "Delegated worker questions wait quietly for the Coordinator to triage before surfacing directly to you.",
  ),
  projectOverridesSectionTitle: msg("Coordinator (project overrides)"),
  openCoordinatorSettings: msg("Open Coordinator settings"),
  modelTiersOverrideTitle: msg("Model capability tiers"),
  modelTiersDisabledSummary: msg("Off globally"),
  modelTiersInheritedSummary: msg("Inherits environment lineup"),
  modelTiersManageAction: msg("Configure tiers"),
} as const;

export function clampPeerRound(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.min(100, Math.round(value)));
}

export function updatePeerRoundsWarn(current: PeerRoundsValue, warn: number): PeerRoundsValue {
  const nextWarn = clampPeerRound(warn);
  return {
    warn: nextWarn,
    limit: Math.max(nextWarn, clampPeerRound(current.limit)),
  };
}

export function updatePeerRoundsLimit(current: PeerRoundsValue, limit: number): PeerRoundsValue {
  const nextLimit = clampPeerRound(limit);
  return {
    warn: Math.min(clampPeerRound(current.warn), nextLimit),
    limit: nextLimit,
  };
}

export interface WakeCommandSummaryItem {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly command: string;
  readonly timeoutSeconds: number;
}

export function listConfiguredWakeCommands(
  wakeCommands: Readonly<Record<string, PeerLinkWakeConfig>>,
  environmentLabels: ReadonlyMap<string, string>,
): ReadonlyArray<WakeCommandSummaryItem> {
  return Object.entries(wakeCommands)
    .map(([envId, config]) => ({
      environmentId: envId as EnvironmentId,
      label: environmentLabels.get(envId) ?? envId,
      command: config.command,
      timeoutSeconds: config.timeoutSeconds ?? DEFAULT_PEER_LINK_WAKE_TIMEOUT_SECONDS,
    }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

export function formatAdvancedRulesSummary(
  input: {
    readonly peerRounds: PeerRoundsValue;
    readonly wakeCommandCount: number;
    readonly mixedPeerRounds?: boolean;
  },
  resolve: M = mSource,
): string {
  const roundsPart = input.mixedPeerRounds
    ? resolve(msg("Peer rounds: Mixed"))
    : resolve(
        msg`Peer rounds ${{ warn: input.peerRounds.warn }}/${{ limit: input.peerRounds.limit }}`,
      );
  const wakePart =
    input.wakeCommandCount === 0
      ? resolve(msg("No wake commands"))
      : resolve(
          msg`${plural(
            { count: input.wakeCommandCount },
            {
              one: part`${{ count: input.wakeCommandCount }} wake command`,
              other: part`${{ count: input.wakeCommandCount }} wake commands`,
            },
          )}`,
        );
  const triagePart = resolve(msg`Triage ${{ seconds: QUESTION_TRIAGE_TIMEOUT_SECONDS }}s`);
  return `${roundsPart} · ${wakePart} · ${triagePart}`;
}

export function formatModelTiersOverrideCount(count: number, resolve: M = mSource): string {
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} tier overridden`,
        other: part`${{ count }} tiers overridden`,
      },
    )}`,
  );
}

/**
 * Selects a default execution environment while preserving an existing remote `projectId`
 * whenever the same remote environment is re-selected (and clearing it only on environment change).
 */
export function selectDelegateEnvironment(
  current: ServerSettings["defaultDelegateEnvironment"],
  nextEnvironmentId: EnvironmentId | null,
  options?: { readonly mixed?: boolean },
): ServerSettings["defaultDelegateEnvironment"] {
  if (nextEnvironmentId === null) return null;
  if (!options?.mixed && current !== null && current.environmentId === nextEnvironmentId) {
    return current;
  }
  return { environmentId: nextEnvironmentId };
}
