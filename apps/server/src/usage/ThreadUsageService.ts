import {
  AntigravitySettings,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  UsageReadError,
  defaultInstanceIdForDriver,
  resolveProviderInstanceEnabled,
  type ServerSettings as ServerSettingsValue,
  type ThreadUsageProviderModelBreakdown,
  type ThreadUsageRole,
  type ThreadUsageRoleBreakdown,
  type ThreadUsageSessionRow,
  type ThreadUsageSummary,
  type ThreadUsageSummaryInput,
  type ThreadUsageTotals,
} from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type { ProviderUsageInstance, UsageRecord } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
const ANTIGRAVITY_ENRICH_MAX_STALE_MS = 30_000;
const ROLE_ORDER: ReadonlyArray<ThreadUsageRole> = ["coordinator", "worker", "standard"];
const decodeAntigravitySettings = Schema.decodeUnknownOption(AntigravitySettings);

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
  readonly driver: string | null;
  readonly nativeId: string | null;
  readonly contextUsedTokens: number | null;
}

interface RunStatsRow {
  readonly threadId: string;
  readonly runCount: number;
  readonly lastActiveAt: string | null;
}

interface ProviderTurnRow {
  readonly threadId: string;
  readonly providerThreadId: string;
  readonly driver: string | null;
  readonly model: string | null;
  readonly usageStatus: string | null;
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly turnModel: string | null;
  readonly effectiveAt: string | null;
}

interface MessageStatsRow {
  readonly threadId: string;
  readonly humanMessages: number;
  readonly callbackWakeMessages: number;
  readonly idleCompactionMessages: number;
}

interface CompactionStatsRow {
  readonly threadId: string;
  readonly compactions: number;
  readonly tokensSaved: number;
}

export class ThreadUsageService extends Context.Service<
  ThreadUsageService,
  {
    readonly readSummary: (
      input: ThreadUsageSummaryInput,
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
        windowStartMs: sinceMs ?? 0,
        retentionCutoffMs: 0,
        maxStaleMs: ANTIGRAVITY_ENRICH_MAX_STALE_MS,
      })
      .pipe(Effect.orElseSucceed(() => []));
    const bySession = new Map<string, Array<UsageRecord>>();
    const seenDedupeKeys = new Set<string>();
    for (const scan of scans) {
      for (const file of scan.files ?? []) {
        for (const record of file.records) {
          if (sinceMs !== null && record.timestampMs < sinceMs) continue;
          if (untilMs !== null && record.timestampMs >= untilMs) continue;
          if (record.dedupeKey !== null) {
            if (seenDedupeKeys.has(record.dedupeKey)) continue;
            seenDedupeKeys.add(record.dedupeKey);
          }
          if (record.sessionId.length === 0) continue;
          const bucket = bySession.get(record.sessionId);
          if (bucket === undefined) bySession.set(record.sessionId, [record]);
          else bucket.push(record);
        }
      }
    }
    return bySession;
  });

  const readSummary: ThreadUsageService["Service"]["readSummary"] = Effect.fn(
    "ThreadUsageService.readSummary",
  )(function* (input) {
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

    const sinceIso = input.sinceAt ?? null;
    const untilIso = input.untilAt ?? null;
    const projectFilter = input.projectId ?? null;
    const limit = Math.min(MAX_SESSION_LIMIT, Math.max(1, input.limit ?? DEFAULT_SESSION_LIMIT));

    const querySql = <A>(effect: Effect.Effect<A, SqlError.SqlError>, detail: string) =>
      effect.pipe(
        Effect.mapError((cause) => new UsageReadError({ reason: "scanFailed", detail, cause })),
      );

    const [
      threadRows,
      providerThreadRows,
      runStatsRows,
      turnRows,
      messageStatsRows,
      compactionStatsRows,
      antigravityBySession,
    ] = yield* Effect.all([
      querySql(
        sql<ThreadRow>`
          SELECT
            thread_id AS "threadId",
            project_id AS "projectId",
            json_extract(payload_json, '$.title') AS "title",
            json_extract(payload_json, '$.modelSelection.instanceId') AS "instanceId",
            json_extract(payload_json, '$.modelSelection.model') AS "model",
            json_extract(payload_json, '$.lineage.parentThreadId') AS "parentThreadId",
            json_extract(payload_json, '$.lineage.relationshipToParent') AS "relationshipToParent",
            CASE WHEN json_extract(payload_json, '$.delegatedFrom') IS NOT NULL THEN 1 ELSE 0 END AS "hasDelegatedFrom",
            json_extract(payload_json, '$.activeProviderThreadId') AS "activeProviderThreadId",
            created_at AS "createdAt",
            updated_at AS "updatedAt"
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND (${projectFilter} IS NULL OR project_id = ${projectFilter})
        `,
        "Failed to read thread metadata for usage summary.",
      ),
      querySql(
        sql<ProviderThreadRow>`
          SELECT
            pt.provider_thread_id AS "providerThreadId",
            pt.thread_id AS "threadId",
            json_extract(pt.payload_json, '$.driver') AS "driver",
            json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') AS "nativeId",
            json_extract(pt.payload_json, '$.contextUsage.usedTokens') AS "contextUsedTokens"
          FROM orchestration_v2_projection_provider_threads pt
          JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
          WHERE t.deleted_at IS NULL
            AND (${projectFilter} IS NULL OR t.project_id = ${projectFilter})
        `,
        "Failed to read provider threads for usage summary.",
      ),
      querySql(
        sql<RunStatsRow>`
          SELECT
            r.thread_id AS "threadId",
            COUNT(*) AS "runCount",
            MAX(COALESCE(r.completed_at, r.requested_at)) AS "lastActiveAt"
          FROM orchestration_v2_projection_runs r
          JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
          WHERE t.deleted_at IS NULL
            AND r.status != 'rolled_back'
            AND (${projectFilter} IS NULL OR t.project_id = ${projectFilter})
            AND (${sinceIso} IS NULL OR COALESCE(r.completed_at, r.requested_at) >= ${sinceIso})
            AND (${untilIso} IS NULL OR COALESCE(r.completed_at, r.requested_at) < ${untilIso})
          GROUP BY r.thread_id
        `,
        "Failed to read run statistics for usage summary.",
      ),
      querySql(
        sql<ProviderTurnRow>`
          SELECT
            pt.thread_id AS "threadId",
            turn.provider_thread_id AS "providerThreadId",
            json_extract(pt.payload_json, '$.driver') AS "driver",
            json_extract(turn.payload_json, '$.model') AS "model",
            json_extract(turn.payload_json, '$.turnTokenUsage.usageStatus') AS "usageStatus",
            json_extract(turn.payload_json, '$.turnTokenUsage.inputTokens') AS "inputTokens",
            json_extract(turn.payload_json, '$.turnTokenUsage.cachedInputTokens') AS "cachedInputTokens",
            json_extract(turn.payload_json, '$.turnTokenUsage.cacheCreationTokens') AS "cacheCreationTokens",
            json_extract(turn.payload_json, '$.turnTokenUsage.outputTokens') AS "outputTokens",
            json_extract(turn.payload_json, '$.turnTokenUsage.reasoningTokens') AS "reasoningTokens",
            json_extract(turn.payload_json, '$.turnTokenUsage.models[0]') AS "turnModel",
            COALESCE(
              json_extract(turn.payload_json, '$.completedAt'),
              json_extract(turn.payload_json, '$.startedAt'),
              json_extract(turn.payload_json, '$.tokenUsage.updatedAt')
            ) AS "effectiveAt"
          FROM orchestration_v2_projection_provider_turns turn
          JOIN orchestration_v2_projection_provider_threads pt
            ON pt.provider_thread_id = turn.provider_thread_id
          JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
          WHERE t.deleted_at IS NULL
            AND (${projectFilter} IS NULL OR t.project_id = ${projectFilter})
            AND json_extract(turn.payload_json, '$.turnTokenUsage') IS NOT NULL
            AND (
              ${sinceIso} IS NULL OR COALESCE(
                json_extract(turn.payload_json, '$.completedAt'),
                json_extract(turn.payload_json, '$.startedAt'),
                json_extract(turn.payload_json, '$.tokenUsage.updatedAt')
              ) >= ${sinceIso}
            )
            AND (
              ${untilIso} IS NULL OR COALESCE(
                json_extract(turn.payload_json, '$.completedAt'),
                json_extract(turn.payload_json, '$.startedAt'),
                json_extract(turn.payload_json, '$.tokenUsage.updatedAt')
              ) < ${untilIso}
            )
        `,
        "Failed to read provider turn usage for usage summary.",
      ),
      querySql(
        sql<MessageStatsRow>`
          SELECT
            m.thread_id AS "threadId",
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
          JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
          WHERE t.deleted_at IS NULL
            AND m.role = 'user'
            AND (${projectFilter} IS NULL OR t.project_id = ${projectFilter})
            AND (${sinceIso} IS NULL OR m.created_at >= ${sinceIso})
            AND (${untilIso} IS NULL OR m.created_at < ${untilIso})
          GROUP BY m.thread_id
        `,
        "Failed to read message wake counts for usage summary.",
      ),
      querySql(
        sql<CompactionStatsRow>`
          SELECT
            i.thread_id AS "threadId",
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
          JOIN orchestration_v2_projection_threads t ON t.thread_id = i.thread_id
          WHERE t.deleted_at IS NULL
            AND i.type = 'compaction'
            AND i.status = 'completed'
            AND (${projectFilter} IS NULL OR t.project_id = ${projectFilter})
            AND (${sinceIso} IS NULL OR i.updated_at >= ${sinceIso})
            AND (${untilIso} IS NULL OR i.updated_at < ${untilIso})
          GROUP BY i.thread_id
        `,
        "Failed to read compaction telemetry for usage summary.",
      ),
      loadAntigravityRecordsBySession(settings, sinceMs, untilMs),
    ]);

    const providerThreadsByThread = new Map<string, Array<ProviderThreadRow>>();
    for (const row of providerThreadRows) {
      const list = providerThreadsByThread.get(row.threadId);
      if (list === undefined) providerThreadsByThread.set(row.threadId, [row]);
      else list.push(row);
    }

    const runsByThread = new Map(runStatsRows.map((row) => [row.threadId, row] as const));
    const messagesByThread = new Map(messageStatsRows.map((row) => [row.threadId, row] as const));
    const compactionsByThread = new Map(
      compactionStatsRows.map((row) => [row.threadId, row] as const),
    );

    const turnsByProviderThread = new Map<string, Array<ProviderTurnRow>>();
    for (const turn of turnRows) {
      const list = turnsByProviderThread.get(turn.providerThreadId);
      if (list === undefined) turnsByProviderThread.set(turn.providerThreadId, [turn]);
      else list.push(turn);
    }

    // Assign each Antigravity conversation sessionId to at most one thread to prevent double counting.
    const claimedAgSessions = new Set<string>();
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
      const threadDriver = activePt?.driver?.trim() || providerConfig?.driver || null;
      if (input.driver !== undefined && threadDriver !== input.driver) continue;

      const sessionTotals = emptyTotals();
      let observedModel = defaultModel;
      let latestContextTokens: number | null = toNullableNonNegInt(activePt?.contextUsedTokens);

      for (const pt of pts) {
        const ptDriver = pt.driver?.trim() || threadDriver || "unknown";
        const nativeId = pt.nativeId?.trim() || null;
        const agRecords =
          ptDriver === "antigravity" && nativeId !== null && !claimedAgSessions.has(nativeId)
            ? antigravityBySession.get(nativeId)
            : undefined;
        if (agRecords !== undefined && agRecords.length > 0 && nativeId !== null) {
          claimedAgSessions.add(nativeId);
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
            observedModel = modelName;
            addTotals(sessionTotals, delta);
            addProviderModelDelta(ptDriver, modelName, thread.threadId, delta);
          }
          continue;
        }

        const turns = turnsByProviderThread.get(pt.providerThreadId) ?? [];
        for (const turn of turns) {
          if (turn.usageStatus === "unavailable") continue;
          const totalInput = toNonNegInt(turn.inputTokens);
          const cached = Math.min(totalInput, toNonNegInt(turn.cachedInputTokens));
          const cacheCreation = Math.min(
            Math.max(0, totalInput - cached),
            toNonNegInt(turn.cacheCreationTokens),
          );
          const uncached = Math.max(0, totalInput - cached - cacheCreation);
          const output = toNonNegInt(turn.outputTokens);
          const reasoning = Math.min(output, toNonNegInt(turn.reasoningTokens));
          if (totalInput === 0 && output === 0) continue;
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
          const modelName = turn.turnModel?.trim() || turn.model?.trim() || defaultModel;
          observedModel = modelName;
          addTotals(sessionTotals, delta);
          addProviderModelDelta(ptDriver, modelName, thread.threadId, delta);
        }
      }

      const compactions = compactionsByThread.get(thread.threadId);
      if (compactions !== undefined) {
        const compactionCount = toNonNegInt(compactions.compactions);
        const tokensSaved = toNonNegInt(compactions.tokensSaved);
        sessionTotals.compactions = compactionCount;
        sessionTotals.compactionTokensSaved = tokensSaved;
        if (compactionCount > 0) {
          addProviderModelDelta(threadDriver ?? "unknown", observedModel, thread.threadId, {
            ...emptyTotals(),
            compactions: compactionCount,
            compactionTokensSaved: tokensSaved,
          });
        }
      }

      const runStats = runsByThread.get(thread.threadId);
      const runCount = toNonNegInt(runStats?.runCount);
      const msgStats = messagesByThread.get(thread.threadId);
      const humanMessages = toNonNegInt(msgStats?.humanMessages);
      const callbackWakeMessages = toNonNegInt(msgStats?.callbackWakeMessages);
      const idleCompactionMessages = toNonNegInt(msgStats?.idleCompactionMessages);

      // When a time window is specified, omit threads with zero activity in that window.
      if (
        (sinceIso !== null || untilIso !== null) &&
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

      const lastActiveIso = runStats?.lastActiveAt ?? thread.updatedAt ?? thread.createdAt;
      sessions.push({
        threadId: ThreadId.make(thread.threadId),
        projectId: ProjectId.make(thread.projectId),
        title: thread.title ?? "",
        role,
        driver: threadDriver,
        model: observedModel,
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
        right.lastActiveAt.localeCompare(left.lastActiveAt),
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

    const byProviderModel: Array<ThreadUsageProviderModelBreakdown> = [
      ...providerModelAccumulators.values(),
    ]
      .toSorted((left, right) => right.totals.totalInputTokens - left.totals.totalInputTokens)
      .map((entry) => ({
        driver: entry.driver,
        model: entry.model,
        threads: NonNegativeInt.make(entry.threadIds.size),
        totals: finalizeTotals(entry.totals),
      }));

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
