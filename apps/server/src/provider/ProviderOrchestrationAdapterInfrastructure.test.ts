import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { layerIdAllocator } from "./ProviderOrchestrationAdapterInfrastructure.ts";

it.effect(
  "subagent threads, runs, and in-flight provider items stored under legacy ids keep them when re-derived",
  () =>
    Effect.gen(function* () {
      const stored = {
        driver: ProviderDriverKind.make("claudeAgent"),
        nativeThreadId: "parent:task-1",
      };
      const legacyId = IdAllocator.deriveThreadFromProviderThread(stored);
      const parentThreadId = ThreadId.make("thread:legacy-parent");
      const legacyRunId = IdAllocator.deriveLegacyRunId({ threadId: parentThreadId, ordinal: 1 });
      const legacyTurnItemId = IdAllocator.deriveLegacyTurnItemFromProviderItem({
        driver: ProviderDriverKind.make("codex"),
        nativeItemId: "call-legacy-in-flight",
      });
      const legacyNodeId = IdAllocator.deriveLegacyNodeFromProviderItem({
        driver: ProviderDriverKind.make("codex"),
        nativeItemId: "call-legacy-in-flight",
      });
      const legacyStreamingMessageId = IdAllocator.deriveLegacyMessageFromProviderItem({
        driver: ProviderDriverKind.make("codex"),
        nativeItemId: "msg-legacy-streaming",
      });
      const legacyHistoryMessageId = IdAllocator.deriveLegacyMessageFromProviderItem({
        driver: ProviderDriverKind.make("codex"),
        nativeItemId: "msg-legacy-completed",
      });
      const layerStored = Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (
            ${legacyId}, 'project-1', 'Subagent', 'claudeAgent', 'full-access', 'default',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}'
          )
        `;
          yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status,
            requested_at, completed_at, payload_json
          ) VALUES (
            ${legacyRunId}, ${parentThreadId}, 1, 'codex', NULL, 'completed',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z', '{}'
          )
        `;
          yield* sql`
          INSERT INTO orchestration_v2_projection_nodes (
            node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status,
            provider_thread_id, provider_turn_id, runtime_request_id, checkpoint_scope_id,
            started_at, completed_at, payload_json
          ) VALUES (
            ${legacyNodeId}, ${parentThreadId}, ${legacyRunId}, NULL, 'node:root', 'tool_call', 'running',
            NULL, NULL, NULL, NULL, '2026-01-01T00:00:00.000Z', NULL, '{}'
          )
        `;
          yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${legacyTurnItemId}, ${parentThreadId}, ${legacyRunId}, ${legacyNodeId}, NULL, NULL,
            NULL, 1, 'dynamic_tool', 'running', '2026-01-01T00:00:00.000Z', '{}'
          )
        `;
          yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming,
            created_at, updated_at, payload_json
          ) VALUES (
            ${legacyStreamingMessageId}, ${parentThreadId}, ${legacyRunId}, ${legacyNodeId}, 'assistant', 1,
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', '{}'
          ), (
            ${legacyHistoryMessageId}, ${parentThreadId}, ${legacyRunId}, ${legacyNodeId}, 'assistant', 0,
            '2026-01-01T00:00:02.000Z', '2026-01-01T00:00:03.000Z', '{}'
          )
        `;
        }),
      ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
      const ids = yield* IdAllocator.IdAllocatorV2.pipe(
        Effect.provide(
          layerIdAllocator.pipe(
            Layer.provide(Layer.merge(layerStored, NodeCrypto.layerSecureRandom)),
          ),
        ),
      );

      assert.strictEqual(ids.derive.subagentThread(stored), legacyId);
      assert.match(
        ids.derive.subagentThread({ ...stored, nativeThreadId: "parent:task-2" }),
        /^thread:subagent:[0-9a-f]{16}$/,
      );
      assert.strictEqual(ids.derive.run({ threadId: parentThreadId, ordinal: 1 }), legacyRunId);
      assert.match(
        ids.derive.run({ threadId: parentThreadId, ordinal: 2 }),
        /^run:[A-Za-z0-9_-]{22}:2$/,
      );
      assert.strictEqual(
        ids.derive.turnItemFromProviderItem({
          driver: ProviderDriverKind.make("codex"),
          nativeItemId: "call-legacy-in-flight",
        }),
        legacyTurnItemId,
      );
      assert.match(
        ids.derive.turnItemFromProviderItem({
          driver: ProviderDriverKind.make("codex"),
          nativeItemId: "call-brand-new",
        }),
        /^ti:p:[A-Za-z0-9_-]{22}$/,
      );
      assert.strictEqual(
        ids.derive.nodeFromProviderItem({
          driver: ProviderDriverKind.make("codex"),
          nativeItemId: "call-legacy-in-flight",
        }),
        legacyNodeId,
      );
      assert.strictEqual(
        ids.derive.messageFromProviderItem({
          driver: ProviderDriverKind.make("codex"),
          nativeItemId: "msg-legacy-streaming",
        }),
        legacyStreamingMessageId,
      );
      assert.strictEqual(
        ids.derive.messageFromProviderItem({
          driver: ProviderDriverKind.make("codex"),
          nativeItemId: "msg-legacy-completed",
        }),
        legacyHistoryMessageId,
      );
      assert.match(
        ids.derive.messageFromProviderItem({
          driver: ProviderDriverKind.make("codex"),
          nativeItemId: "msg-brand-new",
        }),
        /^msg_p_[A-Za-z0-9_-]{22}$/,
      );
    }),
);

it.live("spawns the __cursor-sdk-worker CLI fast path and shuts down cleanly on close", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const executable = yield* HostProcess.ExecutablePath;
      const entry = yield* path.fromFileUrl(new URL("../bin.ts", import.meta.url));
      const handle = yield* spawner.spawn(
        ChildProcess.make(executable, [entry, "__cursor-sdk-worker"], {
          stdin: { stream: "pipe", endOnDone: false },
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      yield* Stream.run(
        Stream.encodeText(Stream.make(`${JSON.stringify({ id: 1, type: "close" })}\n`)),
        handle.stdin,
      );
      const stdout = yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString);
      const exitCode = Number(yield* handle.exitCode);
      assert.strictEqual(exitCode, 0);
      assert.deepStrictEqual(JSON.parse(stdout.trim()), {
        type: "response",
        id: 1,
        ok: true,
        result: null,
      });
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
