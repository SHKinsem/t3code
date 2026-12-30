import { IsoDateTime, NonNegativeInt, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  defaultInstanceIdForDriver,
} from "@t3tools/contracts/providerInstance";
import {
  AntigravitySettings,
  resolveProviderInstanceEnabled,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import {
  UsageReadError,
  type ThreadUsageProviderModelBreakdown,
  type ThreadUsageRole,
  type ThreadUsageRoleBreakdown,
  type ThreadUsageSessionRow,
  type ThreadUsageSummary,
  type ThreadUsageSummaryInput,
  type ThreadUsageTotals,
} from "@t3tools/contracts/usage";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type { ProviderUsageInstance, UsageRecord } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { isCoordinatorThread } from "../orchestration-v2/CoordinatorRollover.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import * as ServerSettings from "../serverSettings.ts";

const DEFAULT_SESSION_LIMIT = 50;
const MAX_SESSION_LIMIT = 200;
export const MAX_PROVIDER_MODEL_BREAKDOWN = 50;
const ANTIGRAVITY_ENRICH_MAX_STALE_MS = 30_000;
const ROLE_ORDER: ReadonlyArray<ThreadUsageRole> = ["coordinator", "worker", "standard"];
const SYNTHETIC_ORDINAL_NATIVE_TURN_ID_PATTERN = /:turn:\d+$/i;
const decodeAntigravitySettings = Schema.decodeUnknownOption(AntigravitySettings);
const encodeStringArrayJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

function normalizeTimestampKey(value: string | null): string {
  if (value === null) return "";
  const trimmed = value.trim();
  if (trimmed.length === 0) return "";
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? String(parsed) : trimmed;
}

function isStrongNativeTurnId(row: TurnUsageRow): boolean {
  if (row.nativeTurnId === null || row.nativeTurnId.length === 0) return false;
  if (row.nativeTurnStrength !== "strong") return false;
  // Defense-in-depth: never treat per-provider-thread ordinal synthetic IDs as globally unique.
  if (SYNTHETIC_ORDINAL_NATIVE_TURN_ID_PATTERN.test(row.nativeTurnId)) return false;
  return true;
}

export interface ThreadUsageReadOptions {
  /**
   * Server-resolved allow-list of project IDs visible to the caller.
   * When provided, both explicit `projectId` and omitted `projectId` are strictly restricted to this set.
   */
  readonly visibleProjectIds?: ReadonlyArray<ProjectId> | undefined;
}

interface MutableTotals {
  totalInputTokens: number;
  cachedInputTokens: number;
  uncachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  turns: number;
  zeroCacheTurns: number;
  compactions: number;
  compactionTokensSaved: number;
}

function emptyTotals(): MutableTotals {
  return {
    totalInputTokens: 0,
    cachedInputTokens: 0,
    uncachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    turns: 0,
    zeroCacheTurns: 0,
    compactions: 0,
    compactionTokensSaved: 0,
  };
}

function addTotals(target: MutableTotals, delta: MutableTotals): void {
  target.totalInputTokens += delta.totalInputTokens;
  target.cachedInputTokens += delta.cachedInputTokens;
  target.uncachedInputTokens += delta.uncachedInputTokens;
  target.cacheCreationTokens += delta.cacheCreationTokens;
  target.outputTokens += delta.outputTokens;
  target.reasoningTokens += delta.reasoningTokens;
  target.turns += delta.turns;
  target.zeroCacheTurns += delta.zeroCacheTurns;
  target.compactions += delta.compactions;
  target.compactionTokensSaved += delta.compactionTokensSaved;
}

function finalizeTotals(totals: MutableTotals): ThreadUsageTotals {
  const totalInputTokens = Math.max(0, Math.round(totals.totalInputTokens));
  const cachedInputTokens = Math.max(0, Math.round(totals.cachedInputTokens));
  const uncachedInputTokens = Math.max(0, Math.round(totals.uncachedInputTokens));
  const cacheCreationTokens = Math.max(0, Math.round(totals.cacheCreationTokens));
  const outputTokens = Math.max(0, Math.round(totals.outputTokens));
  const reasoningTokens = Math.max(0, Math.round(totals.reasoningTokens));
  return {
    totalInputTokens: NonNegativeInt.make(totalInputTokens),
    cachedInputTokens: NonNegativeInt.make(cachedInputTokens),
    uncachedInputTokens: NonNegativeInt.make(uncachedInputTokens),
    cacheCreationTokens: NonNegativeInt.make(cacheCreationTokens),
    outputTokens: NonNegativeInt.make(outputTokens),
    reasoningTokens: NonNegativeInt.make(reasoningTokens),
    cacheHitRatio:
      totalInputTokens > 0 ? Math.min(1, Math.max(0, cachedInputTokens / totalInputTokens)) : null,
    turns: NonNegativeInt.make(Math.max(0, Math.round(totals.turns))),
    zeroCacheTurns: NonNegativeInt.make(Math.max(0, Math.round(totals.zeroCacheTurns))),
    compactions: NonNegativeInt.make(Math.max(0, Math.round(totals.compactions))),
    compactionTokensSaved: NonNegativeInt.make(
      Math.max(0, Math.round(totals.compactionTokensSaved)),
    ),
  };
}

function toNonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

function toNullableNonNegInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null;
}

function resolveDriverForInstance(
  settings: ServerSettingsValue,
  instanceId: string | null | undefined,
  explicitDriver?: string | null,
): string {
  const trimmedDriver = explicitDriver?.trim();
  if (trimmedDriver) return trimmedDriver;
  const trimmedInstance = instanceId?.trim();
  if (trimmedInstance && Object.hasOwn(settings.providerInstances, trimmedInstance)) {
    const configured = settings.providerInstances[ProviderInstanceId.make(trimmedInstance)];
    if (configured?.driver) return configured.driver;
  }
  return trimmedInstance || "unknown";
}

function classifyThreadRole(input: {
  readonly title: string;
  readonly instanceId: string;
  readonly model: string;
  readonly parentThreadId: string | null;
  readonly relationshipToParent: string | null;
  readonly hasDelegatedFrom: boolean;
  readonly providerDisplayName: string | undefined;
}): ThreadUsageRole {
  if (input.relationshipToParent === "subagent" || input.hasDelegatedFrom) {
    return "worker";
  }
  const isCoordinator = isCoordinatorThread(
    {
      title: input.title,
      modelSelection: {
        instanceId: ProviderInstanceId.make(input.instanceId),
        model: input.model,
      },
      lineage: {
        rootThreadId: ThreadId.make("root"),
        parentThreadId: input.parentThreadId === null ? null : ThreadId.make(input.parentThreadId),
        relationshipToParent:
          input.relationshipToParent === "fork" || input.relationshipToParent === "subagent"
            ? input.relationshipToParent
            : null,
      },
    },
    input.providerDisplayName,
  );
  return isCoordinator ? "coordinator" : "standard";
}

interface ThreadRow {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string | null;
  readonly instanceId: string | null;
  readonly model: string | null;
  readonly parentThreadId: string | null;
  readonly relationshipToParent: string | null;
  readonly hasDelegatedFrom: number;
  readonly activeProviderThreadId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface ProviderThreadRow {
  readonly providerThreadId: string;
  readonly threadId: string;
  readonly providerInstanceId: string | null;
  readonly driver: string | null;
  readonly nativeId: string | null;
  readonly contextUsedTokens: number | null;
  readonly updatedAt: string;
}

interface RunStatsRow {
  readonly threadId: string;
  readonly provider: string | null;
  readonly ptDriver: string | null;
  readonly runCount: number;
  readonly lastActiveAt: string | null;
}

interface TurnUsageRow {
  readonly providerTurnId: string;
  readonly providerThreadId: string;
  readonly nodeId: string;
  readonly runAttemptId: string | null;
  readonly runId: string | null;
  readonly nativeTurnId: string | null;
  readonly nativeTurnStrength: string | null;
  readonly ordinal: number;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly model: string;
  readonly totalInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly uncachedInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly zeroCacheTurn: number;
}

interface LatestTurnContextRow {
  readonly providerThreadId: string;
  readonly usedTokens: number | null;
}

interface MessageStatsRow {
  readonly threadId: string;
  readonly runProvider: string | null;
  readonly ptDriver: string | null;
  readonly humanMessages: number;
  readonly callbackWakeMessages: number;
  readonly idleCompactionMessages: number;
}

interface CompactionStatsRow {
  readonly threadId: string;
  readonly providerThreadId: string | null;
  readonly ptDriver: string | null;
  readonly ptProvider: string | null;
  readonly compactions: number;
  readonly tokensSaved: number;
}

export class ThreadUsageService extends Context.Service<
  ThreadUsageService,
  {
    readonly readSummary: (
      input: ThreadUsageSummaryInput,
      options?: ThreadUsageReadOptions,
    ) => Effect.Effect<ThreadUsageSummary, UsageReadError>;
  }
>()("t3/usage/ThreadUsageService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const antigravityUsageOpt = yield* Effect.serviceOption(AntigravityUsage.AntigravityUsage);
  const hostEnvironmentOpt = yield* Effect.serviceOption(HostProcess.Environment);

  const loadAntigravityRecordsBySession = Effect.fn(
    "ThreadUsageService.loadAntigravityRecordsBySession",
  )(function* (
    settings: ServerSettingsValue,
    sinceMs: number | null,
    untilMs: number | null,
    retentionCutoffMs: number,
  ): Effect.fn.Return<ReadonlyMap<string, ReadonlyArray<UsageRecord>>> {
    if (Option.isNone(antigravityUsageOpt)) return new Map();
    const hostEnvironment = Option.getOrElse(hostEnvironmentOpt, (): NodeJS.ProcessEnv => ({}));
    const entries = Object.entries(settings.providerInstances).filter(
      ([, instance]) => instance.driver === "antigravity",
    );
    const antigravityDriver = ProviderDriverKind.make("antigravity");
    const defaultId = defaultInstanceIdForDriver(antigravityDriver);
    if (!Object.hasOwn(settings.providerInstances, defaultId)) {
      entries.push([defaultId, { driver: antigravityDriver }]);
    }
    const allowed: Array<ProviderUsageInstance<AntigravitySettings>> = [];
    const unreadInstanceIds: Array<ProviderInstanceId> = [];
    for (const [id, instance] of entries) {
      const instanceId = ProviderInstanceId.make(id);
      if (resolveProviderInstanceEnabled(instance) && instance.usageAccess === "allowed") {
        allowed.push({
          instanceId,
          config: Option.getOrUndefined(decodeAntigravitySettings(instance.config ?? {})),
          environment: yield* mergeProviderInstanceEnvironment(
            instance.environment,
            hostEnvironment,
          ),
          configured: Object.hasOwn(settings.providerInstances, id),
        });
      } else {
        unreadInstanceIds.push(instanceId);
      }
    }
    if (allowed.length === 0) return new Map();
    const scans = yield* antigravityUsageOpt.value
      .scan({
        instances: allowed,
        unreadInstanceIds,
        windowStartMs: sinceMs ?? retentionCutoffMs,
        retentionCutoffMs,
        maxStaleMs: ANTIGRAVITY_ENRICH_MAX_STALE_MS,
      })
      .pipe(Effect.orElseSucceed(() => []));
    const bySession = new Map<string, Array<UsageRecord>>();
    const seenDedupeKeys = new Set<string>();
    for (const scan of scans) {
      for (const file of scan.files ?? []) {
        for (const record of file.records) {
          if (record.sessionId.length > 0 && !bySession.has(record.sessionId)) {
            // Preserve presence of the session in AG DB even when 0 records fall inside [sinceMs, untilMs),
            // so duplicate/stale projection turns never act as a fallback for an AG-tracked session.
            bySession.set(record.sessionId, []);
          }
          if (sinceMs !== null && record.timestampMs < sinceMs) continue;
          if (untilMs !== null && record.timestampMs >= untilMs) continue;
          if (record.dedupeKey !== null) {
            if (seenDedupeKeys.has(record.dedupeKey)) continue;
            seenDedupeKeys.add(record.dedupeKey);
          }
          if (record.sessionId.length === 0) continue;
          bySession.get(record.sessionId)!.push(record);
        }
      }
    }
    return bySession;
  });

  const emptySummaryResponse = Effect.fnUntraced(function* (
    sinceIso: string | null,
    untilIso: string | null,
  ) {
    const readAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    return {
      readAt,
      sinceAt: sinceIso === null ? null : IsoDateTime.make(sinceIso),
      untilAt: untilIso === null ? null : IsoDateTime.make(untilIso),
      totals: finalizeTotals(emptyTotals()),
      byRole: [],
      byProviderModel: [],
      sessions: [],
      totalSessions: NonNegativeInt.make(0),
    } satisfies ThreadUsageSummary;
  });

  const readSummary: ThreadUsageService["Service"]["readSummary"] = Effect.fn(
    "ThreadUsageService.readSummary",
  )(function* (input, options) {
    const sinceMs = input.sinceAt === undefined ? null : Date.parse(input.sinceAt);
    const untilMs = input.untilAt === undefined ? null : Date.parse(input.untilAt);
    if (
      (sinceMs !== null && !Number.isFinite(sinceMs)) ||
      (untilMs !== null && !Number.isFinite(untilMs)) ||
      (sinceMs !== null && untilMs !== null && sinceMs >= untilMs)
    ) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: "sinceAt must precede untilAt and both must be valid ISO timestamps.",
      });
    }

    const sinceIso = sinceMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(sinceMs));
    const untilIso = untilMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(untilMs));

    // Enforce server-side caller project visibility before querying any table.
    let allowedProjectIds: ReadonlyArray<ProjectId> | null = null;
    if (options?.visibleProjectIds !== undefined) {
      const visibleSet = new Set(options.visibleProjectIds);
      if (input.projectId !== undefined) {
        if (!visibleSet.has(input.projectId)) {
          return yield* emptySummaryResponse(sinceIso, untilIso);
        }
        allowedProjectIds = [input.projectId];
      } else {
        if (visibleSet.size === 0) {
          return yield* emptySummaryResponse(sinceIso, untilIso);
        }
        allowedProjectIds = [...visibleSet];
      }
    } else if (input.projectId !== undefined) {
      allowedProjectIds = [input.projectId];
    }

    const settings = yield* settingsService.getSettings.pipe(
      Effect.catchCause(
        (cause) =>
          new UsageReadError({
            reason: "scanFailed",
            detail: "Server settings could not be read.",
            cause: Cause.squash(cause),
          }),
      ),
    );

    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const retentionCutoffMs =
      settings.usageHistoryRetentionDays === "unlimited"
        ? 0
        : Math.max(0, nowMs - settings.usageHistoryRetentionDays * 24 * 60 * 60 * 1000);
    const effectiveSinceMs =
      sinceMs === null
        ? retentionCutoffMs > 0
          ? retentionCutoffMs
          : null
        : retentionCutoffMs > 0
          ? Math.max(sinceMs, retentionCutoffMs)
          : sinceMs;
    if (effectiveSinceMs !== null && untilMs !== null && effectiveSinceMs >= untilMs) {
      return yield* emptySummaryResponse(sinceIso, untilIso);
    }

    const allowedProjectIdsJson =
      allowedProjectIds === null ? null : encodeStringArrayJson(allowedProjectIds);
    const limit = Math.min(MAX_SESSION_LIMIT, Math.max(1, input.limit ?? DEFAULT_SESSION_LIMIT));
    const driverFilter = input.driver?.trim() || undefined;

    const querySql = <A>(effect: Effect.Effect<A, SqlError.SqlError>, detail: string) =>
      effect.pipe(
        Effect.mapError((cause) => new UsageReadError({ reason: "scanFailed", detail, cause })),
      );

    // Execute all SQL filtering and aggregation inside one consistent read-only snapshot transaction
    // so concurrent writers on WAL connections are never blocked by BEGIN IMMEDIATE.
    const snapshot = yield* NodeSqliteClient.readOnly(
      sql.withTransaction(
        Effect.gen(function* () {
          const threadRows = yield* sql<ThreadRow>`
            SELECT
              t.thread_id AS "threadId",
              t.project_id AS "projectId",
              json_extract(t.payload_json, '$.title') AS "title",
              json_extract(t.payload_json, '$.modelSelection.instanceId') AS "instanceId",
              json_extract(t.payload_json, '$.modelSelection.model') AS "model",
              json_extract(t.payload_json, '$.lineage.parentThreadId') AS "parentThreadId",
              json_extract(t.payload_json, '$.lineage.relationshipToParent') AS "relationshipToParent",
              CASE WHEN json_extract(t.payload_json, '$.delegatedFrom') IS NOT NULL THEN 1 ELSE 0 END AS "hasDelegatedFrom",
              json_extract(t.payload_json, '$.activeProviderThreadId') AS "activeProviderThreadId",
              t.created_at AS "createdAt",
              t.updated_at AS "updatedAt"
            FROM orchestration_v2_projection_threads t
            INNER JOIN projection_projects p ON p.project_id = t.project_id
            WHERE p.deleted_at IS NULL
              AND t.deleted_at IS NULL
              AND (
                ${allowedProjectIdsJson} IS NULL
                OR t.project_id IN (SELECT value FROM json_each(${allowedProjectIdsJson}))
              )
          `;
          const providerThreadRows = yield* sql<ProviderThreadRow>`
            SELECT
              pt.provider_thread_id AS "providerThreadId",
              pt.thread_id AS "threadId",
              COALESCE(
                NULLIF(trim(json_extract(pt.payload_json, '$.providerInstanceId')), ''),
                pt.provider
              ) AS "providerInstanceId",
              json_extract(pt.payload_json, '$.driver') AS "driver",
              json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') AS "nativeId",
              json_extract(pt.payload_json, '$.contextUsage.usedTokens') AS "contextUsedTokens",
              pt.updated_at AS "updatedAt"
            FROM orchestration_v2_projection_provider_threads pt
            INNER JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
            INNER JOIN projection_projects p ON p.project_id = t.project_id
            WHERE p.deleted_at IS NULL
              AND t.deleted_at IS NULL
              AND (
                ${allowedProjectIdsJson} IS NULL
                OR t.project_id IN (SELECT value FROM json_each(${allowedProjectIdsJson}))
              )
          `;
          const runStatsRows = yield* sql<RunStatsRow>`
            SELECT
              r.thread_id AS "threadId",
              r.provider AS "provider",
              json_extract(pt.payload_json, '$.driver') AS "ptDriver",
              COUNT(*) AS "runCount",
              MAX(COALESCE(r.completed_at, r.requested_at)) AS "lastActiveAt"
            FROM orchestration_v2_projection_runs r
            INNER JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
            INNER JOIN projection_projects p ON p.project_id = t.project_id
            LEFT JOIN orchestration_v2_projection_provider_threads pt
              ON pt.provider_thread_id = r.provider_thread_id
            WHERE p.deleted_at IS NULL
              AND t.deleted_at IS NULL
              AND r.status != 'rolled_back'
              AND (
                ${allowedProjectIdsJson} IS NULL
                OR t.project_id IN (SELECT value FROM json_each(${allowedProjectIdsJson}))
              )
              AND (
                ${effectiveSinceMs} IS NULL
                OR CAST(round(unixepoch(COALESCE(r.completed_at, r.requested_at), 'subsec') * 1000) AS INTEGER) >= ${effectiveSinceMs}
              )
              AND (
                ${untilMs} IS NULL
                OR CAST(round(unixepoch(COALESCE(r.completed_at, r.requested_at), 'subsec') * 1000) AS INTEGER) < ${untilMs}
              )
            GROUP BY r.thread_id, r.provider, json_extract(pt.payload_json, '$.driver')
          `;
          // Read in-window non-zero provider turns with turn-level identity so multiple provider
          // threads sharing one native session merge distinct historical turns without double-counting.
          const turnUsageRows = yield* sql<TurnUsageRow>`
            WITH normalized_turns AS (
              SELECT
                turn.provider_turn_id AS providerTurnId,
                turn.provider_thread_id AS providerThreadId,
                turn.node_id AS nodeId,
                turn.run_attempt_id AS runAttemptId,
                COALESCE(ra.run_id, n.run_id) AS runId,
                NULLIF(trim(json_extract(turn.payload_json, '$.nativeTurnRef.nativeId')), '') AS nativeTurnId,
                NULLIF(trim(json_extract(turn.payload_json, '$.nativeTurnRef.strength')), '') AS nativeTurnStrength,
                turn.ordinal AS ordinal,
                COALESCE(json_extract(turn.payload_json, '$.startedAt'), turn.started_at) AS startedAt,
                COALESCE(
                  json_extract(turn.payload_json, '$.completedAt'),
                  turn.completed_at,
                  json_extract(turn.payload_json, '$.tokenUsage.updatedAt')
                ) AS completedAt,
                COALESCE(
                  NULLIF(trim(json_extract(turn.payload_json, '$.turnTokenUsage.models[0]')), ''),
                  NULLIF(trim(json_extract(turn.payload_json, '$.model')), ''),
                  ''
                ) AS model,
                MAX(0, CAST(COALESCE(json_extract(turn.payload_json, '$.turnTokenUsage.inputTokens'), 0) AS INTEGER)) AS totalInput,
                MAX(0, CAST(COALESCE(json_extract(turn.payload_json, '$.turnTokenUsage.cachedInputTokens'), 0) AS INTEGER)) AS rawCached,
                MAX(0, CAST(COALESCE(json_extract(turn.payload_json, '$.turnTokenUsage.cacheCreationTokens'), 0) AS INTEGER)) AS rawCacheCreation,
                MAX(0, CAST(COALESCE(json_extract(turn.payload_json, '$.turnTokenUsage.outputTokens'), 0) AS INTEGER)) AS outputTokens,
                MAX(0, CAST(COALESCE(json_extract(turn.payload_json, '$.turnTokenUsage.reasoningTokens'), 0) AS INTEGER)) AS rawReasoning
              FROM orchestration_v2_projection_provider_turns turn
              INNER JOIN orchestration_v2_projection_provider_threads pt
                ON pt.provider_thread_id = turn.provider_thread_id
              INNER JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
              INNER JOIN projection_projects p ON p.project_id = t.project_id
              LEFT JOIN orchestration_v2_projection_run_attempts ra
                ON ra.attempt_id = turn.run_attempt_id
              LEFT JOIN orchestration_v2_projection_nodes n
                ON n.node_id = turn.node_id
              WHERE p.deleted_at IS NULL
                AND t.deleted_at IS NULL
                AND (
                  ${allowedProjectIdsJson} IS NULL
                  OR t.project_id IN (SELECT value FROM json_each(${allowedProjectIdsJson}))
                )
                AND json_extract(turn.payload_json, '$.turnTokenUsage') IS NOT NULL
                AND COALESCE(json_extract(turn.payload_json, '$.turnTokenUsage.usageStatus'), '') != 'unavailable'
                AND (
                  ${effectiveSinceMs} IS NULL
                  OR CAST(round(unixepoch(COALESCE(
                    json_extract(turn.payload_json, '$.completedAt'),
                    json_extract(turn.payload_json, '$.startedAt'),
                    json_extract(turn.payload_json, '$.tokenUsage.updatedAt'),
                    turn.completed_at,
                    turn.started_at
                  ), 'subsec') * 1000) AS INTEGER) >= ${effectiveSinceMs}
                )
                AND (
                  ${untilMs} IS NULL
                  OR CAST(round(unixepoch(COALESCE(
                    json_extract(turn.payload_json, '$.completedAt'),
                    json_extract(turn.payload_json, '$.startedAt'),
                    json_extract(turn.payload_json, '$.tokenUsage.updatedAt'),
                    turn.completed_at,
                    turn.started_at
                  ), 'subsec') * 1000) AS INTEGER) < ${untilMs}
                )
            ),
            clamped AS (
              SELECT
                providerTurnId,
                providerThreadId,
                nodeId,
                runAttemptId,
                runId,
                nativeTurnId,
                nativeTurnStrength,
                ordinal,
                startedAt,
                completedAt,
                model,
                totalInput,
                MIN(totalInput, rawCached) AS cachedInput,
                MIN(MAX(0, totalInput - MIN(totalInput, rawCached)), rawCacheCreation) AS cacheCreation,
                outputTokens,
                MIN(outputTokens, rawReasoning) AS reasoningTokens
              FROM normalized_turns
              WHERE totalInput > 0 OR outputTokens > 0
            )
            SELECT
              providerTurnId AS "providerTurnId",
              providerThreadId AS "providerThreadId",
              nodeId AS "nodeId",
              runAttemptId AS "runAttemptId",
              runId AS "runId",
              nativeTurnId AS "nativeTurnId",
              nativeTurnStrength AS "nativeTurnStrength",
              ordinal AS "ordinal",
              startedAt AS "startedAt",
              completedAt AS "completedAt",
              model AS "model",
              totalInput AS "totalInputTokens",
              cachedInput AS "cachedInputTokens",
              cacheCreation AS "cacheCreationTokens",
              MAX(0, totalInput - cachedInput - cacheCreation) AS "uncachedInputTokens",
              outputTokens AS "outputTokens",
              reasoningTokens AS "reasoningTokens",
              CASE WHEN totalInput > 0 AND cachedInput = 0 THEN 1 ELSE 0 END AS "zeroCacheTurn"
            FROM clamped
            ORDER BY providerThreadId, ordinal ASC, providerTurnId ASC
          `;
          // Latest per-turn tokenUsage.usedTokens per provider_thread (Claude & Codex report context here).
          const latestTurnContextRows = yield* sql<LatestTurnContextRow>`
            WITH ranked AS (
              SELECT
                turn.provider_thread_id AS providerThreadId,
                json_extract(turn.payload_json, '$.tokenUsage.usedTokens') AS usedTokens,
                ROW_NUMBER() OVER (
                  PARTITION BY turn.provider_thread_id
                  ORDER BY
                    CAST(round(unixepoch(COALESCE(
                      json_extract(turn.payload_json, '$.tokenUsage.updatedAt'),
                      json_extract(turn.payload_json, '$.completedAt'),
                      json_extract(turn.payload_json, '$.startedAt'),
                      turn.completed_at,
                      turn.started_at
                    ), 'subsec') * 1000) AS INTEGER) DESC,
                    turn.ordinal DESC
                ) AS rn
              FROM orchestration_v2_projection_provider_turns turn
              INNER JOIN orchestration_v2_projection_provider_threads pt
                ON pt.provider_thread_id = turn.provider_thread_id
              INNER JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
              INNER JOIN projection_projects p ON p.project_id = t.project_id
              WHERE p.deleted_at IS NULL
                AND t.deleted_at IS NULL
                AND (
                  ${allowedProjectIdsJson} IS NULL
                  OR t.project_id IN (SELECT value FROM json_each(${allowedProjectIdsJson}))
                )
                AND json_extract(turn.payload_json, '$.tokenUsage.usedTokens') IS NOT NULL
            )
            SELECT
              providerThreadId AS "providerThreadId",
              usedTokens AS "usedTokens"
            FROM ranked
            WHERE rn = 1
          `;
          const messageStatsRows = yield* sql<MessageStatsRow>`
            SELECT
              m.thread_id AS "threadId",
              r.provider AS "runProvider",
              json_extract(pt.payload_json, '$.driver') AS "ptDriver",
              SUM(CASE WHEN json_extract(m.payload_json, '$.createdBy') = 'user' THEN 1 ELSE 0 END) AS "humanMessages",
              SUM(
                CASE
                  WHEN json_extract(m.payload_json, '$.idleCompaction') IS NULL
                    AND (
                      json_extract(m.payload_json, '$.delegatedCompletion') IS NOT NULL
                      OR json_extract(m.payload_json, '$.senderThreadId') IS NOT NULL
                      OR json_extract(m.payload_json, '$.createdBy') = 'system'
                    )
                  THEN 1
                  ELSE 0
                END
              ) AS "callbackWakeMessages",
              SUM(CASE WHEN json_extract(m.payload_json, '$.idleCompaction') IS NOT NULL THEN 1 ELSE 0 END) AS "idleCompactionMessages"
            FROM orchestration_v2_projection_messages m
            INNER JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
            INNER JOIN projection_projects p ON p.project_id = t.project_id
            LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = m.run_id
            LEFT JOIN orchestration_v2_projection_provider_threads pt
              ON pt.provider_thread_id = r.provider_thread_id
            WHERE p.deleted_at IS NULL
              AND t.deleted_at IS NULL
              AND m.role = 'user'
              AND (
                ${allowedProjectIdsJson} IS NULL
                OR t.project_id IN (SELECT value FROM json_each(${allowedProjectIdsJson}))
              )
              AND (
                ${effectiveSinceMs} IS NULL
                OR CAST(round(unixepoch(m.created_at, 'subsec') * 1000) AS INTEGER) >= ${effectiveSinceMs}
              )
              AND (
                ${untilMs} IS NULL
                OR CAST(round(unixepoch(m.created_at, 'subsec') * 1000) AS INTEGER) < ${untilMs}
              )
            GROUP BY m.thread_id, r.provider, json_extract(pt.payload_json, '$.driver')
          `;
          const compactionStatsRows = yield* sql<CompactionStatsRow>`
            SELECT
              i.thread_id AS "threadId",
              i.provider_thread_id AS "providerThreadId",
              json_extract(pt.payload_json, '$.driver') AS "ptDriver",
              pt.provider AS "ptProvider",
              COUNT(*) AS "compactions",
              SUM(
                CASE
                  WHEN json_extract(i.payload_json, '$.beforeTokenCount') IS NOT NULL
                    AND json_extract(i.payload_json, '$.afterTokenCount') IS NOT NULL
                    AND json_extract(i.payload_json, '$.beforeTokenCount') > json_extract(i.payload_json, '$.afterTokenCount')
                  THEN json_extract(i.payload_json, '$.beforeTokenCount') - json_extract(i.payload_json, '$.afterTokenCount')
                  ELSE 0
                END
              ) AS "tokensSaved"
            FROM orchestration_v2_projection_turn_items i
            INNER JOIN orchestration_v2_projection_threads t ON t.thread_id = i.thread_id
            INNER JOIN projection_projects p ON p.project_id = t.project_id
            LEFT JOIN orchestration_v2_projection_provider_threads pt
              ON pt.provider_thread_id = i.provider_thread_id
            WHERE p.deleted_at IS NULL
              AND t.deleted_at IS NULL
              AND i.type = 'compaction'
              AND i.status = 'completed'
              AND (
                ${allowedProjectIdsJson} IS NULL
                OR t.project_id IN (SELECT value FROM json_each(${allowedProjectIdsJson}))
              )
              AND (
                ${effectiveSinceMs} IS NULL
                OR CAST(round(unixepoch(i.updated_at, 'subsec') * 1000) AS INTEGER) >= ${effectiveSinceMs}
              )
              AND (
                ${untilMs} IS NULL
                OR CAST(round(unixepoch(i.updated_at, 'subsec') * 1000) AS INTEGER) < ${untilMs}
              )
            GROUP BY i.thread_id, i.provider_thread_id, json_extract(pt.payload_json, '$.driver'), pt.provider
          `;
          return {
            threadRows,
            providerThreadRows,
            runStatsRows,
            turnUsageRows,
            latestTurnContextRows,
            messageStatsRows,
            compactionStatsRows,
          };
        }),
      ),
    ).pipe((effect) => querySql(effect, "Failed to read thread usage snapshot."));

    const {
      threadRows,
      providerThreadRows,
      runStatsRows,
      turnUsageRows,
      latestTurnContextRows,
      messageStatsRows,
      compactionStatsRows,
    } = snapshot;

    const providerThreadsByThread = new Map<string, Array<ProviderThreadRow>>();
    for (const row of providerThreadRows) {
      const list = providerThreadsByThread.get(row.threadId);
      if (list === undefined) providerThreadsByThread.set(row.threadId, [row]);
      else list.push(row);
    }

    const turnsByProviderThread = new Map<string, Array<TurnUsageRow>>();
    for (const row of turnUsageRows) {
      const list = turnsByProviderThread.get(row.providerThreadId);
      if (list === undefined) turnsByProviderThread.set(row.providerThreadId, [row]);
      else list.push(row);
    }

    const latestTurnContextByPt = new Map<string, number>();
    for (const row of latestTurnContextRows) {
      const tokens = toNullableNonNegInt(row.usedTokens);
      if (tokens !== null) latestTurnContextByPt.set(row.providerThreadId, tokens);
    }

    const runsByThread = new Map<string, Array<RunStatsRow>>();
    for (const row of runStatsRows) {
      const list = runsByThread.get(row.threadId);
      if (list === undefined) runsByThread.set(row.threadId, [row]);
      else list.push(row);
    }

    const messagesByThread = new Map<string, Array<MessageStatsRow>>();
    for (const row of messageStatsRows) {
      const list = messagesByThread.get(row.threadId);
      if (list === undefined) messagesByThread.set(row.threadId, [row]);
      else list.push(row);
    }

    const compactionsByThread = new Map<string, Array<CompactionStatsRow>>();
    for (const row of compactionStatsRows) {
      const list = compactionsByThread.get(row.threadId);
      if (list === undefined) compactionsByThread.set(row.threadId, [row]);
      else list.push(row);
    }

    // Pre-classify candidate threads by role to avoid scanning Antigravity unless needed.
    const candidateThreads: Array<{
      readonly thread: ThreadRow;
      readonly role: ThreadUsageRole;
      readonly instanceId: string;
      readonly defaultModel: string;
      readonly defaultDriver: string;
      readonly pts: ReadonlyArray<ProviderThreadRow>;
    }> = [];
    let needsAntigravityScan = false;

    for (const thread of threadRows) {
      const instanceId = thread.instanceId?.trim() || "unknown";
      const defaultModel = thread.model?.trim() || "unknown";
      const providerConfig = Object.hasOwn(settings.providerInstances, instanceId)
        ? settings.providerInstances[ProviderInstanceId.make(instanceId)]
        : undefined;
      const role = classifyThreadRole({
        title: thread.title ?? "",
        instanceId,
        model: defaultModel,
        parentThreadId: thread.parentThreadId,
        relationshipToParent: thread.relationshipToParent,
        hasDelegatedFrom: thread.hasDelegatedFrom !== 0,
        providerDisplayName: providerConfig?.displayName,
      });
      if (input.role !== undefined && role !== input.role) continue;

      const pts = providerThreadsByThread.get(thread.threadId) ?? [];
      const activePt =
        thread.activeProviderThreadId === null
          ? pts.at(-1)
          : (pts.find((pt) => pt.providerThreadId === thread.activeProviderThreadId) ?? pts.at(-1));
      const defaultDriver = resolveDriverForInstance(settings, instanceId, activePt?.driver);

      if (driverFilter === undefined || driverFilter === "antigravity") {
        for (const pt of pts) {
          const ptDriver = resolveDriverForInstance(settings, pt.providerInstanceId, pt.driver);
          if (ptDriver === "antigravity" && (pt.nativeId?.trim().length ?? 0) > 0) {
            needsAntigravityScan = true;
            break;
          }
        }
      }

      candidateThreads.push({
        thread,
        role,
        instanceId,
        defaultModel,
        defaultDriver,
        pts,
      });
    }

    // Trigger Antigravity DB scanning ONLY when the query scope actually includes Antigravity sessions.
    const antigravityBySession = needsAntigravityScan
      ? yield* loadAntigravityRecordsBySession(
          settings,
          effectiveSinceMs,
          untilMs,
          retentionCutoffMs,
        )
      : new Map<string, ReadonlyArray<UsageRecord>>();

    // Deduplicate projection turns per `(instanceId, nativeSessionId)` at turn granularity so
    // multiple provider_thread rows sharing a resumed native session merge distinct historical
    // turns without dropping earlier turns or double-counting replayed/duplicated turns.
    const seenTurnsByNativeSession = new Map<string, Set<string>>();
    const claimedAgNativeIds = new Set<string>();
    const overallTotals = emptyTotals();
    const roleAccumulators = new Map<
      ThreadUsageRole,
      {
        threads: number;
        totals: MutableTotals;
        humanMessages: number;
        callbackWakeMessages: number;
        idleCompactionMessages: number;
      }
    >();
    const providerModelAccumulators = new Map<
      string,
      {
        readonly driver: string;
        readonly model: string;
        readonly threadIds: Set<string>;
        readonly totals: MutableTotals;
      }
    >();

    const addProviderModelDelta = (
      driver: string,
      model: string,
      threadId: string,
      delta: MutableTotals,
    ) => {
      const normalizedDriver = driver.trim() || "unknown";
      const normalizedModel = model.trim() || "unknown";
      const key = `${normalizedDriver}\0${normalizedModel}`;
      let entry = providerModelAccumulators.get(key);
      if (entry === undefined) {
        entry = {
          driver: normalizedDriver,
          model: normalizedModel,
          threadIds: new Set(),
          totals: emptyTotals(),
        };
        providerModelAccumulators.set(key, entry);
      }
      entry.threadIds.add(threadId);
      addTotals(entry.totals, delta);
    };

    const sessions: Array<ThreadUsageSessionRow> = [];

    for (const candidate of candidateThreads) {
      const { thread, role, defaultModel, defaultDriver, pts } = candidate;

      // Filter provider threads strictly by record-attributed driver (not thread's current active driver).
      const attributedPts = pts
        .map((pt) => ({
          pt,
          driver: resolveDriverForInstance(settings, pt.providerInstanceId, pt.driver),
          instanceId: pt.providerInstanceId?.trim() || candidate.instanceId,
          nativeId: pt.nativeId?.trim() || null,
        }))
        .filter((entry) => driverFilter === undefined || entry.driver === driverFilter);

      // Prefer the active provider thread, then ones with projection turns, then most recently updated,
      // so canonical `(instanceId, nativeSessionId)` ownership is deterministic and never drops real turns.
      attributedPts.sort((left, right) => {
        const leftActive = left.pt.providerThreadId === thread.activeProviderThreadId ? 1 : 0;
        const rightActive = right.pt.providerThreadId === thread.activeProviderThreadId ? 1 : 0;
        if (leftActive !== rightActive) return rightActive - leftActive;
        const leftHasTurns =
          (turnsByProviderThread.get(left.pt.providerThreadId)?.length ?? 0) > 0 ? 1 : 0;
        const rightHasTurns =
          (turnsByProviderThread.get(right.pt.providerThreadId)?.length ?? 0) > 0 ? 1 : 0;
        if (leftHasTurns !== rightHasTurns) return rightHasTurns - leftHasTurns;
        return (
          right.pt.updatedAt.localeCompare(left.pt.updatedAt) ||
          left.pt.providerThreadId.localeCompare(right.pt.providerThreadId)
        );
      });

      // Filter runs by actual run/provider_thread driver attribution.
      const matchingRunRows = (runsByThread.get(thread.threadId) ?? []).filter((row) => {
        if (driverFilter === undefined) return true;
        const runDriver = resolveDriverForInstance(settings, row.provider, row.ptDriver);
        return runDriver === driverFilter;
      });
      let runCount = 0;
      let latestRunActiveMs: number | null = null;
      let latestRunActiveIso: string | null = null;
      for (const row of matchingRunRows) {
        runCount += toNonNegInt(row.runCount);
        if (row.lastActiveAt !== null) {
          const ms = Date.parse(row.lastActiveAt);
          if (Number.isFinite(ms) && (latestRunActiveMs === null || ms > latestRunActiveMs)) {
            latestRunActiveMs = ms;
            latestRunActiveIso = row.lastActiveAt;
          }
        }
      }

      // Filter compactions by actual provider_thread driver attribution.
      const matchingCompactionRows = (compactionsByThread.get(thread.threadId) ?? []).filter(
        (row) => {
          if (driverFilter === undefined) return true;
          const compDriver = resolveDriverForInstance(
            settings,
            row.ptProvider ?? candidate.instanceId,
            row.ptDriver,
          );
          return compDriver === driverFilter;
        },
      );

      // Filter messages by their run's driver attribution when driverFilter is set.
      const matchingMessageRows = (messagesByThread.get(thread.threadId) ?? []).filter((row) => {
        if (driverFilter === undefined) return true;
        const msgDriver =
          row.ptDriver !== null || row.runProvider !== null
            ? resolveDriverForInstance(settings, row.runProvider, row.ptDriver)
            : defaultDriver;
        return msgDriver === driverFilter;
      });
      let humanMessages = 0;
      let callbackWakeMessages = 0;
      let idleCompactionMessages = 0;
      for (const row of matchingMessageRows) {
        humanMessages += toNonNegInt(row.humanMessages);
        callbackWakeMessages += toNonNegInt(row.callbackWakeMessages);
        idleCompactionMessages += toNonNegInt(row.idleCompactionMessages);
      }

      if (
        driverFilter !== undefined &&
        attributedPts.length === 0 &&
        runCount === 0 &&
        matchingCompactionRows.length === 0
      ) {
        continue;
      }

      const sessionTotals = emptyTotals();
      const modelByProviderThread = new Map<string, string>();

      // Resolve latest context tokens across both per-turn tokenUsage (Claude/Codex) and
      // providerThread.contextUsage (Antigravity/ACP), preferring the active provider thread and
      // falling back to other matching provider threads when a freshly resumed copy has no turns yet.
      const preferredContextPt =
        attributedPts.find(
          (entry) => entry.pt.providerThreadId === thread.activeProviderThreadId,
        ) ?? attributedPts[0];
      let latestContextTokens: number | null = null;
      for (const entry of attributedPts) {
        const candidateContext =
          latestTurnContextByPt.get(entry.pt.providerThreadId) ??
          toNullableNonNegInt(entry.pt.contextUsedTokens);
        if (candidateContext !== null) {
          latestContextTokens = candidateContext;
          break;
        }
      }

      for (const entry of attributedPts) {
        const { pt, driver: ptDriver, instanceId: ptInstanceId, nativeId } = entry;
        if (nativeId !== null && ptDriver === "antigravity" && antigravityBySession.has(nativeId)) {
          // When Antigravity DB has this session, it is the sole authoritative data source
          // across all provider_thread rows referencing that native session (no projection fallback).
          if (claimedAgNativeIds.has(nativeId)) {
            continue;
          }
          claimedAgNativeIds.add(nativeId);
          const agRecords = antigravityBySession.get(nativeId) ?? [];
          for (const record of agRecords) {
            const uncached = toNonNegInt(record.totals.uncachedInputTokens);
            const cached = toNonNegInt(record.totals.cachedInputTokens);
            const cacheCreation = toNonNegInt(record.totals.cacheCreationTokens);
            const totalInput = uncached + cached + cacheCreation;
            const output = toNonNegInt(record.totals.outputTokens);
            const reasoning = toNonNegInt(record.totals.reasoningTokens);
            const delta: MutableTotals = {
              totalInputTokens: totalInput,
              cachedInputTokens: cached,
              uncachedInputTokens: uncached,
              cacheCreationTokens: cacheCreation,
              outputTokens: output,
              reasoningTokens: reasoning,
              turns: 1,
              zeroCacheTurns: totalInput > 0 && cached === 0 ? 1 : 0,
              compactions: 0,
              compactionTokensSaved: 0,
            };
            const modelName = record.model.trim() || defaultModel;
            modelByProviderThread.set(pt.providerThreadId, modelName);
            addTotals(sessionTotals, delta);
            addProviderModelDelta(ptDriver, modelName, thread.threadId, delta);
          }
          continue;
        }

        let seenTurnsForScope: Set<string>;
        if (nativeId !== null) {
          const nativeSessionKey = `${ptInstanceId}\0${nativeId}`;
          let existing = seenTurnsByNativeSession.get(nativeSessionKey);
          if (existing === undefined) {
            existing = new Set();
            seenTurnsByNativeSession.set(nativeSessionKey, existing);
          }
          seenTurnsForScope = existing;
        } else {
          seenTurnsForScope = new Set();
        }

        // Per-provider-thread occurrence counter keeps repeated identical turns within one
        // provider_thread distinct when no native turn ID is present, while deduplicating
        // replayed copies across sibling provider_threads.
        const occurrenceByFingerprint = new Map<string, number>();
        const turnRows = turnsByProviderThread.get(pt.providerThreadId) ?? [];
        for (const row of turnRows) {
          const totalInput = toNonNegInt(row.totalInputTokens);
          const cached = toNonNegInt(row.cachedInputTokens);
          const cacheCreation = toNonNegInt(row.cacheCreationTokens);
          const uncached = toNonNegInt(row.uncachedInputTokens);
          const output = toNonNegInt(row.outputTokens);
          const reasoning = toNonNegInt(row.reasoningTokens);
          const zeroCacheTurns = toNonNegInt(row.zeroCacheTurn);
          if (totalInput === 0 && output === 0) continue;

          const startedKey = normalizeTimestampKey(row.startedAt);
          const completedKey = normalizeTimestampKey(row.completedAt);
          let turnDedupeKey: string;
          if (isStrongNativeTurnId(row)) {
            // Only reliable strong native turn IDs deduplicate directly across provider_threads.
            turnDedupeKey = `native-strong:${row.nativeTurnId}`;
          } else if (row.nativeTurnId !== null && row.nativeTurnId.length > 0) {
            // Weak/synthetic native turn IDs (e.g. ACP `<sessionId>:turn:<ordinal>`) can collide
            // across independent attempts or resumed provider_threads on the same native session.
            // Scope deduplication by execution ownership and time boundary so distinct attempts
            // are never merged while duplicate records of the same turn still deduplicate.
            if (row.runAttemptId !== null && row.runAttemptId.length > 0) {
              const timeBoundary = startedKey || completedKey;
              turnDedupeKey = `native-weak:${row.nativeTurnId}\0run:${row.runId ?? ""}\0attempt:${row.runAttemptId}\0${timeBoundary}`;
            } else if (row.runId !== null && row.runId.length > 0) {
              turnDedupeKey = `native-weak:${row.nativeTurnId}\0run:${row.runId}\0node:${row.nodeId}\0${startedKey}\0${completedKey}`;
            } else {
              turnDedupeKey = `native-weak:${row.nativeTurnId}\0node:${row.nodeId}\0${startedKey}\0${completedKey}\0${row.model}\0${totalInput}\0${cached}\0${cacheCreation}\0${output}\0${reasoning}`;
            }
          } else {
            const baseFingerprint =
              row.runAttemptId !== null && row.runAttemptId.length > 0
                ? `attempt:${row.runAttemptId}\0${startedKey}\0${completedKey}\0${row.model}\0${totalInput}\0${cached}\0${cacheCreation}\0${output}\0${reasoning}`
                : `turn:${row.nodeId}\0${startedKey}\0${completedKey}\0${row.model}\0${totalInput}\0${cached}\0${cacheCreation}\0${output}\0${reasoning}`;
            const occurrence = (occurrenceByFingerprint.get(baseFingerprint) ?? 0) + 1;
            occurrenceByFingerprint.set(baseFingerprint, occurrence);
            turnDedupeKey = `${baseFingerprint}#${occurrence}`;
          }

          if (seenTurnsForScope.has(turnDedupeKey)) {
            continue;
          }
          seenTurnsForScope.add(turnDedupeKey);

          const delta: MutableTotals = {
            totalInputTokens: totalInput,
            cachedInputTokens: cached,
            uncachedInputTokens: uncached,
            cacheCreationTokens: cacheCreation,
            outputTokens: output,
            reasoningTokens: reasoning,
            turns: 1,
            zeroCacheTurns,
            compactions: 0,
            compactionTokensSaved: 0,
          };
          const modelName = row.model.trim() || defaultModel;
          modelByProviderThread.set(pt.providerThreadId, modelName);
          addTotals(sessionTotals, delta);
          addProviderModelDelta(ptDriver, modelName, thread.threadId, delta);
        }
      }

      // Provider threads are visited active-first. Updating an existing map key keeps that order.
      const observedModel = modelByProviderThread.values().next().value ?? defaultModel;
      for (const comp of matchingCompactionRows) {
        const compactionCount = toNonNegInt(comp.compactions);
        const tokensSaved = toNonNegInt(comp.tokensSaved);
        if (compactionCount === 0 && tokensSaved === 0) continue;
        sessionTotals.compactions += compactionCount;
        sessionTotals.compactionTokensSaved += tokensSaved;
        const compDriver = resolveDriverForInstance(
          settings,
          comp.ptProvider ?? candidate.instanceId,
          comp.ptDriver,
        );
        const compModel =
          (comp.providerThreadId === null
            ? undefined
            : modelByProviderThread.get(comp.providerThreadId)) ?? observedModel;
        addProviderModelDelta(compDriver, compModel, thread.threadId, {
          ...emptyTotals(),
          compactions: compactionCount,
          compactionTokensSaved: tokensSaved,
        });
      }

      // Omit threads with zero in-window activity when a time/retention filter is active,
      // or with zero attributed activity under a driver filter.
      if (
        (effectiveSinceMs !== null || untilMs !== null || driverFilter !== undefined) &&
        sessionTotals.turns === 0 &&
        runCount === 0 &&
        sessionTotals.compactions === 0 &&
        humanMessages === 0 &&
        callbackWakeMessages === 0 &&
        idleCompactionMessages === 0
      ) {
        continue;
      }

      addTotals(overallTotals, sessionTotals);

      let roleBucket = roleAccumulators.get(role);
      if (roleBucket === undefined) {
        roleBucket = {
          threads: 0,
          totals: emptyTotals(),
          humanMessages: 0,
          callbackWakeMessages: 0,
          idleCompactionMessages: 0,
        };
        roleAccumulators.set(role, roleBucket);
      }
      roleBucket.threads += 1;
      addTotals(roleBucket.totals, sessionTotals);
      roleBucket.humanMessages += humanMessages;
      roleBucket.callbackWakeMessages += callbackWakeMessages;
      roleBucket.idleCompactionMessages += idleCompactionMessages;

      const sessionDriver =
        driverFilter ??
        preferredContextPt?.driver ??
        (defaultDriver === "unknown" ? null : defaultDriver);
      const lastActiveIso = latestRunActiveIso ?? thread.updatedAt ?? thread.createdAt;
      sessions.push({
        threadId: ThreadId.make(thread.threadId),
        projectId: ProjectId.make(thread.projectId),
        title: thread.title ?? "",
        role,
        driver: sessionDriver,
        model:
          sessionDriver === defaultDriver ? thread.model?.trim() || observedModel : observedModel,
        runs: NonNegativeInt.make(runCount),
        latestContextTokens:
          latestContextTokens === null ? null : NonNegativeInt.make(latestContextTokens),
        totals: finalizeTotals(sessionTotals),
        humanMessages: NonNegativeInt.make(humanMessages),
        callbackWakeMessages: NonNegativeInt.make(callbackWakeMessages),
        idleCompactionMessages: NonNegativeInt.make(idleCompactionMessages),
        lastActiveAt: IsoDateTime.make(lastActiveIso),
      });
    }

    sessions.sort(
      (left, right) =>
        right.totals.totalInputTokens - left.totals.totalInputTokens ||
        right.totals.uncachedInputTokens - left.totals.uncachedInputTokens ||
        Date.parse(right.lastActiveAt) - Date.parse(left.lastActiveAt),
    );

    const byRole: Array<ThreadUsageRoleBreakdown> = ROLE_ORDER.flatMap((role) => {
      const entry = roleAccumulators.get(role);
      return entry === undefined
        ? []
        : [
            {
              role,
              threads: NonNegativeInt.make(entry.threads),
              totals: finalizeTotals(entry.totals),
              humanMessages: NonNegativeInt.make(entry.humanMessages),
              callbackWakeMessages: NonNegativeInt.make(entry.callbackWakeMessages),
              idleCompactionMessages: NonNegativeInt.make(entry.idleCompactionMessages),
            },
          ];
    });

    // Cap `byProviderModel` response payload size by folding tail models into a single summary bucket.
    const sortedProviderModels = [...providerModelAccumulators.values()].toSorted(
      (left, right) =>
        right.totals.totalInputTokens - left.totals.totalInputTokens ||
        right.totals.uncachedInputTokens - left.totals.uncachedInputTokens ||
        left.driver.localeCompare(right.driver) ||
        left.model.localeCompare(right.model),
    );
    let byProviderModel: Array<ThreadUsageProviderModelBreakdown>;
    if (sortedProviderModels.length <= MAX_PROVIDER_MODEL_BREAKDOWN) {
      byProviderModel = sortedProviderModels.map((entry) => ({
        driver: entry.driver,
        model: entry.model,
        threads: NonNegativeInt.make(entry.threadIds.size),
        totals: finalizeTotals(entry.totals),
      }));
    } else {
      const kept = sortedProviderModels.slice(0, MAX_PROVIDER_MODEL_BREAKDOWN - 1);
      const overflow = sortedProviderModels.slice(MAX_PROVIDER_MODEL_BREAKDOWN - 1);
      const overflowTotals = emptyTotals();
      const overflowThreads = new Set<string>();
      const overflowDrivers = new Set<string>();
      for (const entry of overflow) {
        addTotals(overflowTotals, entry.totals);
        for (const threadId of entry.threadIds) overflowThreads.add(threadId);
        overflowDrivers.add(entry.driver);
      }
      const overflowDriver = overflowDrivers.size === 1 ? [...overflowDrivers][0]! : "other";
      byProviderModel = [
        ...kept.map((entry) => ({
          driver: entry.driver,
          model: entry.model,
          threads: NonNegativeInt.make(entry.threadIds.size),
          totals: finalizeTotals(entry.totals),
        })),
        {
          driver: overflowDriver,
          model: `other (${overflow.length} models)`,
          threads: NonNegativeInt.make(overflowThreads.size),
          totals: finalizeTotals(overflowTotals),
        },
      ];
    }

    const readAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));

    return {
      readAt,
      sinceAt: sinceIso === null ? null : IsoDateTime.make(sinceIso),
      untilAt: untilIso === null ? null : IsoDateTime.make(untilIso),
      totals: finalizeTotals(overallTotals),
      byRole,
      byProviderModel,
      sessions: sessions.slice(0, limit),
      totalSessions: NonNegativeInt.make(sessions.length),
    } satisfies ThreadUsageSummary;
  });

  return ThreadUsageService.of({ readSummary });
});

export const layer = Layer.effect(ThreadUsageService, make);
