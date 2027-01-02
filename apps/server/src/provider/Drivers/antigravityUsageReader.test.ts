import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scheduler from "effect/Scheduler";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";

import { parseRateTable, priceUsageWithCacheSavings } from "../../usage/usagePricing.ts";

import {
  ANTIGRAVITY_CACHE_FILE_NAME,
  decodeAntigravityUsageCache,
  encodeAntigravityUsageCache,
  makeAntigravityUsageCache,
  readAntigravityUsage,
  readAntigravityUsageFromCache,
} from "./antigravityUsageReader.ts";
import * as AntigravityUsage from "./AntigravityUsage.ts";

const openDatabase = Effect.fn("openDatabase")(function* (filename: string) {
  const context = yield* Layer.build(NodeSqliteClient.layer({ filename }));
  const sql = Context.get(context, SqlClient.SqlClient);
  return {
    exec: (statement: string) => sql.unsafe(statement),
    run: (statement: string, params: ReadonlyArray<unknown>) => sql.unsafe(statement, params),
  };
});

const seedDatabase = <E>(
  filename: string,
  seed: (db: Effect.Success<ReturnType<typeof openDatabase>>) => Effect.Effect<void, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* seed(yield* openDatabase(filename));
    }),
  );

const tempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
});

function protoNumber(field: number, value: number): number[] {
  const varint = (number: number) => {
    const bytes: number[] = [];
    do {
      const byte = number % 128;
      number = Math.floor(number / 128);
      bytes.push(byte + (number > 0 ? 128 : 0));
    } while (number > 0);
    return bytes;
  };
  return [...varint(field * 8), ...varint(value)];
}

function protoBytes(field: number, bytes: readonly number[]): number[] {
  const encoded = protoNumber(field, bytes.length);
  encoded[0] = encoded[0]! + 2;
  return [...encoded, ...bytes];
}

function protoText(field: number, value: string): number[] {
  return protoBytes(field, [...Buffer.from(value)]);
}

const TABLES =
  "CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, metadata BLOB)";

const createTables = (db: Effect.Success<ReturnType<typeof openDatabase>>) =>
  Effect.forEach(TABLES.split("; "), db.exec, { discard: true });

const countResolutions = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  let count = 0;
  const tracer = Tracer.make({
    span: (options) => {
      if (options.name === "readAntigravityUsage.resolveCandidates") count += 1;
      return new Tracer.NativeSpan(options);
    },
  });
  return effect.pipe(
    Effect.withTracer(tracer),
    Effect.map((result) => ({ result, resolutions: count })),
  );
};

const records = (result: Pick<Effect.Success<ReturnType<typeof readAntigravityUsage>>, "files">) =>
  result.files.flatMap((file) => file.records);

describe("readAntigravityUsage", () => {
  it.effect(
    "deduplicates Antigravity generation and step usage while preserving retry model and token buckets",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const stamp = protoNumber(1, 1780000000);
        const usage = [
          ...protoNumber(2, 100),
          ...protoNumber(3, 40),
          ...protoNumber(4, 5),
          ...protoNumber(5, 20),
          ...protoNumber(9, 10),
          ...protoText(11, "response-1"),
        ];
        const retry = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 12),
          ...protoNumber(3, 3),
          ...protoText(11, "retry-1"),
        ];
        const generation = protoBytes(1, [
          ...protoBytes(4, usage),
          ...protoText(19, "Gemini 3 Pro"),
          ...protoBytes(9, protoBytes(4, stamp)),
        ]);
        const step = [
          ...protoBytes(9, usage),
          ...protoBytes(8, stamp),
          ...protoBytes(28, protoBytes(2, retry)),
        ];
        yield* seedDatabase(path.join(dir, "session-1.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(generation),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [0, new Uint8Array(step)]);
          }),
        );
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, []);
        const read = records(result);
        assert.strictEqual(read.length, 2);
        const main = read.find((record) => record.model === "gemini-3-pro");
        assert.isDefined(main);
        assert.strictEqual(main?.timestampMs, 1780000000000);
        assert.strictEqual(main?.sessionId, "session-1");
        assert.deepStrictEqual(main?.totals, {
          uncachedInputTokens: 100,
          cachedInputTokens: 20,
          cacheCreationTokens: 5,
          outputTokens: 40,
          reasoningTokens: 10,
        });
        assert.strictEqual(
          read.find((record) => record.model === "claude-opus-4-6")?.totals.uncachedInputTokens,
          12,
        );
        assert.deepStrictEqual(records(yield* readAntigravityUsage(dir, 1780000000001)), []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the matching Antigravity generation model for each model-less step", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "model-switch.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, name] of ["Gemini 3 Pro", "Claude Opus 4.6"].entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(1, protoText(19, name))),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(9, protoNumber(2, 10 + idx))),
            ]);
          }
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => record.model),
        ["gemini-3-pro", "claude-opus-4-6"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prices Antigravity effort and routing variants at their base model", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "variants.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(1, protoText(19, "Gemini 3.7 Flash Control"))),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(9, protoNumber(2, 10))),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            1,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1319), ...protoNumber(2, 11)])),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            2,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1132), ...protoNumber(2, 12)])),
          ]);
          // A model-less step that only learns its model by merging with a named generation.
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            5,
            new Uint8Array(protoBytes(9, [...protoNumber(2, 100), ...protoText(11, "response")])),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            3,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "Gemini 3.8 Flash High"),
                ...protoBytes(4, [...protoNumber(2, 100), ...protoText(11, "response")]),
              ]),
            ),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            4,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "gemini-4-neon-h"),
                ...protoBytes(4, [...protoNumber(2, 20), ...protoText(11, "response-h")]),
              ]),
            ),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => [record.model, record.rateModel]),
        [
          ["gemini-3.7-flash-control", "gemini-3.7-flash"],
          ["gemini-3.8-flash-medium", "gemini-3.8-flash"],
          ["gemini-3.5-flash-high", "gemini-3.5-flash"],
          ["gemini-3.8-flash-high", "gemini-3.8-flash"],
          ["gemini-4-neon-h", "gemini-4-neon"],
        ],
      );
      const table = parseRateTable({
        "gemini-3.7-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        "gemini-3.8-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        "gemini-3.5-flash": { input_cost_per_token: 0.5e-6, output_cost_per_token: 3e-6 },
        "gemini-4-neon": { input_cost_per_token: 2e-6, output_cost_per_token: 12e-6 },
      });
      const priced = records(result).map((record) => priceUsageWithCacheSavings(table, record));
      assert.deepStrictEqual(
        priced.map(({ costSource }) => costSource),
        Array(5).fill("modelPriced"),
      );
      for (const [index, expected] of [7.5e-6, 8.25e-6, 6e-6, 75e-6, 40e-6].entries()) {
        assert.closeTo(priced[index]!.costUsd, expected, 1e-12);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "prices Antigravity Gemini -b/-s variants and their unnamed model id at the base rate",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        yield* seedDatabase(path.join(dir, "neon-variants.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            for (const [idx, name] of [
              "gemini-4-neon",
              "gemini-4-neon-b",
              "gemini-4-neon-s",
            ].entries()) {
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                idx,
                new Uint8Array(
                  protoBytes(1, [
                    ...protoText(19, name),
                    ...protoNumber(3, 1532),
                    ...protoBytes(4, [...protoNumber(2, 10), ...protoText(11, `named-${idx}`)]),
                  ]),
                ),
              ]);
            }
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              5,
              new Uint8Array(
                protoBytes(9, [
                  ...protoNumber(1, 1532),
                  ...protoNumber(2, 10),
                  ...protoText(11, "unnamed"),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              6,
              new Uint8Array(
                protoBytes(9, [
                  ...protoNumber(1, 1535),
                  ...protoNumber(2, 15),
                  ...protoText(11, "unnamed-1535"),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              7,
              new Uint8Array(
                protoBytes(9, [
                  ...protoNumber(1, 1556),
                  ...protoNumber(2, 12),
                  ...protoText(11, "unnamed-1556"),
                ]),
              ),
            ]);
          }),
        );
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, []);
        assert.deepStrictEqual(
          records(result).map((record) => record.rateModel ?? record.model),
          [
            "gemini-4-neon",
            "gemini-4-neon",
            "gemini-4-helium",
            "gemini-4-neon",
            "gemini-4-neon",
            "gemini-4-neon",
          ],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reads Antigravity step-only stores, skips index files and reports malformed databases",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        // agy 1.5.x keeps this index beside its conversations; it is not a conversation store.
        yield* seedDatabase(path.join(dir, "conversation_summaries.db"), (db) =>
          db.exec(
            "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER)",
          ),
        );
        yield* seedDatabase(path.join(dir, "steps.db"), (db) =>
          Effect.gen(function* () {
            yield* db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            const usage = [...protoNumber(1, 246), ...protoNumber(2, 10), ...protoNumber(3, 5)];
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, usage),
                ...protoBytes(8, protoNumber(1, 1780000000)),
              ]),
            ]);
          }),
        );
        yield* fileSystem.writeFileString(path.join(dir, "broken.db"), "not a sqlite database");
        // Integer 1 must stay rejected as non-blob rather than colliding with the oversized sentinel.
        yield* seedDatabase(path.join(dir, "non-blob.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, 1]);
          }),
        );
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, [
          path.join(dir, "broken.db"),
          path.join(dir, "non-blob.db"),
        ]);
        assert.strictEqual(records(result)[0]?.model, "gemini-2.5-pro");
        assert.strictEqual(records(result)[0]?.totals.outputTokens, 5);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "persists and reloads the Antigravity usage cache and serves fromMemory reads without disk I/O",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.realPath(yield* tempDir);
        const stamp1 = [...protoNumber(1, 1780000000), ...protoNumber(2, 0)];
        const stamp2 = [...protoNumber(1, 1780500000), ...protoNumber(2, 0)];
        const usage1 = [...protoNumber(1, 1026), ...protoNumber(2, 50), ...protoText(11, "r-1")];
        const usage2 = [...protoNumber(1, 1026), ...protoNumber(2, 80), ...protoText(11, "r-2")];
        yield* seedDatabase(path.join(dir, "cached-session.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, usage1),
                  ...protoText(19, "Claude Opus 4.6"),
                  ...protoBytes(9, protoBytes(4, stamp1)),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, usage2), ...protoBytes(8, stamp2)]),
            ]);
          }),
        );
        yield* seedDatabase(path.join(dir, "empty-session.db"), (db) => createTables(db));

        // Equal-quality cross-file dedupe across nested dir `a/nested.db` vs sibling `a-db.db`:
        // disk walk visits `a/nested.db` before `a-db.db`, and cache reload must assign the same owner.
        const nestedDir = path.join(dir, "a");
        yield* fs.makeDirectory(nestedDir);
        const sharedUsageNested = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 30),
          ...protoText(11, "r-shared"),
        ];
        const sharedUsageSibling = [
          ...protoNumber(1, 246),
          ...protoNumber(2, 30),
          ...protoText(11, "r-shared"),
        ];
        yield* seedDatabase(path.join(nestedDir, "nested.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, sharedUsageNested), ...protoBytes(8, stamp1)]),
            ]);
          }),
        );
        yield* seedDatabase(path.join(dir, "a-db.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, sharedUsageSibling), ...protoBytes(8, stamp1)]),
            ]);
          }),
        );

        const firstCache = makeAntigravityUsageCache();
        const first = yield* readAntigravityUsage(dir, 0, firstCache);
        assert.isTrue(firstCache.dirty);
        assert.strictEqual(records(first).length, 3);
        const diskShared = records(first).find(
          (record) => record.dedupeKey === "antigravity:11:r-shared",
        );
        assert.strictEqual(diskShared?.sessionId, "nested");
        assert.strictEqual(diskShared?.model, "claude-opus-4-6");

        const reloadCache = (source: ReturnType<typeof makeAntigravityUsageCache>) => {
          const next = makeAntigravityUsageCache();
          for (const [canonical, entry] of decodeAntigravityUsageCache(
            JSON.parse(encodeAntigravityUsageCache(source)),
          )) {
            next.databases.set(canonical, entry);
          }
          return next;
        };

        const encodedPayload = JSON.parse(encodeAntigravityUsageCache(firstCache)) as {
          readonly databases: Record<string, { readonly c?: unknown[][] }>;
        };
        const reloadedCache = reloadCache(firstCache);

        const { result: fromMemoryFull, resolutions: provisionalFirst } = yield* countResolutions(
          readAntigravityUsageFromCache([dir], 0, reloadedCache),
        );
        assert.strictEqual(provisionalFirst, 1);
        assert.strictEqual(reloadedCache.resolved, undefined);
        assert.strictEqual(reloadedCache.lastScannedAtMs, 0);
        const cachedShared = records(fromMemoryFull).find(
          (record) => record.dedupeKey === "antigravity:11:r-shared",
        );
        assert.strictEqual(cachedShared?.sessionId, diskShared?.sessionId);
        assert.strictEqual(cachedShared?.model, diskShared?.model);
        assert.deepStrictEqual(
          records(fromMemoryFull).map((record) => [
            record.dedupeKey,
            record.totals.uncachedInputTokens,
          ]),
          [
            ["antigravity:11:r-shared", 30],
            ["antigravity:11:r-2", 80],
            ["antigravity:11:r-1", 50],
          ],
        );

        // Negative token counts in persisted cache entries are rejected rather than reused.
        const corruptedKey = path.join(dir, "cached-session.db");
        const corruptedRow = [...(encodedPayload.databases[corruptedKey]?.c?.[0] ?? [])];
        corruptedRow[3] = -50;
        const corruptedDecoded = decodeAntigravityUsageCache({
          ...encodedPayload,
          databases: {
            ...encodedPayload.databases,
            [corruptedKey]: { ...encodedPayload.databases[corruptedKey], c: [corruptedRow] },
          },
        });
        assert.isFalse(corruptedDecoded.has(corruptedKey));

        // Version 2 caches hold model-id maps learned before gemini-*-b priced at its base model.
        const staleModels = {
          ...encodedPayload.databases[corruptedKey],
          m: [[1532, null]],
        };
        assert.strictEqual(
          decodeAntigravityUsageCache({
            ...encodedPayload,
            version: 2,
            databases: { ...encodedPayload.databases, [corruptedKey]: staleModels },
          }).size,
          0,
        );

        const { result: fromMemoryWindowed, resolutions: provisionalSecond } =
          yield* countResolutions(
            readAntigravityUsageFromCache([dir], 1780400000000, reloadedCache),
          );
        assert.strictEqual(provisionalSecond, 0);
        assert.deepStrictEqual(
          records(fromMemoryWindowed).map((record) => record.dedupeKey),
          ["antigravity:11:r-2"],
        );

        // Provisional reads never publish a snapshot; the unchanged exact follow-up reuses their resolution.
        assert.strictEqual(reloadedCache.resolved, undefined);
        const { result: second, resolutions: exactFollowup } = yield* countResolutions(
          readAntigravityUsage(dir, 0, reloadedCache),
        );
        assert.strictEqual(exactFollowup, 0);
        assert.strictEqual(reloadedCache.provisional, undefined);
        assert.isFalse(reloadedCache.dirty);
        assert.deepStrictEqual(second.files, first.files);

        // Symlinked root alias reuses provisional records while reporting the alias root and paths.
        const aliasParent = yield* tempDir;
        const aliasDir = path.join(aliasParent, "alias-root");
        yield* fs.symlink(dir, aliasDir);
        const aliasCache = reloadCache(firstCache);
        yield* readAntigravityUsageFromCache([dir], 0, aliasCache);
        const { result: aliasExact, resolutions: aliasResolutions } = yield* countResolutions(
          readAntigravityUsage(aliasDir, 0, aliasCache),
        );
        assert.strictEqual(aliasResolutions, 0);
        assert.strictEqual(aliasCache.provisional, undefined);
        assert.deepStrictEqual(aliasExact.files, (yield* readAntigravityUsage(aliasDir, 0)).files);

        // Creating or removing an empty configured root updates cache.resolved.existingDirs on hit.
        const emptyRoot = path.join(dir, "extra-root");
        const missingExtra = yield* readAntigravityUsage([dir, emptyRoot], 0, reloadedCache);
        assert.deepStrictEqual([...missingExtra.existingDirs], [dir]);
        yield* fs.makeDirectory(emptyRoot);
        const withExtra = yield* readAntigravityUsage([dir, emptyRoot], 0, reloadedCache);
        assert.deepStrictEqual([...withExtra.existingDirs], [dir, emptyRoot]);
        assert.deepStrictEqual([...(reloadedCache.resolved?.existingDirs ?? [])], [dir, emptyRoot]);
        const cachedWithExtra = yield* readAntigravityUsageFromCache(
          [dir, emptyRoot],
          0,
          reloadedCache,
        );
        assert.deepStrictEqual([...cachedWithExtra.existingDirs], [dir, emptyRoot]);

        // Corrupting a previously cached database evicts its stale entry from cache.databases.
        yield* fs.writeFileString(path.join(dir, "cached-session.db"), "corrupted");
        const afterCorrupt = yield* readAntigravityUsage([dir, emptyRoot], 0, reloadedCache);
        assert.include(afterCorrupt.errors, path.join(dir, "cached-session.db"));
        assert.isFalse(reloadedCache.databases.has(path.join(dir, "cached-session.db")));

        // A database removed past retention between the provisional and exact reads forces a fresh resolution.
        const removedCache = reloadCache(reloadedCache);
        yield* readAntigravityUsageFromCache([dir, emptyRoot], 0, removedCache);
        yield* fs.remove(path.join(nestedDir, "nested.db"));
        const afterRemoval = yield* countResolutions(
          readAntigravityUsage(
            [dir, emptyRoot],
            1780400000000,
            removedCache,
            Number.MAX_SAFE_INTEGER,
          ),
        );
        assert.strictEqual(afterRemoval.resolutions, 1);
        assert.deepStrictEqual(
          afterRemoval.result.files,
          (yield* readAntigravityUsage([dir, emptyRoot], 1780400000000)).files,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "streams metadata in bounded turns with oversized blobs, nulls, reversed idx and mid-scan interruption",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const padding = protoBytes(2, Array(200 * 1024).fill(7));
        const usage = (key: string, tokens: number) =>
          protoBytes(4, [...protoNumber(2, tokens), ...protoText(11, key)]);
        const generation = (idx: number, key: string, large: boolean) =>
          new Uint8Array([...protoBytes(1, usage(key, 1000 + idx)), ...(large ? padding : [])]);
        const step = (idx: number, large: boolean) =>
          new Uint8Array([
            ...protoBytes(9, [...protoNumber(2, 10 + idx), ...protoText(11, `s-${idx}`)]),
            ...(large ? padding : []),
          ]);
        yield* seedDatabase(path.join(dir, "large.db"), (db) =>
          Effect.gen(function* () {
            yield* db.exec("PRAGMA journal_mode=WAL");
            yield* createTables(db);
            // Reverse insertion order with two consecutive oversized blobs.
            for (const [position, idx] of Array.from(
              { length: 500 },
              (_, i) => 499 - i,
            ).entries()) {
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                idx,
                generation(idx, `g-${idx}`, position === 40 || position === 41),
              ]);
            }
            for (let idx = 0; idx < 20; idx += 1) {
              yield* db.run("INSERT INTO steps VALUES (?, ?)", [
                idx === 8 ? null : idx,
                idx >= 5 && idx <= 12 ? null : step(idx, idx === 15 || idx === 16),
              ]);
            }
            // Null steps still count toward the row limit even though they consume no blob bytes.
            yield* db.exec(`
              WITH RECURSIVE padding(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM padding WHERE i < 1800)
              INSERT INTO steps SELECT i+20, NULL FROM padding
            `);
          }),
        );
        // Interrupt mid-scan at the first yield and verify the scan stops cleanly without blocking subsequent reads.
        const yielded = yield* Deferred.make<void>();
        const interruptScheduler = new Scheduler.MixedScheduler("async", (task) => {
          Deferred.doneUnsafe(yielded, Effect.void);
          const timer = setImmediate(task);
          return () => clearImmediate(timer);
        });
        const fiber = yield* readAntigravityUsage(dir, 0).pipe(
          Effect.provideService(Scheduler.Scheduler, interruptScheduler),
          Effect.forkChild,
        );
        yield* Deferred.await(yielded);
        yield* Fiber.interrupt(fiber);
        assert.isTrue((yield* Fiber.await(fiber))._tag === "Failure");

        let turns = 0;
        const scheduler = new Scheduler.MixedScheduler("async", (task) => {
          turns += 1;
          const timer = setImmediate(task);
          return () => clearImmediate(timer);
        });
        const result = yield* readAntigravityUsage(dir, 0).pipe(
          Effect.provideService(Scheduler.Scheduler, scheduler),
        );
        assert.deepStrictEqual(result.errors, []);
        const steps = Array.from({ length: 20 }, (_, idx) => idx).filter(
          (idx) => idx < 5 || idx > 12,
        );
        const generations = Array.from({ length: 500 }, (_, idx) => `g-${idx}`);
        assert.deepStrictEqual(
          records(result).map((record) => record.dedupeKey),
          [
            ...steps.map((idx) => `antigravity:11:s-${idx}`),
            ...generations.map((key) => `antigravity:11:${key}`),
          ],
        );
        assert.strictEqual(records(result)[0]?.totals.uncachedInputTokens, 10);
        // Expect 24 yields. Removing either row cap loses seven, and yielding per row adds hundreds.
        assert.isAtLeast(turns, 22);
        assert.isBelow(turns, 32);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("an empty WAL left by the reader's own read-only open keeps the cache valid", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      const file = path.join(dir, "wal-session.db");
      yield* seedDatabase(file, (db) =>
        Effect.gen(function* () {
          yield* db.exec("PRAGMA journal_mode=WAL");
          yield* createTables(db);
        }),
      );
      assert.isFalse(yield* fs.exists(`${file}-wal`));

      const cache = makeAntigravityUsageCache();
      yield* readAntigravityUsage(dir, 0, cache);
      assert.strictEqual((yield* fs.stat(`${file}-wal`)).size, 0n);

      cache.dirty = false;
      yield* readAntigravityUsage(dir, 0, cache);
      assert.isFalse(cache.dirty);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a deleted database's cached usage in later reads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.realPath(yield* tempDir);
      const file = path.join(dir, "deleted-session.db");
      const stamp = protoNumber(1, 1780000000);
      const usage = [...protoNumber(2, 100), ...protoNumber(3, 40), ...protoText(11, "response-1")];
      const generation = protoBytes(1, [
        ...protoBytes(4, usage),
        ...protoText(19, "Gemini 3 Pro"),
        ...protoBytes(9, protoBytes(4, stamp)),
      ]);
      yield* seedDatabase(file, (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, new Uint8Array(generation)]);
        }),
      );

      const cache = makeAntigravityUsageCache();
      const before = records(yield* readAntigravityUsage(dir, 0, cache));
      assert.strictEqual(before.length, 1);

      yield* fs.remove(file);
      const after = yield* readAntigravityUsage(dir, 0, cache);
      assert.deepStrictEqual(after.errors, []);
      assert.deepStrictEqual(records(after), before);
      const reloaded = makeAntigravityUsageCache();
      for (const [canonical, entry] of decodeAntigravityUsageCache(
        JSON.parse(encodeAntigravityUsageCache(cache)),
      )) {
        reloaded.databases.set(canonical, entry);
      }
      assert.deepStrictEqual(
        records(yield* readAntigravityUsageFromCache([dir], 0, reloaded)),
        before,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "collapses duplicate step and gen_metadata rows per database before writing cache entries",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.realPath(yield* tempDir);
        const file = path.join(dir, "dedupe-cache.db");
        const stamp = protoNumber(1, 1780000000);
        const usage = [
          ...protoNumber(2, 100),
          ...protoNumber(3, 40),
          ...protoNumber(5, 20),
          ...protoText(11, "shared-response-1"),
        ];
        const generation = protoBytes(1, [
          ...protoBytes(4, usage),
          ...protoText(19, "Gemini 3 Pro"),
          ...protoBytes(9, protoBytes(4, stamp)),
        ]);
        const step = [...protoBytes(9, usage), ...protoBytes(8, stamp)];
        yield* seedDatabase(file, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            // Simulate Antigravity emitting duplicate gen_metadata rows plus matching step row.
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(generation),
            ]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              1,
              new Uint8Array(generation),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [0, new Uint8Array(step)]);
          }),
        );

        const cache = makeAntigravityUsageCache();
        const result = yield* readAntigravityUsage(dir, 0, cache);
        assert.strictEqual(records(result).length, 1);

        const encoded = JSON.parse(encodeAntigravityUsageCache(cache)) as {
          readonly version: number;
          readonly databases: Record<string, { readonly c?: unknown[][] }>;
        };
        assert.strictEqual(encoded.version, 5);
        assert.strictEqual(encoded.databases[file]?.c?.length, 1);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "migrates v3 cache to v4 without losing deleted retention-window databases while rescanning live databases",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.realPath(yield* tempDir);
        const liveFile = path.join(dir, "live-session.db");
        const deletedRetainedFile = path.join(dir, "deleted-retained.db");
        const deletedExpiredFile = path.join(dir, "deleted-expired.db");

        const retainedTimestampMs = 1_785_000_000_000;
        const expiredTimestampMs = 1_700_000_000_000;
        const retentionCutoffMs = 1_780_000_000_000;

        // Seed live DB with fresh disk usage that differs from stale v3 cached numbers.
        const liveStamp = protoNumber(1, Math.floor(retainedTimestampMs / 1000));
        const liveUsage = [
          ...protoNumber(2, 777),
          ...protoNumber(3, 88),
          ...protoNumber(5, 11),
          ...protoText(11, "live-fresh-req"),
        ];
        const liveGen = protoBytes(1, [
          ...protoBytes(4, liveUsage),
          ...protoText(19, "Gemini 3 Pro"),
          ...protoBytes(9, protoBytes(4, liveStamp)),
        ]);
        yield* seedDatabase(liveFile, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, new Uint8Array(liveGen)]);
          }),
        );

        // Capture live DB's exact on-disk fingerprint via an initial v4 scan so the v3 payload
        // shares the exact same fingerprint (proving v3 forces a disk rescan anyway).
        const probeCache = makeAntigravityUsageCache();
        yield* readAntigravityUsage(dir, 0, probeCache, retentionCutoffMs);
        const liveFingerprint = probeCache.databases.get(liveFile)?.fingerprint;
        assert.isDefined(liveFingerprint);

        // Construct a legacy v3 cache document containing:
        // 1. Live DB with matching fingerprint but stale v3 token count (111 instead of 777)
        // 2. Deleted DB inside retention window with duplicate step+gen candidates for same request
        // 3. Deleted DB older than retention cutoff (must be pruned)
        const v3Document = {
          version: 3,
          strings: ["gemini-3-pro", "live-session", "deleted-retained", "deleted-expired"],
          databases: {
            [liveFile]: {
              f: liveFingerprint!,
              m: [[1016, 0]],
              c: [
                [
                  retainedTimestampMs,
                  0,
                  1,
                  111,
                  0,
                  0,
                  10,
                  0,
                  "antigravity:11:stale-live",
                  1016,
                  4,
                  2,
                  ["antigravity:11:stale-live"],
                ],
              ],
            },
            [deletedRetainedFile]: {
              f: "100:100:100/-",
              m: [[1016, 0]],
              c: [
                [
                  retainedTimestampMs,
                  0,
                  2,
                  500,
                  200,
                  0,
                  50,
                  10,
                  "antigravity:11:deleted-req-1",
                  1016,
                  4,
                  2,
                  ["antigravity:11:deleted-req-1"],
                ],
                // Duplicate candidate in v3 cache for the same request must collapse on migration.
                [
                  retainedTimestampMs,
                  0,
                  2,
                  500,
                  200,
                  0,
                  50,
                  10,
                  "antigravity:11:deleted-req-1",
                  1016,
                  4,
                  2,
                  ["antigravity:11:deleted-req-1", "antigravity:12:deleted-alt-1"],
                ],
              ],
            },
            [deletedExpiredFile]: {
              f: "100:100:100/-",
              m: [[1016, 0]],
              c: [
                [
                  expiredTimestampMs,
                  0,
                  3,
                  999,
                  0,
                  0,
                  10,
                  0,
                  "antigravity:11:expired-req",
                  1016,
                  4,
                  2,
                  ["antigravity:11:expired-req"],
                ],
              ],
            },
          },
        };

        const decoded = decodeAntigravityUsageCache(v3Document);
        assert.strictEqual(decoded.size, 3);
        assert.isTrue(decoded.get(liveFile)?.needsRescan);
        assert.isTrue(decoded.get(deletedRetainedFile)?.needsRescan);
        // Duplicate candidate in deleted v3 DB is already deduplicated on decode.
        assert.strictEqual(decoded.get(deletedRetainedFile)?.data?.candidates.length, 1);

        const migratedCache = makeAntigravityUsageCache();
        for (const [key, entry] of decoded) migratedCache.databases.set(key, entry);

        const scanResult = yield* readAntigravityUsage(dir, 0, migratedCache, retentionCutoffMs);
        assert.isTrue(migratedCache.dirty);

        const resultRecords = records(scanResult);
        // Live DB was rescanned from disk (777 tokens, not stale 111), and deleted retention DB survived (500 tokens).
        assert.deepStrictEqual(
          resultRecords
            .map((r) => [r.sessionId, r.dedupeKey, r.totals.uncachedInputTokens])
            .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
          [
            ["deleted-retained", "antigravity:11:deleted-req-1", 500],
            ["live-session", "antigravity:11:live-fresh-req", 777],
          ],
        );
        // Expired deleted DB was pruned; retained deleted DB and live DB are clean v5 entries.
        assert.isFalse(migratedCache.databases.has(deletedExpiredFile));
        assert.isUndefined(migratedCache.databases.get(liveFile)?.needsRescan);
        assert.isUndefined(migratedCache.databases.get(deletedRetainedFile)?.needsRescan);

        const encodedV5 = JSON.parse(encodeAntigravityUsageCache(migratedCache)) as {
          readonly version: number;
          readonly databases: Record<string, { readonly c?: unknown[][] }>;
        };
        assert.strictEqual(encodedV5.version, 5);
        assert.strictEqual(encodedV5.databases[deletedRetainedFile]?.c?.length, 1);
        assert.strictEqual(encodedV5.databases[liveFile]?.c?.length, 1);
        assert.isUndefined(encodedV5.databases[deletedExpiredFile]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "atomically persists migrated v4 cache on disk via AntigravityUsage without losing deleted v3 history",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.realPath(yield* tempDir);
        const dataDir = yield* fs.realPath(yield* tempDir);
        const deletedDb = path.join(dataDir, "deleted-history.db");
        const cachePath = path.join(stateDir, ANTIGRAVITY_CACHE_FILE_NAME);
        const retainedTimestampMs = 1_785_000_000_000;
        const retentionCutoffMs = 1_780_000_000_000;

        yield* fs.writeFileString(
          cachePath,
          JSON.stringify({
            version: 3,
            strings: ["gemini-4-neon", "deleted-history"],
            databases: {
              [deletedDb]: {
                f: "200:200:200/-",
                m: [[1532, 0]],
                c: [
                  [
                    retainedTimestampMs,
                    0,
                    1,
                    42_000,
                    18_000,
                    0,
                    3_000,
                    500,
                    "antigravity:11:deleted-v3-only",
                    1532,
                    4,
                    2,
                    ["antigravity:11:deleted-v3-only"],
                  ],
                ],
              },
            },
          }),
        );

        const hostLayer = Layer.succeed(ProviderHost.ProviderHost, {
          paths: { stateDir },
        } as unknown as ProviderHost.ProviderHost["Service"]);

        const scans = yield* Effect.gen(function* () {
          const usage = yield* AntigravityUsage.AntigravityUsage;
          const result = yield* usage.scan({
            instances: [
              {
                instanceId: ProviderInstanceId.make("antigravity"),
                config: undefined,
                environment: { ANTIGRAVITY_DATA_DIR: dataDir },
                configured: true,
              },
            ],
            unreadInstanceIds: [],
            windowStartMs: 0,
            retentionCutoffMs,
          });
          yield* usage.awaitPersisted;
          return result;
        }).pipe(
          Effect.provide(
            AntigravityUsage.layer.pipe(
              Layer.provide(hostLayer),
              Layer.provide(NodeCrypto.layer),
              Layer.provide(Layer.succeed(HostProcess.HomeDirectory, stateDir)),
            ),
          ),
        );

        const allRecords = scans.flatMap((scan) =>
          (scan.files ?? []).flatMap((file) => file.records),
        );
        assert.strictEqual(allRecords.length, 1);
        assert.strictEqual(allRecords[0]?.dedupeKey, "antigravity:11:deleted-v3-only");
        assert.strictEqual(allRecords[0]?.totals.uncachedInputTokens, 42_000);
        assert.strictEqual(allRecords[0]?.totals.cachedInputTokens, 18_000);

        const persisted = JSON.parse(yield* fs.readFileString(cachePath)) as {
          readonly version: number;
          readonly databases: Record<string, { readonly c?: unknown[][] }>;
        };
        assert.strictEqual(persisted.version, 5);
        assert.strictEqual(persisted.databases[deletedDb]?.c?.length, 1);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a deleted database's usage from an unfolded version 3 cache", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.realPath(yield* tempDir);
      const file = path.join(dir, "deleted-session.db");
      const sharedKeys = ["antigravity:11:a", "antigravity:12:a", "antigravity:7:a"];
      const splitKeys = ["antigravity:11:b"];
      const load = (document: unknown) => {
        const cache = makeAntigravityUsageCache();
        for (const [canonical, entry] of decodeAntigravityUsageCache(document)) {
          cache.databases.set(canonical, entry);
        }
        return cache;
      };
      const cache = load({
        version: 3,
        strings: ["gemini-3-pro", "deleted-session", ""],
        databases: {
          [file]: {
            f: "deleted",
            m: [[9002, 0]],
            c: [
              [5000, 0, 1, 100, 0, 0, 40, 0, sharedKeys[0], 0, 4, 2, sharedKeys],
              [1000, 2, 1, 120, 0, 0, 30, 0, sharedKeys[0], 0, 0, 2, sharedKeys],
              // Only the second model id is known, so folding these rows would lose the model.
              [3000, 2, 1, 50, 0, 0, 0, 0, splitKeys[0], 9001, 0, 2, splitKeys],
              [3000, 2, 1, 50, 0, 0, 0, 0, splitKeys[0], 9002, 0, 2, splitKeys],
            ],
          },
        },
      });
      assert.strictEqual(cache.databases.get(file)?.data?.candidates.length, 3);

      const read = records(yield* readAntigravityUsageFromCache([dir], 0, cache));
      assert.deepStrictEqual(
        read.map(({ dedupeKey, model, timestampMs, totals }) => [
          dedupeKey,
          model,
          timestampMs,
          totals.uncachedInputTokens,
          totals.outputTokens,
        ]),
        [
          ["antigravity:11:a", "gemini-3-pro", 1000, 120, 40],
          ["antigravity:11:b", "gemini-3-pro", 3000, 50, 0],
        ],
      );

      const encoded = JSON.parse(encodeAntigravityUsageCache(cache));
      assert.strictEqual(encoded.version, 5);
      assert.deepStrictEqual(encoded.databases[file].c[0].at(-1), [7, "a"]);
      const reloaded = load(encoded);
      // The in-memory marker requests a rescan of live legacy files and is not persisted in v5.
      const expected = new Map(cache.databases);
      const entry = expected.get(file)!;
      assert.isTrue(entry.needsRescan);
      expected.set(file, { fingerprint: entry.fingerprint, data: entry.data });
      assert.deepStrictEqual(reloaded.databases, expected);

      // A folded row reports its earlier time, but its later raw time still keeps the deleted
      // database, whose model names price the live one.
      yield* seedDatabase(path.join(dir, "live-session.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(
              protoBytes(9, [
                ...protoNumber(1, 9002),
                ...protoNumber(2, 10),
                ...protoText(11, "live"),
              ]),
            ),
          ]);
        }),
      );
      const liveModel = (cutoffMs: number) =>
        readAntigravityUsage(dir, 0, reloaded, cutoffMs).pipe(
          Effect.map(
            (result) =>
              records(result).find(({ dedupeKey }) => dedupeKey === "antigravity:11:live")?.model,
          ),
        );
      assert.strictEqual(yield* liveModel(4000), "gemini-3-pro");
      assert.strictEqual(yield* liveModel(6000), "antigravity-model-9002");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "scans coordinator-worker Antigravity subprofile conversations while respecting unread instances",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.realPath(yield* tempDir);
        const emptyDataDir = yield* fs.realPath(yield* tempDir);
        const { resolveAntigravityInstanceDirectories } = yield* Effect.promise(
          () => import("../antigravityAuthSupport.ts"),
        );
        const allowedId = ProviderInstanceId.make("antigravity");
        const unreadId = ProviderInstanceId.make("antigravity-disabled");
        const allowedProfile = (yield* resolveAntigravityInstanceDirectories(
          stateDir,
          allowedId,
        ).pipe(Effect.provide(NodeCrypto.layer))).profile;
        const unreadProfile = (yield* resolveAntigravityInstanceDirectories(
          stateDir,
          unreadId,
        ).pipe(Effect.provide(NodeCrypto.layer))).profile;
        const allowedWorkerDir = path.join(
          allowedProfile,
          "coordinator-worker",
          "antigravity-acp",
          "conversations",
        );
        const unreadWorkerDir = path.join(
          unreadProfile,
          "coordinator-worker",
          "antigravity-acp",
          "conversations",
        );
        yield* fs.makeDirectory(allowedWorkerDir, { recursive: true });
        yield* fs.makeDirectory(unreadWorkerDir, { recursive: true });

        const stamp = protoNumber(1, 1_786_000_000);
        yield* seedDatabase(path.join(allowedWorkerDir, "worker-allowed.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoText(19, "gemini-4-neon"),
                  ...protoBytes(4, [
                    ...protoNumber(2, 12_000),
                    ...protoNumber(3, 1_500),
                    ...protoNumber(5, 80_000),
                    ...protoText(11, "worker-allowed-req"),
                  ]),
                  ...protoBytes(9, protoBytes(4, stamp)),
                ]),
              ),
            ]);
          }),
        );
        yield* seedDatabase(path.join(unreadWorkerDir, "worker-unread.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoText(19, "gemini-4-neon"),
                  ...protoBytes(4, [
                    ...protoNumber(2, 99_000),
                    ...protoNumber(3, 9_000),
                    ...protoText(11, "worker-unread-req"),
                  ]),
                  ...protoBytes(9, protoBytes(4, stamp)),
                ]),
              ),
            ]);
          }),
        );

        const hostLayer = Layer.succeed(ProviderHost.ProviderHost, {
          paths: { stateDir },
        } as unknown as ProviderHost.ProviderHost["Service"]);

        const scans = yield* Effect.gen(function* () {
          const usage = yield* AntigravityUsage.AntigravityUsage;
          const result = yield* usage.scan({
            instances: [
              {
                instanceId: allowedId,
                config: undefined,
                environment: { ANTIGRAVITY_DATA_DIR: emptyDataDir },
                configured: true,
              },
            ],
            unreadInstanceIds: [unreadId],
            windowStartMs: 0,
            retentionCutoffMs: 0,
          });
          yield* usage.awaitPersisted;
          return result;
        }).pipe(
          Effect.provide(
            AntigravityUsage.layer.pipe(
              Layer.provide(hostLayer),
              Layer.provide(NodeCrypto.layer),
              Layer.provide(Layer.succeed(HostProcess.HomeDirectory, stateDir)),
            ),
          ),
        );

        const found = scans.flatMap((scan) => (scan.files ?? []).flatMap((file) => file.records));
        assert.deepStrictEqual(
          found.map((record) => [record.sessionId, record.totals.uncachedInputTokens]),
          [["worker-allowed", 12_000]],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "self-heals poisoned v4 [1532, null] caches to v5 while preserving deleted-DB retention without poisoning live DBs",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.realPath(yield* tempDir);
        const liveFile = path.join(dir, "live-neon.db");
        const deletedFile = path.join(dir, "deleted-poisoned.db");
        const stamp = protoNumber(1, 1_786_000_000);
        const retentionCutoffMs = 1_780_000_000_000;

        yield* seedDatabase(liveFile, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            // Both `gemini-4-neon` and `gemini-4-neon-s` under modelId 1532 used to poison v4 to null.
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoText(19, "gemini-4-neon"),
                  ...protoNumber(3, 1532),
                  ...protoBytes(4, [
                    ...protoNumber(2, 1_000),
                    ...protoNumber(3, 200),
                    ...protoText(11, "live-neon-1"),
                  ]),
                  ...protoBytes(9, protoBytes(4, stamp)),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              1,
              new Uint8Array(
                protoBytes(1, [
                  ...protoText(19, "gemini-4-neon-s"),
                  ...protoNumber(3, 1532),
                  ...protoBytes(4, [
                    ...protoNumber(2, 2_000),
                    ...protoNumber(3, 300),
                    ...protoText(11, "live-neon-2"),
                  ]),
                  ...protoBytes(9, protoBytes(4, stamp)),
                ]),
              ),
            ]);
            // Step-only row carrying modelId 1532 with no model name must resolve to gemini-4-neon.
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              2,
              new Uint8Array(
                protoBytes(9, [
                  ...protoNumber(1, 1532),
                  ...protoNumber(2, 5_000),
                  ...protoNumber(3, 400),
                  ...protoText(11, "live-neon-step"),
                ]),
              ),
            ]);
          }),
        );

        // Compute the exact matching live fingerprint so only v5 invalidation can force a rescan.
        const probeCache = makeAntigravityUsageCache();
        yield* readAntigravityUsage(dir, 0, probeCache, retentionCutoffMs);
        const liveFingerprint = probeCache.databases.get(liveFile)!.fingerprint;

        const poisonedV4 = {
          version: 4,
          strings: ["", "live-neon", "deleted-poisoned"],
          databases: {
            [liveFile]: {
              f: liveFingerprint,
              t: 1_786_000_000_000,
              m: [[1532, null]],
              c: [
                [
                  1_786_000_000_000,
                  0,
                  1,
                  5_000,
                  0,
                  0,
                  400,
                  0,
                  0,
                  1532,
                  0,
                  2,
                  [1, "live-neon-step"],
                ],
              ],
            },
            [deletedFile]: {
              f: "deleted-fp",
              t: 1_786_000_000_000,
              m: [[1532, null]],
              c: [
                [
                  1_786_000_000_000,
                  0,
                  2,
                  9_000,
                  0,
                  0,
                  500,
                  0,
                  0,
                  1532,
                  0,
                  2,
                  [1, "deleted-neon-step"],
                ],
              ],
            },
          },
        };

        const healedCache = makeAntigravityUsageCache();
        for (const [canonical, entry] of decodeAntigravityUsageCache(poisonedV4)) {
          assert.isTrue(entry.needsRescan);
          healedCache.databases.set(canonical, entry);
        }

        const scan = yield* readAntigravityUsage(dir, 0, healedCache, retentionCutoffMs);
        assert.isTrue(healedCache.dirty);
        const byKey = new Map(records(scan).map((r) => [r.dedupeKey, r]));
        assert.strictEqual(byKey.get("antigravity:11:live-neon-step")?.model, "gemini-4-neon");
        assert.strictEqual(byKey.get("antigravity:11:deleted-neon-step")?.model, "gemini-4-neon");
        assert.strictEqual(
          byKey.get("antigravity:11:deleted-neon-step")?.totals.uncachedInputTokens,
          9_000,
        );
        const reencoded = JSON.parse(encodeAntigravityUsageCache(healedCache)) as {
          readonly version: number;
        };
        assert.strictEqual(reencoded.version, 5);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips coordinator-worker/antigravity-acp when conversations/ is absent instead of scanning brain/ or log/",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.realPath(yield* tempDir);
        const emptyDataDir = yield* fs.realPath(yield* tempDir);
        const { resolveAntigravityInstanceDirectories } = yield* Effect.promise(
          () => import("../antigravityAuthSupport.ts"),
        );
        const instanceId = ProviderInstanceId.make("antigravity");
        const profile = (yield* resolveAntigravityInstanceDirectories(stateDir, instanceId).pipe(
          Effect.provide(NodeCrypto.layer),
        )).profile;
        const workerAcpDir = path.join(profile, "coordinator-worker", "antigravity-acp");
        const brainDir = path.join(workerAcpDir, "brain");
        const logDir = path.join(workerAcpDir, "log");
        yield* fs.makeDirectory(brainDir, { recursive: true });
        yield* fs.makeDirectory(logDir, { recursive: true });

        const stamp = protoNumber(1, 1_786_000_000);
        yield* seedDatabase(path.join(brainDir, "stray-brain.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoText(19, "gemini-4-neon"),
                  ...protoBytes(4, [
                    ...protoNumber(2, 77_000),
                    ...protoNumber(3, 1_000),
                    ...protoText(11, "stray-brain-req"),
                  ]),
                  ...protoBytes(9, protoBytes(4, stamp)),
                ]),
              ),
            ]);
          }),
        );

        const hostLayer = Layer.succeed(ProviderHost.ProviderHost, {
          paths: { stateDir },
        } as unknown as ProviderHost.ProviderHost["Service"]);

        const scans = yield* Effect.gen(function* () {
          const usage = yield* AntigravityUsage.AntigravityUsage;
          return yield* usage.scan({
            instances: [
              {
                instanceId,
                config: undefined,
                environment: { ANTIGRAVITY_DATA_DIR: emptyDataDir },
                configured: true,
              },
            ],
            unreadInstanceIds: [],
            windowStartMs: 0,
            retentionCutoffMs: 0,
          });
        }).pipe(
          Effect.provide(
            AntigravityUsage.layer.pipe(
              Layer.provide(hostLayer),
              Layer.provide(NodeCrypto.layer),
              Layer.provide(Layer.succeed(HostProcess.HomeDirectory, stateDir)),
            ),
          ),
        );

        const found = scans.flatMap((scan) => (scan.files ?? []).flatMap((file) => file.records));
        assert.deepStrictEqual(found, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
