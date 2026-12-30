import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  foldedMessageSearchText,
  historyIndexInsert,
  historySearchIndexes,
  historyThreadCondition,
  nonPlaceholderMessageCondition,
  searchableThreadCondition,
} from "../../orchestration-v2/messageSearchIndex.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A delegated prompt is an agent-written user message. Server notices sharing
  // that role should neither match nor be mistaken for a user's own words.
  // Refresh the v0.1.26 predicate as well: SQLite may evaluate both sides of
  // AND in a trigger comparison when a damaged thread payload is repaired.
  yield* sql`DROP VIEW IF EXISTS project_history_messages`;
  yield* sql`
    CREATE VIEW project_history_messages AS
    SELECT messages.rowid AS message_rowid, messages.message_id, messages.thread_id,
      messages.run_id, messages.created_at, messages.cjk_bigrams,
      COALESCE(messages.search_text, json_extract(messages.payload_json, '$.text')) AS text,
      ${foldedMessageSearchText(sql)} AS folded,
      CASE WHEN messages.role = 'user' AND messages.payload_json->>'$.createdBy' = 'agent'
        THEN 'agent' ELSE messages.role END AS source,
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads AS threads
        WHERE threads.thread_id = messages.thread_id AND ${historyThreadCondition(sql, "threads")}
          AND (NOT ${searchableThreadCondition(sql)}
            OR (messages.role = 'user' AND messages.payload_json->>'$.createdBy' IS 'agent'))
      ) AS supplemental
    FROM orchestration_v2_projection_messages AS messages
    WHERE messages.streaming = 0 AND messages.message_id NOT LIKE 'async-answer:%'
      AND CASE WHEN json_valid(messages.payload_json) THEN
        json_type(messages.payload_json, '$.text') = 'text'
        AND messages.payload_json->>'$.notification' IS NULL
        AND (messages.role = 'assistant' OR (messages.role = 'user' AND (
          COALESCE(messages.payload_json->>'$.createdBy', 'user') = 'user'
          OR (messages.payload_json->>'$.createdBy' = 'agent'
            AND messages.payload_json->>'$.creationSource' = 'mcp')
        )))
      END
      AND ${nonPlaceholderMessageCondition(sql)}
  `;

  for (const index of historySearchIndexes) {
    // Migrations 69 and 163 already probed these exact FTS5 options. If unavailable,
    // leave that search path on the project-scoped scan.
    const primary = yield* sql`SELECT 1 FROM sqlite_master WHERE name = ${index.primary}`;
    if (primary.length === 0) continue;
    // Old Mod 191 already populated these contentless indexes. Re-inserting its rowids
    // would duplicate postings. Each index and its triggers were created atomically.
    const existing =
      yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${index.table}`;

    const table = sql(index.table);
    const tokenizer = sql.literal(
      index.column === "folded" ? "'trigram remove_diacritics 1'" : "'unicode61'",
    );
    const insert = historyIndexInsert(sql, index);
    if (existing.length === 0) {
      yield* sql`
      CREATE VIRTUAL TABLE ${table} USING fts5(
        text, content = '', contentless_delete = 1, tokenize = ${tokenizer}
      )
    `;
      yield* insert;
    } else {
      for (const suffix of ["insert", "update", "delete", "thread"]) {
        yield* sql`DROP TRIGGER IF EXISTS ${sql(index.table + "_" + suffix)}`;
      }
    }
    yield* sql`
      CREATE TRIGGER ${sql(index.table + "_insert")}
      AFTER INSERT ON orchestration_v2_projection_messages WHEN new.streaming = 0
      BEGIN
        ${insert} AND message_rowid = new.rowid;
      END
    `;
    yield* sql`
      CREATE TRIGGER ${sql(index.table + "_update")}
      AFTER UPDATE ON orchestration_v2_projection_messages
      WHEN (old.streaming = 0 OR new.streaming = 0) AND (
        old.streaming IS NOT new.streaming OR old.role IS NOT new.role
        OR old.thread_id IS NOT new.thread_id OR old.message_id IS NOT new.message_id
        OR old.payload_json IS NOT new.payload_json OR old.search_text IS NOT new.search_text
        OR old.cjk_bigrams IS NOT new.cjk_bigrams
      )
      BEGIN
        DELETE FROM ${table} WHERE rowid = old.rowid AND old.streaming = 0;
        ${insert} AND message_rowid = new.rowid;
      END
    `;
    yield* sql`
      CREATE TRIGGER ${sql(index.table + "_delete")}
      AFTER DELETE ON orchestration_v2_projection_messages WHEN old.streaming = 0
      BEGIN
        DELETE FROM ${table} WHERE rowid = old.rowid;
      END
    `;
    // A thread can depart or be deleted while already outside ordinary search.
    yield* sql`
      CREATE TRIGGER ${sql(index.table + "_thread")}
      AFTER UPDATE ON orchestration_v2_projection_threads
      WHEN ${historyThreadCondition(sql, "old")} <> ${historyThreadCondition(sql, "new")}
        OR ${searchableThreadCondition(sql, "old")} <> ${searchableThreadCondition(sql, "new")}
      BEGIN
        DELETE FROM ${table} WHERE rowid IN (
          SELECT rowid FROM orchestration_v2_projection_messages WHERE thread_id = new.thread_id
        );
        ${insert} AND thread_id = new.thread_id;
      END
    `;
  }
});
