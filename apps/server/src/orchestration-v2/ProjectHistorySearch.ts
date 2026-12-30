import { MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProjectLibraryItemId, ProjectMemoryId } from "@t3tools/contracts/projectContext";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  findSearchTokenRanges,
  foldWords,
  messageMatcher,
  messageSearchTokens,
  type SearchRange,
} from "@t3tools/shared/paletteSearch";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import {
  historySearchIndexes,
  historyThreadCondition,
  isCjkWord,
  plainSearchText,
} from "./messageSearchIndex.ts";
import {
  accentInsensitiveGlob,
  buildSearchSnippet,
  reachableMessageCondition,
} from "./ThreadSearch.ts";

export class ProjectHistorySearchError extends Schema.TaggedError<ProjectHistorySearchError>()(
  "ProjectHistorySearchError",
  { operation: Schema.Literals(["query", "decode"]), cause: Schema.Defect() },
) {
  override get message() {
    return `Project history search ${this.operation} failed.`;
  }
}

export interface ProjectHistoryQuery {
  readonly projectId: ProjectId;
  readonly query: string;
  /** Project includes conversations, active memories and library items. */
  readonly scope?: "project" | "coordinator" | "threads" | "memories";
  readonly limit?: number;
}

const ThreadFields = { threadId: ThreadId, archivedAt: Schema.NullOr(Schema.String) };
const Origin = Schema.Union([
  Schema.Struct({
    ...ThreadFields,
    source: Schema.Literals(["user", "agent", "assistant"]),
    messageId: MessageId,
  }),
  Schema.Struct({ ...ThreadFields, source: Schema.Literal("title") }),
  Schema.Struct({ source: Schema.Literal("memory"), memoryId: ProjectMemoryId }),
  Schema.Struct({ source: Schema.Literal("library"), itemId: ProjectLibraryItemId }),
]);
const Candidate = Schema.Struct({
  origin: Schema.fromJsonString(Origin),
  title: Schema.String,
  text: Schema.String,
  timestamp: Schema.String,
  rank: Schema.Number,
});
const decodeCandidates = Schema.decodeUnknownEffect(Schema.Array(Candidate));

export interface ProjectHistoryHit {
  readonly projectId: ProjectId;
  readonly origin: typeof Origin.Type;
  readonly title: string;
  readonly timestamp: string;
  readonly snippet: string;
  /** Half-open UTF-16 offsets in the plain snippet, never markup in user text. */
  readonly highlights: ReadonlyArray<SearchRange>;
}

export class ProjectHistorySearch extends Context.Service<
  ProjectHistorySearch,
  {
    readonly search: (
      input: ProjectHistoryQuery,
    ) => Effect.Effect<ReadonlyArray<ProjectHistoryHit>, ProjectHistorySearchError>;
  }
>()("t3/orchestration-v2/ProjectHistorySearch") {}

const MAX_CANDIDATES = 500;
const hanWords = new Intl.Segmenter("zh", { granularity: "word" });

function splitHan(run: string) {
  if (run.length < 4) return run;
  const words = Array.from(hanWords.segment(run), ({ segment }) => segment);
  // A single character has no posting. Keep terms containing one searchable as a phrase.
  return words.every(isCjkWord) ? words.join(" ") : run;
}

function prepareQuery(raw: string) {
  if (raw.length > 512 || raw.includes("\0") || !/[\p{L}\p{N}]/u.test(raw)) return null;
  // Keep code identifiers intact, but let "SQLite回填" find "回填 SQLite".
  const exact = messageSearchTokens(raw).exact;
  const query = exact
    ? raw
    : raw
        .replace(/[，。！？、：；]/gu, " ")
        .replace(/\p{Script=Han}+/gu, (run) => " " + splitHan(run) + " ")
        .trim();
  const { long, short, words } = messageSearchTokens(query);
  if (long.length === 0 || words.length > 32) return null;
  const trigrams = long.filter((word) => Array.from(word).length >= 3);
  const pairs = long.filter((word) => word.length === 2 && isCjkWord(word));
  const indexed = trigrams.length > 0 ? trigrams : pairs;
  const match = [...new Set(indexed)]
    .map((word) => '"' + word.replaceAll('"', '""') + '"')
    .join(" AND ");
  return {
    query,
    words,
    separateAcronyms: !exact && words.some((word) => /^[a-z0-9]{1,3}$/i.test(word)),
    match,
    index: trigrams.length > 0 ? historySearchIndexes[0] : historySearchIndexes[1],
    filters: [...short, ...long.filter((word) => !indexed.includes(word))],
  };
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const read = Effect.fn("ProjectHistorySearch.read")(
    function* (
      { projectId, scope = "project" }: ProjectHistoryQuery,
      { words, match, index, filters }: NonNullable<ReturnType<typeof prepareQuery>>,
    ) {
      const project = yield* sql`
        SELECT 1 FROM projection_projects WHERE project_id = ${projectId} AND deleted_at IS NULL
      `;
      if (!project.length) return [];
      const rows: Array<typeof Candidate.Type> = [];
      const includesEvery = (
        field: "messages.folded" | "t.title" | "text",
        terms: ReadonlyArray<string>,
      ) => {
        if (terms.length === 0) return sql`1`;
        const text = sql.literal(field);
        if (terms.every(isCjkWord)) {
          return sql.and(terms.map((term) => sql`instr(${text}, ${term}) > 0`));
        }
        // SQLite lower() only handles ASCII. Keep that fast path for ASCII rows.
        // Split long patterns so expanded Latin classes stay below SQLite's 50 KB GLOB limit.
        const patterns = terms.flatMap((term) => term.match(/.{1,240}/gu) ?? []);
        return sql`CASE WHEN length(${text}) = length(CAST(${text} AS BLOB))
          THEN ${sql.and(terms.map((term) => sql`instr(lower(${text}), ${foldWords(term)}) > 0`))}
          ELSE ${sql.and(patterns.map((part) => sql`${text} GLOB ${accentInsensitiveGlob(part)}`))}
        END`;
      };
      if (scope !== "memories") {
        const coordinator = sql`
          AND CASE WHEN json_valid(payload_json) THEN
            payload_json->>'$.lineage.parentThreadId' IS NULL
            AND payload_json->>'$.delegatedFrom' IS NULL
            AND (trim(title) LIKE '[coordinator]%' OR provider_instance_id LIKE '%coordinator%'
              OR payload_json->>'$.modelSelection.instanceId' LIKE '%coordinator%'
              OR thread_id IN (
                SELECT thread_id FROM coordinator_rolling_summaries WHERE project_id = ${projectId}
              ))
          END
        `;
        const threads = sql`
          SELECT thread_id, title, archived_at, updated_at
          FROM orchestration_v2_projection_threads AS threads
          WHERE project_id = ${projectId} AND ${historyThreadCondition(sql, "threads")}
            ${scope === "coordinator" ? coordinator : sql``}
        `;
        const tables = yield* sql`
          SELECT 1 FROM sqlite_master WHERE name IN (${index.table}, ${index.primary})
        `;
        const indexed = tables.length === 2 && match.length > 0;
        const postings = (table: string) => sql`
          SELECT rowid AS id, rank FROM ${sql(table)} WHERE ${sql(table)} MATCH ${match}
        `;
        const source = indexed
          ? sql`(
              ${postings(index.primary)} UNION ALL ${postings(index.table)}
            ) AS hits CROSS JOIN project_history_messages AS messages ON messages.message_rowid = hits.id`
          : sql`project_history_messages AS messages`;
        // Referencing t inside CASE defers the text and run checks until SQLite
        // has rejected other projects. All filters must precede the candidate cap.
        const messages = yield* sql`
          WITH eligible AS (${threads})
          SELECT json_object('source', messages.source, 'messageId', messages.message_id,
            'threadId', t.thread_id, 'archivedAt', t.archived_at) AS origin,
            t.title, messages.text, messages.created_at AS timestamp, ${indexed ? sql`hits.rank` : sql`0`} AS rank
          FROM ${source}
          JOIN eligible AS t ON t.thread_id = messages.thread_id
          WHERE CASE WHEN t.thread_id IS NOT NULL
            AND ${includesEvery("messages.folded", indexed ? filters : words)}
            AND ${reachableMessageCondition(sql)}
            THEN 1 ELSE 0 END
          ORDER BY rank, timestamp DESC, messages.message_id
          LIMIT ${MAX_CANDIDATES}
        `.pipe(Effect.flatMap(decodeCandidates));
        const titles = yield* sql`
          SELECT json_object('source', 'title', 'threadId', t.thread_id, 'archivedAt', t.archived_at) AS origin,
            t.title, t.title AS text, t.updated_at AS timestamp, 0 AS rank
          FROM (${threads}) AS t WHERE ${includesEvery("t.title", words)}
          ORDER BY timestamp DESC, t.thread_id LIMIT ${MAX_CANDIDATES}
        `.pipe(Effect.flatMap(decodeCandidates));
        rows.push(...messages, ...titles);
      }
      if (scope === "project" || scope === "memories") {
        const references = yield* sql`
          SELECT * FROM (
            SELECT json_object('source', 'memory', 'memoryId', id) AS origin,
              title, title || char(10) || content AS text, updated_at AS timestamp, 0 AS rank
            FROM project_memories WHERE project_id = ${projectId} AND status = 'active' AND archived_at IS NULL
            UNION ALL
            SELECT json_object('source', 'library', 'itemId', id),
              title, title || char(10) || COALESCE(summary, ''), updated_at, 0
            FROM project_library_items WHERE project_id = ${projectId} AND archived_at IS NULL
          ) WHERE ${includesEvery("text", words)}
          ORDER BY timestamp DESC, origin LIMIT ${MAX_CANDIDATES}
        `.pipe(Effect.flatMap(decodeCandidates));
        rows.push(...references);
      }
      return rows;
    },
    sql.withTransaction,
    NodeSqliteClient.readOnly,
    Effect.mapError(
      (cause) =>
        new ProjectHistorySearchError({
          operation: Schema.isSchemaError(cause) ? "decode" : "query",
          cause,
        }),
    ),
  );

  const search = Effect.fn("ProjectHistorySearch.search")(function* (input: ProjectHistoryQuery) {
    const prepared = prepareQuery(input.query);
    const limit = Math.min(input.limit ?? 10, 50);
    if (!prepared || !Number.isInteger(limit) || limit <= 0) return [];
    const candidates = yield* read(input, prepared);
    const match = messageMatcher(prepared.query);
    const ranked = candidates.flatMap(({ text, ...row }) => {
      const plain = withoutWebhookUrlToken(plainSearchText(text));
      // The palette matcher requires short words to start at a boundary, e.g. MCP in 使用MCP.
      const readable = prepared.separateAcronyms
        ? plain.replace(/(?<=\p{Script=Han})(?=[a-z0-9])/giu, " ")
        : plain;
      const found = match(readable);
      return found ? [{ ...row, readable, ...found }] : [];
    });
    ranked.sort(
      (a, b) => b.quality - a.quality || a.rank - b.rank || b.timestamp.localeCompare(a.timestamp),
    );
    return ranked.slice(0, limit).map(({ origin, title, timestamp, readable, offset }) => {
      const snippet = buildSearchSnippet(readable, offset);
      return {
        projectId: input.projectId,
        origin,
        title: withoutWebhookUrlToken(title),
        timestamp,
        snippet,
        highlights: findSearchTokenRanges(snippet, prepared.query),
      };
    });
  });
  return ProjectHistorySearch.of({ search });
});

export const layer = Layer.effect(ProjectHistorySearch, make);
