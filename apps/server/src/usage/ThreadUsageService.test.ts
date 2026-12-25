import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ProviderDriverKind, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import type { ProviderUsageScan } from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadUsageService from "./ThreadUsageService.ts";

const PROJECT_A = ProjectId.make("project:alpha");
const PROJECT_B = ProjectId.make("project:beta");

function makeTestLayer(options?: {
  readonly antigravityScans?: ReadonlyArray<ProviderUsageScan>;
  readonly antigravityAccess?: "allowed" | "denied";
}) {
  const layerDb = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerSettings = ServerSettings.layerTest({
    providerInstances: {
      [ProviderInstanceId.make("antigravity")]: {
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        usageAccess: options?.antigravityAccess ?? "allowed",
      },
      [ProviderInstanceId.make("antigravity-coordinator")]: {
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        displayName: "Coordinator",
        usageAccess: options?.antigravityAccess ?? "allowed",
      },
      [ProviderInstanceId.make("codex")]: {
        driver: ProviderDriverKind.make("codex"),
      },
      [ProviderInstanceId.make("claudeAgent")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
      },
    },
  });
  const layerAg = Layer.succeed(
    AntigravityUsage.AntigravityUsage,
    AntigravityUsage.AntigravityUsage.of({
      scan: () => Effect.succeed(options?.antigravityScans ?? []),
      awaitPersisted: Effect.void,
    }),
  );
  return ThreadUsageService.layer.pipe(
    Layer.provideMerge(layerDb),
    Layer.provide(layerSettings),
    Layer.provide(layerAg),
  );
}

const seedFixture = Effect.fn("ThreadUsageService.test.seedFixture")(function* () {
  const sql = yield* SqlClient.SqlClient;

  // 1. Coordinator thread (Antigravity, enriched via AntigravityUsage native session id)
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
    ) VALUES (
      'thread:co-1', ${PROJECT_A}, 'Coordinator', 'antigravity', 'full-access', 'default',
      'pt:co-1', '2026-08-01T08:00:00.000Z', '2026-08-01T10:30:00.000Z', NULL, NULL,
      ${JSON.stringify({
        title: "Coordinator",
        modelSelection: { instanceId: "antigravity-coordinator", model: "gemini-4-neon" },
        lineage: { rootThreadId: "thread:co-1", parentThreadId: null, relationshipToParent: null },
        activeProviderThreadId: "pt:co-1",
      })}
    )
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_threads (
      provider_thread_id, thread_id, owner_node_id, provider, provider_session_id, status,
      first_run_ordinal, last_run_ordinal, updated_at, payload_json
    ) VALUES (
      'pt:co-1', 'thread:co-1', NULL, 'antigravity', NULL, 'idle', 1, 3, '2026-08-01T10:30:00.000Z',
      ${JSON.stringify({
        driver: "antigravity",
        nativeThreadRef: { nativeId: "ag-session-co-1" },
        contextUsage: { usedTokens: 92_000 },
      })}
    )
  `;
  // Duplicate provider_thread pointing at the same Antigravity session ID (must not double-count!)
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_threads (
      provider_thread_id, thread_id, owner_node_id, provider, provider_session_id, status,
      first_run_ordinal, last_run_ordinal, updated_at, payload_json
    ) VALUES (
      'pt:co-1-dup', 'thread:co-1', NULL, 'antigravity', NULL, 'closed', 1, 1, '2026-08-01T09:00:00.000Z',
      ${JSON.stringify({
        driver: "antigravity",
        nativeThreadRef: { nativeId: "ag-session-co-1" },
        contextUsage: null,
      })}
    )
  `;
  // Unavailable turn on Antigravity (should be superseded by AntigravityUsage records)
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_turns (
      provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
      status, started_at, completed_at, payload_json
    ) VALUES (
      'turn:co-1', 'thread:co-1', 'pt:co-1', 'node:1', NULL, 1, 'completed',
      '2026-08-01T08:05:00.000Z', '2026-08-01T08:06:00.000Z',
      ${JSON.stringify({
        model: "gemini-4-neon",
        completedAt: "2026-08-01T08:06:00.000Z",
        turnTokenUsage: { usageStatus: "unavailable", inputTokens: 0, outputTokens: 0 },
      })}
    )
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
    ) VALUES
      ('run:co-1', 'thread:co-1', 1, 'antigravity', 'pt:co-1', 'completed', '2026-08-01T08:05:00.000Z', '2026-08-01T08:06:00.000Z', '{}'),
      ('run:co-2', 'thread:co-1', 2, 'antigravity', 'pt:co-1', 'completed', '2026-08-01T09:05:00.000Z', '2026-08-01T09:06:00.000Z', '{}'),
      ('run:co-3', 'thread:co-1', 3, 'antigravity', 'pt:co-1', 'rolled_back', '2026-08-01T09:10:00.000Z', '2026-08-01T09:11:00.000Z', '{}')
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES
      ('msg:co-human', 'thread:co-1', 'run:co-1', NULL, 'user', 0, '2026-08-01T08:05:00.000Z', '2026-08-01T08:05:00.000Z', ${JSON.stringify({ createdBy: "user" })}),
      ('msg:co-wake', 'thread:co-1', 'run:co-2', NULL, 'user', 0, '2026-08-01T09:05:00.000Z', '2026-08-01T09:05:00.000Z', ${JSON.stringify({ createdBy: "system", delegatedCompletion: { parentRunId: "run:co-1", generation: 1, taskIds: ["node:sub"] } })}),
      ('msg:co-compact', 'thread:co-1', NULL, NULL, 'user', 0, '2026-08-01T10:00:00.000Z', '2026-08-01T10:00:00.000Z', ${JSON.stringify({ createdBy: "system", idleCompaction: { reason: "idleThreshold" } })})
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_items (
      turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
      parent_item_id, ordinal, type, status, updated_at, payload_json
    ) VALUES (
      'item:co-compact', 'thread:co-1', 'run:co-2', 'node:1', 'pt:co-1', 'turn:co-1',
      NULL, 1, 'compaction', 'completed', '2026-08-01T10:01:00.000Z',
      ${JSON.stringify({ type: "compaction", beforeTokenCount: 120_000, afterTokenCount: 28_000 })}
    )
  `;

  // 2. Worker thread (Codex, subagent of Coordinator)
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
    ) VALUES (
      'thread:worker-1', ${PROJECT_A}, 'Fix usage dedupe', 'codex', 'full-access', 'default',
      'pt:worker-1', '2026-08-01T08:10:00.000Z', '2026-08-01T08:40:00.000Z', NULL, NULL,
      ${JSON.stringify({
        title: "Fix usage dedupe",
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        lineage: {
          rootThreadId: "thread:co-1",
          parentThreadId: "thread:co-1",
          relationshipToParent: "subagent",
        },
        delegatedFrom: { parentThreadId: "thread:co-1" },
        activeProviderThreadId: "pt:worker-1",
      })}
    )
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_threads (
      provider_thread_id, thread_id, owner_node_id, provider, provider_session_id, status,
      first_run_ordinal, last_run_ordinal, updated_at, payload_json
    ) VALUES (
      'pt:worker-1', 'thread:worker-1', NULL, 'codex', NULL, 'idle', 1, 2, '2026-08-01T08:40:00.000Z',
      ${JSON.stringify({
        driver: "codex",
        nativeThreadRef: { nativeId: "codex-native-1" },
        contextUsage: { usedTokens: 64_000 },
      })}
    )
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_turns (
      provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
      status, started_at, completed_at, payload_json
    ) VALUES
      ('turn:w-1', 'thread:worker-1', 'pt:worker-1', 'node:w1', NULL, 1, 'completed',
        '2026-08-01T08:11:00.000Z', '2026-08-01T08:15:00.000Z',
        ${JSON.stringify({
          model: "gpt-5.4",
          completedAt: "2026-08-01T08:15:00.000Z",
          turnTokenUsage: {
            usageStatus: "complete",
            inputTokens: 50_000,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 3_000,
            reasoningTokens: 800,
            models: ["gpt-5.4"],
          },
        })}),
      ('turn:w-2', 'thread:worker-1', 'pt:worker-1', 'node:w2', NULL, 2, 'completed',
        '2026-08-01T08:20:00.000Z', '2026-08-01T08:30:00.000Z',
        ${JSON.stringify({
          model: "gpt-5.4",
          completedAt: "2026-08-01T08:30:00.000Z",
          turnTokenUsage: {
            usageStatus: "complete",
            inputTokens: 100_000,
            cachedInputTokens: 80_000,
            cacheCreationTokens: 0,
            outputTokens: 2_000,
            reasoningTokens: 400,
            models: ["gpt-5.4"],
          },
        })})
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
    ) VALUES
      ('run:w-1', 'thread:worker-1', 1, 'codex', 'pt:worker-1', 'completed', '2026-08-01T08:11:00.000Z', '2026-08-01T08:15:00.000Z', '{}'),
      ('run:w-2', 'thread:worker-1', 2, 'codex', 'pt:worker-1', 'completed', '2026-08-01T08:20:00.000Z', '2026-08-01T08:30:00.000Z', '{}')
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (
      'msg:w-send', 'thread:worker-1', 'run:w-2', NULL, 'user', 0, '2026-08-01T08:20:00.000Z', '2026-08-01T08:20:00.000Z',
      ${JSON.stringify({ createdBy: "agent", senderThreadId: "thread:co-1" })}
    )
  `;

  // 3. Standard thread in Project B (Claude)
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
    ) VALUES (
      'thread:std-1', ${PROJECT_B}, 'Quick Q&A', 'claudeAgent', 'full-access', 'default',
      'pt:std-1', '2026-08-02T12:00:00.000Z', '2026-08-02T12:15:00.000Z', NULL, NULL,
      ${JSON.stringify({
        title: "Quick Q&A",
        modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
        lineage: { rootThreadId: "thread:std-1", parentThreadId: null, relationshipToParent: null },
        activeProviderThreadId: "pt:std-1",
      })}
    )
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_threads (
      provider_thread_id, thread_id, owner_node_id, provider, provider_session_id, status,
      first_run_ordinal, last_run_ordinal, updated_at, payload_json
    ) VALUES (
      'pt:std-1', 'thread:std-1', NULL, 'claudeAgent', NULL, 'idle', 1, 1, '2026-08-02T12:15:00.000Z',
      ${JSON.stringify({
        driver: "claudeAgent",
        nativeThreadRef: { nativeId: "claude-native-1" },
        contextUsage: { usedTokens: 20_000 },
      })}
    )
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_turns (
      provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
      status, started_at, completed_at, payload_json
    ) VALUES (
      'turn:std-1', 'thread:std-1', 'pt:std-1', 'node:s1', NULL, 1, 'completed',
      '2026-08-02T12:01:00.000Z', '2026-08-02T12:05:00.000Z',
      ${JSON.stringify({
        model: "claude-sonnet-4-6",
        completedAt: "2026-08-02T12:05:00.000Z",
        turnTokenUsage: {
          usageStatus: "complete",
          inputTokens: 20_000,
          cachedInputTokens: 15_000,
          cacheCreationTokens: 3_000,
          outputTokens: 1_000,
          reasoningTokens: 0,
          models: ["claude-sonnet-4-6"],
        },
      })}
    )
  `;
});

describe("ThreadUsageService", () => {
  it.effect(
    "aggregates usage by role, provider/model, compaction savings, wakes, and Antigravity session enrichment without double counting",
    () =>
      Effect.gen(function* () {
        yield* seedFixture();
        const service = yield* ThreadUsageService.ThreadUsageService;
        const summary = yield* service.readSummary({});

        assert.strictEqual(summary.totalSessions, 3);
        // Totals:
        // Coordinator (AG): 2 records (10k uncached + 90k cached + 0 create = 100k input, 4k output; + 50k uncached + 0 cached = 50k input, 1k output) => 150k input, 90k cached, 60k uncached, 5k output, 2 turns, 1 zeroCache, 1 compaction (92k saved)
        // Worker (Codex): 150k input, 80k cached, 70k uncached, 5k output, 1200 reasoning, 2 turns, 1 zeroCache
        // Standard (Claude): 20k input, 15k cached, 3k cacheCreation, 2k uncached, 1k output, 1 turn, 0 zeroCache
        assert.strictEqual(summary.totals.totalInputTokens, 320_000);
        assert.strictEqual(summary.totals.cachedInputTokens, 185_000);
        assert.strictEqual(summary.totals.cacheCreationTokens, 3_000);
        assert.strictEqual(summary.totals.uncachedInputTokens, 132_000);
        assert.strictEqual(summary.totals.outputTokens, 11_000);
        assert.strictEqual(summary.totals.reasoningTokens, 1_500);
        assert.strictEqual(summary.totals.turns, 5);
        assert.strictEqual(summary.totals.zeroCacheTurns, 2);
        assert.strictEqual(summary.totals.compactions, 1);
        assert.strictEqual(summary.totals.compactionTokensSaved, 92_000);
        assert.closeTo(summary.totals.cacheHitRatio ?? 0, 185_000 / 320_000, 1e-9);

        assert.deepStrictEqual(
          summary.byRole.map((row) => [
            row.role,
            row.threads,
            row.totals.totalInputTokens,
            row.humanMessages,
            row.callbackWakeMessages,
            row.idleCompactionMessages,
          ]),
          [
            ["coordinator", 1, 150_000, 1, 1, 1],
            ["worker", 1, 150_000, 0, 1, 0],
            ["standard", 1, 20_000, 0, 0, 0],
          ],
        );

        assert.strictEqual(summary.byProviderModel.length, 3);
        const agRow = summary.byProviderModel.find((r) => r.driver === "antigravity");
        assert.isDefined(agRow);
        assert.strictEqual(agRow?.model, "gemini-4-neon");
        assert.strictEqual(agRow?.totals.compactions, 1);
        assert.strictEqual(agRow?.totals.compactionTokensSaved, 92_000);

        const coSession = summary.sessions.find((s) => s.threadId === ThreadId.make("thread:co-1"));
        assert.isDefined(coSession);
        // Rolled-back run is excluded from run count.
        assert.strictEqual(coSession?.runs, 2);
        assert.strictEqual(coSession?.latestContextTokens, 92_000);
      }).pipe(
        Effect.provide(
          makeTestLayer({
            antigravityScans: [
              {
                dir: "/mock/ag",
                files: [
                  {
                    path: "/mock/ag/ag-session-co-1.db",
                    records: [
                      {
                        provider: "antigravity",
                        timestampMs: Date.parse("2026-08-01T08:06:00.000Z"),
                        model: "gemini-4-neon",
                        rateModel: "gemini-4-neon",
                        sessionId: "ag-session-co-1",
                        dedupeKey: "antigravity:11:req-1",
                        reportedCostUsd: null,
                        speed: "standard",
                        totals: {
                          uncachedInputTokens: 10_000,
                          cachedInputTokens: 90_000,
                          cacheCreationTokens: 0,
                          outputTokens: 4_000,
                          reasoningTokens: 300,
                        },
                      },
                      // Duplicate dedupeKey in scan must be ignored
                      {
                        provider: "antigravity",
                        timestampMs: Date.parse("2026-08-01T08:06:00.000Z"),
                        model: "gemini-4-neon",
                        rateModel: "gemini-4-neon",
                        sessionId: "ag-session-co-1",
                        dedupeKey: "antigravity:11:req-1",
                        reportedCostUsd: null,
                        speed: "standard",
                        totals: {
                          uncachedInputTokens: 10_000,
                          cachedInputTokens: 90_000,
                          cacheCreationTokens: 0,
                          outputTokens: 4_000,
                          reasoningTokens: 300,
                        },
                      },
                      {
                        provider: "antigravity",
                        timestampMs: Date.parse("2026-08-01T09:06:00.000Z"),
                        model: "gemini-4-neon",
                        rateModel: "gemini-4-neon",
                        sessionId: "ag-session-co-1",
                        dedupeKey: "antigravity:11:req-2",
                        reportedCostUsd: null,
                        speed: "standard",
                        totals: {
                          uncachedInputTokens: 50_000,
                          cachedInputTokens: 0,
                          cacheCreationTokens: 0,
                          outputTokens: 1_000,
                          reasoningTokens: 0,
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        ),
      ),
  );

  it.effect(
    "filters by projectId, role, driver, time window, and limit, and rejects invalid windows",
    () =>
      Effect.gen(function* () {
        yield* seedFixture();
        const service = yield* ThreadUsageService.ThreadUsageService;

        const onlyProjectB = yield* service.readSummary({ projectId: PROJECT_B });
        assert.strictEqual(onlyProjectB.totalSessions, 1);
        assert.strictEqual(onlyProjectB.sessions[0]?.role, "standard");

        const onlyWorkers = yield* service.readSummary({ role: "worker" });
        assert.strictEqual(onlyWorkers.totalSessions, 1);
        assert.strictEqual(onlyWorkers.sessions[0]?.driver, "codex");

        const dayOneWindow = yield* service.readSummary({
          sinceAt: "2026-08-01T00:00:00.000Z",
          untilAt: "2026-08-02T00:00:00.000Z",
          limit: 1,
        });
        // Project B's thread was active on Aug 2 so it is excluded from Aug 1 window.
        assert.strictEqual(dayOneWindow.totalSessions, 2);
        assert.strictEqual(dayOneWindow.sessions.length, 1);

        const badWindow = yield* Effect.exit(
          service.readSummary({
            sinceAt: "2026-08-02T00:00:00.000Z",
            untilAt: "2026-08-01T00:00:00.000Z",
          }),
        );
        assert.isTrue(Exit.isFailure(badWindow));
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
