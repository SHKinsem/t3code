import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(coordinator_rolling_summaries)
  `;
  if (!columns.some((column) => column.name === "active_queue_json")) {
    yield* sql`
      ALTER TABLE coordinator_rolling_summaries
      ADD COLUMN active_queue_json TEXT NOT NULL DEFAULT '[]'
    `;
  }
});
