import { EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { rebuildMessageSearch } from "./messageSearchIndex.ts";
import * as ProjectHistorySearch from "./ProjectHistorySearch.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadSearch from "./ThreadSearch.ts";

const at = "2026-09-01T00:00:00.000Z";
const project = (sql: SqlClient.SqlClient, id: ProjectId) => sql`
  INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
  VALUES (${id}, ${id}, ${"/work/" + id}, '[]', ${at}, ${at})
`;
const thread = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  id: string,
  {
    title = id,
    payload = {},
    archived = false,
  }: { title?: string; payload?: object; archived?: boolean } = {},
) => sql`
  INSERT INTO orchestration_v2_projection_threads (
    thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
    created_at, updated_at, archived_at, payload_json
  ) VALUES (${id}, ${projectId}, ${title}, 'codex', 'full-access', 'default', ${at}, ${at},
      ${archived ? at : null}, ${JSON.stringify({ createdAt: at, ...payload })})
`;

const services = Layer.mergeAll(ProjectHistorySearch.layer, ThreadSearch.layer);

it.effect(
  "upgrades pre-bigram history and rebuilds it without duplicating ordinary or delegated hits",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const search = yield* ProjectHistorySearch.ProjectHistorySearch;
      const ordinary = yield* ThreadSearch.ThreadSearch;
      yield* runMigrations({ toMigrationInclusive: 162 });
      const projectId = ProjectId.make("before");
      yield* project(sql, projectId);
      yield* thread(sql, projectId, "root", { title: "[Coordinator] systems" });
      yield* thread(sql, projectId, "worker", {
        payload: { lineage: { relationshipToParent: "subagent", parentThreadId: "root" } },
      });
      yield* thread(sql, projectId, "moved", {
        archived: true,
        payload: { handoff: { state: "departed" } },
      });
      yield* thread(sql, projectId, "remote", {
        title: "[Coordinator] worker",
        archived: true,
        payload: { delegatedFrom: { threadId: "origin" } },
      });
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json) VALUES
          ('original', 'root', 'user', 0, ${at}, ${at}, '{"text":"部署 SQLite before rollover"}'),
          ('reply', 'root', 'assistant', 0, ${at}, ${at}, '{"text":"继续部署 SQLite"}'),
          ('delegation', 'worker', 'user', 0, ${at}, ${at},
            '{"text":"检查 SQLite 部署","createdBy":"agent","creationSource":"mcp"}'),
          ('result', 'remote', 'assistant', 0, ${at}, ${at}, '{"text":"已部署 SQLite don’t Über CAFÉ Привет"}'),
          ('gone', 'moved', 'assistant', 0, ${at}, ${at}, '{"text":"migrated 移交"}'),
          ('bad', 'worker', 'assistant', 0, ${at}, ${at}, 'not-json')
      `;
      yield* runMigrations();
      assert.deepEqual(yield* runMigrations(), []);
      const origins = (query: string, scope?: ProjectHistorySearch.ProjectHistoryQuery["scope"]) =>
        search
          .search({ projectId, query, ...(scope ? { scope } : {}) })
          .pipe(
            Effect.map((rows) =>
              rows
                .map(({ origin }) => ("messageId" in origin ? origin.messageId : origin.source))
                .sort(),
            ),
          );
      const movedPostings = sql`
        SELECT rowid FROM project_history_search WHERE project_history_search MATCH 'migrated'
        UNION ALL
        SELECT rowid FROM project_history_cjk_search WHERE project_history_cjk_search MATCH '移交'
      `;
      assert.lengthOf(yield* movedPostings, 0);
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = 'moved'`;
      assert.lengthOf(yield* movedPostings, 2);
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{"handoff":{"state":"departed"}}' WHERE thread_id = 'moved'`;
      assert.lengthOf(yield* movedPostings, 0);
      const all = ["delegation", "original", "reply", "result"];
      assert.deepEqual(yield* origins("部署"), all);
      assert.deepEqual(yield* origins("sqlite部署", "coordinator"), ["original", "reply"]);
      assert.deepEqual(
        (yield* ordinary.search({ query: "部署" })).matches.map((row) => row.threadId),
        ["root"],
      );
      yield* rebuildMessageSearch(sql);
      yield* rebuildMessageSearch(sql);
      yield* sql`PRAGMA query_only = ON`;
      assert.deepEqual(yield* origins("部署"), all);
      assert.deepEqual(yield* origins("SQLite", "threads"), all);
      yield* sql`PRAGMA query_only = OFF`;
      // Simulate the absent indexes of a build without the corresponding FTS5 options.
      yield* sql`DROP TABLE project_history_search`;
      yield* sql`DROP TABLE project_history_cjk_search`;
      yield* sql`PRAGMA query_only = ON`;
      assert.deepEqual(yield* origins("部署"), all);
      assert.deepEqual(yield* origins("don't über café привет"), ["result"]);
      const [delegated] = yield* search.search({ projectId, query: "检查SQLite" });
      assert.deepEqual(delegated?.origin, {
        source: "agent",
        threadId: ThreadId.make("worker"),
        messageId: MessageId.make("delegation"),
        archivedAt: null,
      });
      const [archived] = yield* search.search({ projectId, query: "已部署" });
      assert.deepEqual(archived?.origin, {
        source: "assistant",
        threadId: ThreadId.make("remote"),
        messageId: MessageId.make("result"),
        archivedAt: at,
      });
    }).pipe(
      Effect.provide(
        services.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
      ),
    ),
);

const live = Layer.mergeAll(
  services,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
).pipe(Layer.provideMerge(Sqlite.layerMemory));

it.layer(live)("ProjectHistorySearch", (it) => {
  it.effect(
    "tracks streamed edits, archive transitions, soft deletion, restoration and hard deletion",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const search = yield* ProjectHistorySearch.ProjectHistorySearch;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const projectId = ProjectId.make("updates");
        const threadId = ThreadId.make("changes");
        yield* project(sql, projectId);
        yield* thread(sql, projectId, threadId);
        const occurredAt = DateTime.makeUnsafe(at);
        const update = (text: string, streaming = false) =>
          store.apply({
            id: EventId.make("event-changes"),
            type: "message.updated",
            threadId,
            providerInstanceId: ProviderInstanceId.make("codex"),
            occurredAt,
            payload: {
              id: MessageId.make("edit"),
              threadId,
              runId: null,
              nodeId: null,
              role: "assistant",
              createdBy: "agent",
              creationSource: "provider",
              text,
              attachments: [],
              streaming,
              createdAt: occurredAt,
              updatedAt: occurredAt,
            },
          });
        const find = (query: string) => search.search({ projectId, query });
        yield* update("draft 调试", true);
        assert.deepEqual(yield* find("draft"), []);
        yield* update("draft 调试");
        assert.lengthOf(yield* find("调试"), 1);
        yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at} WHERE thread_id = ${threadId}`;
        assert.lengthOf(yield* find("draft 调试"), 1);
        yield* update(
          "文档".repeat(180) +
            " 已完成 **SQLite** 回填，使用MCP检查索引 https://t3/api/hooks/task/tokenvalue",
        );
        assert.deepEqual(yield* find("调试"), []);
        assert.deepEqual(yield* find("draft"), []);
        const [hit] = yield* find("sqlite回填");
        assert.isDefined(hit);
        assert.isAtMost(hit!.snippet.length, 240);
        assert.deepEqual(
          hit!.highlights.map(({ start, end }) => hit!.snippet.slice(start, end)),
          ["SQLite", "回填"],
        );
        assert.notInclude(hit!.snippet, "tokenvalue");
        assert.deepEqual(yield* find("tokenvalue"), []);
        assert.lengthOf(yield* find("索引回填"), 1);
        assert.lengthOf(yield* find("MCP检查"), 1);
        assert.deepEqual(yield* find('"索引回填"'), []);
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${at} WHERE thread_id = ${threadId}`;
        assert.deepEqual(yield* find("回填"), []);
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = NULL WHERE thread_id = ${threadId}`;
        assert.lengthOf(yield* find("回填"), 1);
        yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = ${threadId}`;
        assert.lengthOf(yield* find("sqlite"), 1);
        yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'edit'`;
        assert.deepEqual(yield* find("回填"), []);
      }),
  );

  it.effect("filters project and scope before limits and follows the current project owner", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const search = yield* ProjectHistorySearch.ProjectHistorySearch;
      const projectId = ProjectId.make("inside");
      const foreign = ProjectId.make("outside");
      yield* project(sql, projectId);
      yield* project(sql, foreign);
      yield* thread(sql, projectId, "local", { title: "Orchid 计划 don’t Über", archived: true });
      yield* thread(sql, foreign, "other", { title: "Orchid don’t Über" });
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('wanted', 'local', 'assistant', 0, ${at}, ${at}, '{"text":"an orphanage orchid details"}')
      `;
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<550)
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        SELECT 'other-' || i, 'other', 'assistant', 0, ${at}, ${at}, '{"text":"orchid orchid orchid"}' FROM n
      `;
      yield* sql`
        INSERT INTO project_memories (id, project_id, category, title, content, source_json, updated_by_json, created_at, updated_at)
        VALUES ('remembered', ${projectId}, 'decision', '约定', 'Orchid 流程 don‘t CAFÉ', '{}', '{}', ${at}, ${at}),
          ('hidden', ${foreign}, 'context', 'Orchid', 'private', '{}', '{}', ${at}, ${at})
      `;
      yield* sql`
        INSERT INTO project_library_items (id, project_id, kind, origin, title, summary, created_at, updated_at)
        VALUES ('guide', ${projectId}, 'file', 'user_pinned', '指南', 'Orchid 流程 Привет', ${at}, ${at})
      `;
      for (const [query, source] of [
        ["don't über", "title"],
        ["don’t café", "memory"],
        ["cafe", "memory"],
        ["привет", "library"],
      ] as const) {
        const matches = yield* search.search({ projectId, query });
        assert.deepEqual(
          matches.map((hit) => hit.origin.source),
          [source],
          query,
        );
      }
      const input = { projectId, query: "orchid" };
      const hits = yield* search.search(input);
      assert.deepEqual(hits.map((hit) => hit.origin.source).sort(), [
        "assistant",
        "library",
        "memory",
        "title",
      ]);
      assert.deepEqual(
        (yield* search.search({ ...input, scope: "memories", query: "流程" }))
          .map((hit) => hit.origin.source)
          .sort(),
        ["library", "memory"],
      );
      assert.lengthOf(yield* search.search({ ...input, limit: 1 }), 1);
      yield* sql`UPDATE project_memories SET status = 'archived' WHERE id = 'remembered'`;
      yield* sql`UPDATE project_library_items SET archived_at = ${at} WHERE id = 'guide'`;
      assert.deepEqual(yield* search.search({ ...input, scope: "memories" }), []);
      yield* sql`UPDATE orchestration_v2_projection_threads SET project_id = ${foreign} WHERE thread_id = 'local'`;
      assert.deepEqual(yield* search.search(input), []);
      assert.lengthOf(yield* search.search({ projectId: foreign, query: "orphanage" }), 1);
      yield* sql`UPDATE projection_projects SET deleted_at = ${at} WHERE project_id = ${foreign}`;
      assert.deepEqual(yield* search.search({ projectId: foreign, query: "orchid" }), []);
    }),
  );

  it.effect("keeps FTS syntax literal and omits generated or unreachable messages", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const search = yield* ProjectHistorySearch.ProjectHistorySearch;
      const projectId = ProjectId.make("bounds");
      yield* project(sql, projectId);
      yield* thread(sql, projectId, "bounds-thread", { archived: true });
      const insert = (id: string, payload: object) => sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${id}, 'bounds-thread', 'user', 0, ${at}, ${at}, ${JSON.stringify(payload)})
      `;
      yield* insert("one", { text: 'literal "quoted" note' });
      yield* insert("two", { text: "unrelated" });
      yield* insert("notice", { text: "automatic", createdBy: "agent", creationSource: "server" });
      yield* insert("placeholder", { text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT });
      yield* insert("async-answer:hidden", { text: "automatic" });
      yield* insert("abandoned", { text: "automatic" });
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json
        ) VALUES ('never-ran', 'bounds-thread', 1, 'codex', 'cancelled', ${at}, '{}')
      `;
      yield* sql`UPDATE orchestration_v2_projection_messages SET run_id = 'never-ran' WHERE message_id = 'abandoned'`;
      for (const query of [
        "",
        " \n ",
        "*",
        "automatic",
        "literal OR unrelated",
        "x\0literal",
        ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
      ]) {
        assert.deepEqual(yield* search.search({ projectId, query }), []);
      }
      assert.lengthOf(yield* search.search({ projectId, query: 'literal "quoted"' }), 1);
      assert.deepEqual(yield* search.search({ projectId, query: "literal", limit: 0 }), []);
    }),
  );
});
