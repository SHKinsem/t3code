import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ProviderDriverKind, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import type { ProviderUsageScan } from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadUsageService from "./ThreadUsageService.ts";

const PROJECT_A = ProjectId.make("project:alpha");
const PROJECT_B = ProjectId.make("project:beta");
const PROJECT_DELETED = ProjectId.make("project:deleted");

function makeTestLayer(options?: {
  readonly antigravityScans?: ReadonlyArray<ProviderUsageScan>;
  readonly antigravityAccess?: "allowed" | "denied";
  readonly onAntigravityScan?: () => void;
  readonly usageHistoryRetentionDays?: number | "unlimited";
}) {
  const layerDb = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerSettings = ServerSettings.layerTest({
    usageHistoryRetentionDays: options?.usageHistoryRetentionDays ?? "unlimited",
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
      scan: () =>
        Effect.sync(() => {
          options?.onAntigravityScan?.();
          return options?.antigravityScans ?? [];
        }),
      awaitPersisted: Effect.void,
    }),
  );
  return ThreadUsageService.layer.pipe(
    Layer.provideMerge(layerDb),
    Layer.provide(layerSettings),
    Layer.provide(layerAg),
  );
}

const seedProject = Effect.fn("ThreadUsageService.test.seedProject")(function* (
  projectId: ProjectId,
  title: string,
  deletedAt: string | null = null,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT OR REPLACE INTO projection_projects (
      project_id, title, has_custom_title, workspace_root, default_model_selection_json,
      default_thread_env_mode, auto_pull, favicon_path, project_icon_json, scripts_json,
      tracked_folders_json, pinned_at, archived_at, created_at, updated_at, deleted_at
    ) VALUES (
      ${projectId}, ${title}, 0, ${`/repo/${projectId}`}, NULL,
      NULL, 0, NULL, NULL, '[]',
      '[]', NULL, NULL, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z', ${deletedAt}
    )
  `;
});

const seedFixture = Effect.fn("ThreadUsageService.test.seedFixture")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* seedProject(PROJECT_A, "Alpha");
  yield* seedProject(PROJECT_B, "Beta");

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
      'pt:co-1', 'thread:co-1', NULL, 'antigravity-coordinator', NULL, 'idle', 1, 3, '2026-08-01T10:30:00.000Z',
      ${JSON.stringify({
        providerInstanceId: "antigravity-coordinator",
        driver: "antigravity",
        nativeThreadRef: { nativeId: "ag-session-co-1" },
        contextUsage: { usedTokens: 92_000 },
      })}
    )
  `;
  // Duplicate provider_thread pointing at the same Antigravity session ID with projection turns (must not double-count!)
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_threads (
      provider_thread_id, thread_id, owner_node_id, provider, provider_session_id, status,
      first_run_ordinal, last_run_ordinal, updated_at, payload_json
    ) VALUES (
      'pt:co-1-dup', 'thread:co-1', NULL, 'antigravity-coordinator', NULL, 'closed', 1, 1, '2026-08-01T09:00:00.000Z',
      ${JSON.stringify({
        providerInstanceId: "antigravity-coordinator",
        driver: "antigravity",
        nativeThreadRef: { nativeId: "ag-session-co-1" },
        contextUsage: null,
      })}
    )
  `;
  // Projection turn attached to duplicate provider_thread (must NOT fall back and double-count!)
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_turns (
      provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
      status, started_at, completed_at, payload_json
    ) VALUES
      ('turn:co-1', 'thread:co-1', 'pt:co-1', 'node:1', NULL, 1, 'completed',
        '2026-08-01T08:05:00.000Z', '2026-08-01T08:06:00.000Z',
        ${JSON.stringify({
          model: "gemini-4-neon",
          completedAt: "2026-08-01T08:06:00.000Z",
          turnTokenUsage: { usageStatus: "unavailable", inputTokens: 0, outputTokens: 0 },
        })}),
      ('turn:co-1-dup-fallback', 'thread:co-1', 'pt:co-1-dup', 'node:1', NULL, 1, 'completed',
        '2026-08-01T08:05:00.000Z', '2026-08-01T08:06:00.000Z',
        ${JSON.stringify({
          model: "gemini-4-neon",
          completedAt: "2026-08-01T08:06:00.000Z",
          turnTokenUsage: {
            usageStatus: "complete",
            inputTokens: 150_000,
            cachedInputTokens: 90_000,
            cacheCreationTokens: 0,
            outputTokens: 5_000,
            reasoningTokens: 300,
            models: ["gemini-4-neon"],
          },
        })})
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
    ) VALUES
      ('run:co-1', 'thread:co-1', 1, 'antigravity-coordinator', 'pt:co-1', 'completed', '2026-08-01T08:05:00.000Z', '2026-08-01T08:06:00.000Z', '{}'),
      ('run:co-2', 'thread:co-1', 2, 'antigravity-coordinator', 'pt:co-1', 'completed', '2026-08-01T09:05:00.000Z', '2026-08-01T09:06:00.000Z', '{}'),
      ('run:co-3', 'thread:co-1', 3, 'antigravity-coordinator', 'pt:co-1', 'rolled_back', '2026-08-01T09:10:00.000Z', '2026-08-01T09:11:00.000Z', '{}')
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
        providerInstanceId: "codex",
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
        providerInstanceId: "claudeAgent",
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

  it.effect(
    "enforces caller project visibility isolation (including omitted projectId) and hides deleted projects",
    () =>
      Effect.gen(function* () {
        yield* seedFixture();
        const sql = yield* SqlClient.SqlClient;
        yield* seedProject(PROJECT_DELETED, "Deleted Secret Project", "2026-08-02T00:00:00.000Z");
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            'thread:deleted-proj', ${PROJECT_DELETED}, 'Top Secret Title', 'codex', 'full-access', 'default',
            NULL, '2026-08-01T08:00:00.000Z', '2026-08-01T09:00:00.000Z', NULL, NULL,
            ${JSON.stringify({
              title: "Top Secret Title",
              modelSelection: { instanceId: "codex", model: "gpt-5.4" },
              lineage: {
                rootThreadId: "thread:deleted-proj",
                parentThreadId: null,
                relationshipToParent: null,
              },
            })}
          )
        `;
        const service = yield* ThreadUsageService.ThreadUsageService;

        // Omitting projectId with visibleProjectIds=[PROJECT_A] must NEVER leak PROJECT_B or PROJECT_DELETED.
        const scopedA = yield* service.readSummary({}, { visibleProjectIds: [PROJECT_A] });
        assert.strictEqual(scopedA.totalSessions, 2);
        assert.isTrue(scopedA.sessions.every((session) => session.projectId === PROJECT_A));
        assert.isFalse(scopedA.sessions.some((session) => session.title === "Quick Q&A"));

        // Explicitly requesting an invisible projectId returns empty summary without leaking existence.
        const forbiddenB = yield* service.readSummary(
          { projectId: PROJECT_B },
          { visibleProjectIds: [PROJECT_A] },
        );
        assert.strictEqual(forbiddenB.totalSessions, 0);
        assert.strictEqual(forbiddenB.totals.totalInputTokens, 0);

        // Deleted project is excluded even without explicit visibleProjectIds.
        const allActive = yield* service.readSummary({});
        assert.isFalse(allActive.sessions.some((session) => session.projectId === PROJECT_DELETED));
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "deduplicates duplicate (instanceId, nativeSessionId) sessions, compares +08:00 windows in UTC epoch ms, isolates cross-provider switches, and reads Claude/Codex turn context",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedProject(PROJECT_A, "Alpha");

        // Thread 1: Duplicate native session across two provider_threads (1,020 tokens each -> must count 1,020, NOT 2,040!)
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            'thread:dup-native', ${PROJECT_A}, 'Dup native session', 'codex', 'full-access', 'default',
            'pt:dup-2', '2026-08-01T07:30:00.000Z', '2026-08-01T07:45:00.000Z', NULL, NULL,
            ${JSON.stringify({
              title: "Dup native session",
              modelSelection: { instanceId: "codex", model: "gpt-5.4" },
              lineage: {
                rootThreadId: "thread:dup-native",
                parentThreadId: null,
                relationshipToParent: null,
              },
              activeProviderThreadId: "pt:dup-2",
            })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_threads (
            provider_thread_id, thread_id, owner_node_id, provider, provider_session_id, status,
            first_run_ordinal, last_run_ordinal, updated_at, payload_json
          ) VALUES
            ('pt:dup-1', 'thread:dup-native', NULL, 'codex', NULL, 'closed', 1, 1, '2026-08-01T07:35:00.000Z',
              ${JSON.stringify({
                providerInstanceId: "codex",
                driver: "codex",
                nativeThreadRef: { nativeId: "shared-codex-native" },
                contextUsage: null,
              })}),
            ('pt:dup-2', 'thread:dup-native', NULL, 'codex', NULL, 'idle', 1, 1, '2026-08-01T07:45:00.000Z',
              ${JSON.stringify({
                providerInstanceId: "codex",
                driver: "codex",
                nativeThreadRef: { nativeId: "shared-codex-native" },
                contextUsage: null,
              })})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns (
            provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
            status, started_at, completed_at, payload_json
          ) VALUES
            ('turn:dup-1', 'thread:dup-native', 'pt:dup-1', 'node:1', NULL, 1, 'completed',
              '2026-08-01T07:31:00.000Z', '2026-08-01T07:32:00.000Z',
              ${JSON.stringify({
                model: "gpt-5.4",
                completedAt: "2026-08-01T07:32:00.000Z",
                tokenUsage: { usedTokens: 1_020, updatedAt: "2026-08-01T07:32:00.000Z" },
                turnTokenUsage: {
                  usageStatus: "complete",
                  inputTokens: 1_020,
                  cachedInputTokens: 200,
                  cacheCreationTokens: 0,
                  outputTokens: 100,
                  reasoningTokens: 0,
                  models: ["gpt-5.4"],
                },
              })}),
            ('turn:dup-2', 'thread:dup-native', 'pt:dup-2', 'node:1', NULL, 1, 'completed',
              '2026-08-01T07:31:00.000Z', '2026-08-01T07:32:00.000Z',
              ${JSON.stringify({
                model: "gpt-5.4",
                completedAt: "2026-08-01T07:32:00.000Z",
                tokenUsage: { usedTokens: 1_020, updatedAt: "2026-08-01T07:32:00.000Z" },
                turnTokenUsage: {
                  usageStatus: "complete",
                  inputTokens: 1_020,
                  cachedInputTokens: 200,
                  cacheCreationTokens: 0,
                  outputTokens: 100,
                  reasoningTokens: 0,
                  models: ["gpt-5.4"],
                },
              })})
        `;

        // Thread 2: Switched from Claude (20k) to Codex (10k active); contextUsage is null on pt, only on turn.tokenUsage.
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            'thread:switched', ${PROJECT_A}, 'Provider switch', 'codex', 'full-access', 'default',
            'pt:sw-codex', '2026-08-01T07:30:00.000Z', '2026-08-01T08:30:00.000Z', NULL, NULL,
            ${JSON.stringify({
              title: "Provider switch",
              modelSelection: { instanceId: "codex", model: "gpt-5.4" },
              lineage: {
                rootThreadId: "thread:switched",
                parentThreadId: null,
                relationshipToParent: null,
              },
              activeProviderThreadId: "pt:sw-codex",
            })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_threads (
            provider_thread_id, thread_id, owner_node_id, provider, provider_session_id, status,
            first_run_ordinal, last_run_ordinal, updated_at, payload_json
          ) VALUES
            ('pt:sw-claude', 'thread:switched', NULL, 'claudeAgent', NULL, 'closed', 1, 1, '2026-08-01T07:50:00.000Z',
              ${JSON.stringify({
                providerInstanceId: "claudeAgent",
                driver: "claudeAgent",
                nativeThreadRef: { nativeId: "sw-claude-1" },
                contextUsage: null,
              })}),
            ('pt:sw-codex', 'thread:switched', NULL, 'codex', NULL, 'idle', 2, 2, '2026-08-01T08:20:00.000Z',
              ${JSON.stringify({
                providerInstanceId: "codex",
                driver: "codex",
                nativeThreadRef: { nativeId: "sw-codex-1" },
                contextUsage: null,
              })})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns (
            provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
            status, started_at, completed_at, payload_json
          ) VALUES
            ('turn:sw-claude', 'thread:switched', 'pt:sw-claude', 'node:1', NULL, 1, 'completed',
              '2026-08-01T07:45:00.000Z', '2026-08-01T07:50:00.000Z',
              ${JSON.stringify({
                model: "claude-sonnet-4-6",
                completedAt: "2026-08-01T07:50:00.000Z",
                tokenUsage: { usedTokens: 20_500, updatedAt: "2026-08-01T07:50:00.000Z" },
                turnTokenUsage: {
                  usageStatus: "complete",
                  inputTokens: 20_000,
                  cachedInputTokens: 10_000,
                  cacheCreationTokens: 0,
                  outputTokens: 500,
                  reasoningTokens: 0,
                  models: ["claude-sonnet-4-6"],
                },
              })}),
            ('turn:sw-codex', 'thread:switched', 'pt:sw-codex', 'node:2', NULL, 2, 'completed',
              '2026-08-01T08:15:00.000Z', '2026-08-01T08:20:00.000Z',
              ${JSON.stringify({
                model: "gpt-5.4",
                completedAt: "2026-08-01T08:20:00.000Z",
                tokenUsage: { usedTokens: 10_400, updatedAt: "2026-08-01T08:20:00.000Z" },
                turnTokenUsage: {
                  usageStatus: "complete",
                  inputTokens: 10_000,
                  cachedInputTokens: 5_000,
                  cacheCreationTokens: 0,
                  outputTokens: 400,
                  reasoningTokens: 0,
                  models: ["gpt-5.4"],
                },
              })})
        `;

        const service = yield* ThreadUsageService.ThreadUsageService;

        // 1. +08:00 timezone query covering 07:00Z..09:00Z must NOT zero out due to string comparison.
        const tzSummary = yield* service.readSummary({
          sinceAt: "2026-08-01T15:00:00+08:00",
          untilAt: "2026-08-01T17:00:00+08:00",
        });
        // Total = 1,020 (deduped native session!) + 20,000 (Claude) + 10,000 (Codex) = 31,020.
        assert.strictEqual(tzSummary.totals.totalInputTokens, 31_020);
        const dupSession = tzSummary.sessions.find(
          (s) => s.threadId === ThreadId.make("thread:dup-native"),
        );
        assert.strictEqual(dupSession?.totals.totalInputTokens, 1_020);
        assert.strictEqual(dupSession?.latestContextTokens, 1_020);

        // 2. Querying driver="codex" must exclude Claude's 20k from the switched thread!
        const codexOnly = yield* service.readSummary({ driver: "codex" });
        assert.strictEqual(codexOnly.totals.totalInputTokens, 11_020);
        assert.isTrue(codexOnly.byProviderModel.every((entry) => entry.driver === "codex"));
        const swCodex = codexOnly.sessions.find(
          (s) => s.threadId === ThreadId.make("thread:switched"),
        );
        assert.strictEqual(swCodex?.totals.totalInputTokens, 10_000);
        assert.strictEqual(swCodex?.latestContextTokens, 10_400);

        // 3. Querying driver="claudeAgent" finds Claude's 20k even after switching active driver to Codex!
        const claudeOnly = yield* service.readSummary({ driver: "claudeAgent" });
        assert.strictEqual(claudeOnly.totals.totalInputTokens, 20_000);
        assert.strictEqual(claudeOnly.sessions.length, 1);
        assert.strictEqual(claudeOnly.sessions[0]?.latestContextTokens, 20_500);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "caps byProviderModel with an overflow bucket, skips Antigravity scan when out of scope, and enforces unified retention days",
    () => {
      let agScanCalls = 0;
      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-10-01T00:00:00.000Z"));
        const sql = yield* SqlClient.SqlClient;
        yield* seedProject(PROJECT_A, "Alpha");

        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            'thread:many-models', ${PROJECT_A}, 'Many models', 'codex', 'full-access', 'default',
            'pt:many', '2026-09-25T08:00:00.000Z', '2026-09-25T09:00:00.000Z', NULL, NULL,
            ${JSON.stringify({
              title: "Many models",
              modelSelection: { instanceId: "codex", model: "model-0" },
              lineage: {
                rootThreadId: "thread:many-models",
                parentThreadId: null,
                relationshipToParent: null,
              },
              activeProviderThreadId: "pt:many",
            })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_threads (
            provider_thread_id, thread_id, owner_node_id, provider, provider_session_id, status,
            first_run_ordinal, last_run_ordinal, updated_at, payload_json
          ) VALUES (
            'pt:many', 'thread:many-models', NULL, 'codex', NULL, 'idle', 1, 200, '2026-09-25T09:00:00.000Z',
            ${JSON.stringify({
              providerInstanceId: "codex",
              driver: "codex",
              nativeThreadRef: { nativeId: "many-codex-1" },
              contextUsage: { usedTokens: 10_000 },
            })}
          )
        `;
        // Insert 120 distinct models inside the 30-day retention window + 1 old turn outside 30-day retention!
        for (let i = 0; i < 120; i += 1) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_provider_turns (
              provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
              status, started_at, completed_at, payload_json
            ) VALUES (
              ${`turn:m-${i}`}, 'thread:many-models', 'pt:many', 'node:1', NULL, ${i + 1}, 'completed',
              '2026-09-25T08:00:00.000Z', '2026-09-25T08:05:00.000Z',
              ${JSON.stringify({
                model: `model-${i}`,
                completedAt: "2026-09-25T08:05:00.000Z",
                turnTokenUsage: {
                  usageStatus: "complete",
                  inputTokens: 1_000 + i,
                  cachedInputTokens: 0,
                  cacheCreationTokens: 0,
                  outputTokens: 10,
                  reasoningTokens: 0,
                  models: [`model-${i}`],
                },
              })}
            )
          `;
        }
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns (
            provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
            status, started_at, completed_at, payload_json
          ) VALUES (
            'turn:expired', 'thread:many-models', 'pt:many', 'node:1', NULL, 999, 'completed',
            '2026-07-01T08:00:00.000Z', '2026-07-01T08:05:00.000Z',
            ${JSON.stringify({
              model: "model-expired",
              completedAt: "2026-07-01T08:05:00.000Z",
              turnTokenUsage: {
                usageStatus: "complete",
                inputTokens: 999_999,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                outputTokens: 10,
                reasoningTokens: 0,
                models: ["model-expired"],
              },
            })}
          )
        `;

        const service = yield* ThreadUsageService.ThreadUsageService;
        const summary = yield* service.readSummary({ driver: "codex", limit: 1 });

        assert.strictEqual(summary.sessions.length, 1);
        // Capped at MAX_PROVIDER_MODEL_BREAKDOWN (50) with overflow summary bucket.
        assert.strictEqual(
          summary.byProviderModel.length,
          ThreadUsageService.MAX_PROVIDER_MODEL_BREAKDOWN,
        );
        const overflowBucket = summary.byProviderModel.at(-1);
        assert.strictEqual(overflowBucket?.model, "other (71 models)");
        // Totals across capped byProviderModel sum EXACTLY to overall totals (expired 999,999 turn excluded!).
        const expectedTotalInput = Array.from({ length: 120 }, (_, i) => 1_000 + i).reduce(
          (a, b) => a + b,
          0,
        );
        assert.strictEqual(summary.totals.totalInputTokens, expectedTotalInput);
        const breakdownSum = summary.byProviderModel.reduce(
          (sum, entry) => sum + entry.totals.totalInputTokens,
          0,
        );
        assert.strictEqual(breakdownSum, expectedTotalInput);
        assert.strictEqual(agScanCalls, 0);
      }).pipe(
        Effect.provide(
          makeTestLayer({
            usageHistoryRetentionDays: 30,
            onAntigravityScan: () => {
              agScanCalls += 1;
            },
          }),
        ),
      );
    },
  );

  it.effect(
    "skips AntigravityUsage.scan when querying driver=codex even when Antigravity threads exist",
    () => {
      let agScanCalls = 0;
      return Effect.gen(function* () {
        yield* seedFixture();
        const service = yield* ThreadUsageService.ThreadUsageService;
        const codexSummary = yield* service.readSummary({ driver: "codex" });
        assert.strictEqual(codexSummary.totals.totalInputTokens, 150_000);
        assert.strictEqual(agScanCalls, 0);

        const agSummary = yield* service.readSummary({ driver: "antigravity" });
        assert.strictEqual(agScanCalls, 1);
        assert.strictEqual(agSummary.totalSessions, 1);
      }).pipe(
        Effect.provide(
          makeTestLayer({
            onAntigravityScan: () => {
              agScanCalls += 1;
            },
          }),
        ),
      );
    },
  );
});
