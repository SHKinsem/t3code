// oxlint-disable effecttsgo/node-builtin-import -- Tests POSIX file modes (0600/0700), mtime manipulation for TTL, and symlink rejection.
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { hasOnlyPairedSurrogates } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import {
  boundExplicitLineSlice,
  boundMcpTextBlocks,
  containsSensitiveToolOutput,
  readAuthorizedSpillFile,
  redactSensitiveToolOutput,
  spillDirectoryForThread,
  spillOversizedTextOutput,
  summarizeOversizedToolOutput,
} from "./ToolOutputGuard.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("ToolOutputGuard", () => {
  it("passes small outputs through untouched", () => {
    const small = "line 1\nline 2\nOK";
    const result = summarizeOversizedToolOutput(small);
    expect(result.truncated).toBe(false);
    expect(result.text).toBe(small);
    expect(result.totalLines).toBe(3);
  });

  it("extracts head, deduplicated key errors with line numbers, and tail within strict UTF-8 budget", () => {
    const lines = Array.from({ length: 500 }, (_, index) => {
      const n = index + 1;
      if (n === 180) return "src/foo.ts(42,5): error TS2322: Type 'string' is not assignable.";
      if (n === 220) return "src/foo.ts(42,5): error TS2322: Type 'string' is not assignable.";
      if (n === 260) return "FAIL apps/server/src/usage/UsageService.test.ts";
      return `info step ${n}: compiling module_${n}.ts`;
    });
    const raw = lines.join("\n");
    const result = summarizeOversizedToolOutput(raw, {
      maxInlineLines: 120,
      maxInlineBytes: 8_000,
      filePath: "/tmp/build.log",
    });

    expect(result.truncated).toBe(true);
    expect(result.totalLines).toBe(500);
    expect(result.errorLinesExtracted).toBe(2);
    expect(result.text).toContain("full output at /tmp/build.log");
    expect(result.text).toContain("L1: info step 1");
    expect(result.text).toContain("L180: src/foo.ts(42,5): error TS2322");
    expect(result.text).not.toContain("L220:");
    expect(result.text).toContain("L260: FAIL apps/server/src/usage/UsageService.test.ts");
    expect(result.text).toContain("L500: info step 500");
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(8_000);
    expect(hasOnlyPairedSurrogates(result.text)).toBe(true);
  });

  it("bounds oversized explicit line slices with a continuation line hint", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `row-${i + 10}: ${"x".repeat(120)}`);
    const result = boundExplicitLineSlice({
      lines,
      startLine: 10,
      totalFileLines: 1000,
      filePath: "/repo/huge.log",
      maxBytes: 2_000,
    });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(2_000);
    expect(result.content).toContain("Continue with line=");
    expect(result.content).toContain("/repo/huge.log");
  });

  it("strictly caps a 200k CJK single line and extended CJK surrogate pairs without lone surrogates or nonexistent line=2 hints", () => {
    const cjk200k = "汉".repeat(200_000); // 600,000 UTF-8 bytes on 1 line
    const limit128k = 128 * 1024;
    const sliced = boundExplicitLineSlice({
      lines: [cjk200k],
      startLine: 1,
      totalFileLines: 1,
      filePath: "/repo/single-cjk-line.txt",
      maxBytes: limit128k,
    });
    expect(sliced.truncated).toBe(true);
    expect(Buffer.byteLength(sliced.content, "utf8")).toBeLessThanOrEqual(limit128k);
    expect(hasOnlyPairedSurrogates(sliced.content)).toBe(true);
    expect(sliced.content).not.toContain("line=2");
    expect(sliced.content).toContain("byteOffset=");
    expect(sliced.nextByteOffset).toBeGreaterThan(0);

    // Byte-offset continuation reads the next chunk cleanly within limit.
    const nextChunk = boundExplicitLineSlice({
      lines: [cjk200k],
      startLine: 1,
      totalFileLines: 1,
      filePath: "/repo/single-cjk-line.txt",
      maxBytes: limit128k,
      byteOffset: sliced.nextByteOffset,
    });
    expect(nextChunk.truncated).toBe(true);
    expect(Buffer.byteLength(nextChunk.content, "utf8")).toBeLessThanOrEqual(limit128k);
    expect(hasOnlyPairedSurrogates(nextChunk.content)).toBe(true);
    expect(nextChunk.nextByteOffset).toBeGreaterThan(sliced.nextByteOffset!);

    // Extended CJK supplementary-plane surrogate pairs (U+20BB7 = 4 UTF-8 bytes, 2 UTF-16 units)
    const extCjk = "𠮷".repeat(60_000);
    const extSlice = boundExplicitLineSlice({
      lines: [extCjk],
      startLine: 1,
      totalFileLines: 1,
      filePath: "/repo/ext-cjk.txt",
      maxBytes: 4_097, // Odd byte limit to exercise mid-codepoint boundary cuts
    });
    expect(extSlice.truncated).toBe(true);
    expect(Buffer.byteLength(extSlice.content, "utf8")).toBeLessThanOrEqual(4_097);
    expect(hasOnlyPairedSurrogates(extSlice.content)).toBe(true);

    const extSummary = summarizeOversizedToolOutput(extCjk, {
      maxInlineBytes: 2_049,
      maxInlineLines: 10,
    });
    expect(extSummary.truncated).toBe(true);
    expect(Buffer.byteLength(extSummary.text, "utf8")).toBeLessThanOrEqual(2_049);
    expect(hasOnlyPairedSurrogates(extSummary.text)).toBe(true);
  });

  it.effect(
    "bounds combined UTF-8 size across multi-text-block MCP responses while preserving non-text blocks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-multi-block-" });
        // 10 blocks x 8 KiB = 80 KiB combined, each individually under the 16 KiB cap.
        const blocks = [
          ...Array.from({ length: 10 }, (_, index) => ({
            type: "text" as const,
            text: `block-${index + 1}: ${"a".repeat(8 * 1024)}`,
          })),
          { type: "image" as const, data: "base64img", mimeType: "image/png" },
        ];
        const result = yield* boundMcpTextBlocks({
          blocks,
          maxTotalBytes: 16 * 1024,
          maxTotalLines: 300,
          toolName: "bulk_query",
          stateDir,
          projectId: "proj:alpha",
          threadId: "thread:1",
        });
        expect(result.truncated).toBe(true);
        expect(result.spillPath).toBeDefined();
        const textBlocks = result.blocks.filter(
          (block): block is { readonly type: "text"; readonly text: string } =>
            block.type === "text",
        );
        const imageBlocks = result.blocks.filter((block) => block.type === "image");
        expect(imageBlocks).toHaveLength(1);
        const totalReturnedBytes = textBlocks.reduce(
          (sum, block) => sum + Buffer.byteLength(block.text, "utf8"),
          0,
        );
        expect(totalReturnedBytes).toBeLessThanOrEqual(16 * 1024);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "isolates spill files by (project, thread) with private permissions and enforces authorized read-back",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-spill-iso-" });
        const raw = Array.from({ length: 400 }, (_, i) =>
          i === 199 ? "FATAL: database locked" : `log line ${i + 1}`,
        ).join("\n");
        const result = yield* spillOversizedTextOutput({
          text: raw,
          stateDir,
          projectId: "project:alpha",
          threadId: "thread:one",
          toolName: "ci_logs",
          maxInlineLines: 100,
          maxInlineBytes: 4_000,
        });
        expect(result.truncated).toBe(true);
        expect(result.spillPath).toBeDefined();
        expect(result.text).toContain(result.spillPath!);
        expect(result.text).toContain("L200: FATAL: database locked");

        // Verify POSIX private permissions (0700 dir, 0600 file).
        if ((yield* HostProcess.Platform) !== "win32") {
          const { threadDir } = spillDirectoryForThread({
            stateDir,
            projectId: "project:alpha",
            threadId: "thread:one",
            path,
          });
          const dirStat = yield* Effect.promise(() => NodeFSP.stat(threadDir));
          const fileStat = yield* Effect.promise(() => NodeFSP.stat(result.spillPath!));
          expect(dirStat.mode & 0o777).toBe(0o700);
          expect(fileStat.mode & 0o777).toBe(0o600);
        }

        // Owning (project:alpha, thread:one) can read its own spill file back.
        const allowedRead = yield* readAuthorizedSpillFile({
          stateDir,
          projectId: "project:alpha",
          threadId: "thread:one",
          filePath: result.spillPath!,
          line: 200,
          limit: 1,
        });
        expect(allowedRead.ok).toBe(true);
        if (allowedRead.ok) expect(allowedRead.content).toBe("FATAL: database locked");

        // Another thread in the same project is DENIED.
        const otherThreadRead = yield* readAuthorizedSpillFile({
          stateDir,
          projectId: "project:alpha",
          threadId: "thread:two",
          filePath: result.spillPath!,
        });
        expect(otherThreadRead.ok).toBe(false);

        // Another project is DENIED.
        const otherProjectRead = yield* readAuthorizedSpillFile({
          stateDir,
          projectId: "project:beta",
          threadId: "thread:one",
          filePath: result.spillPath!,
        });
        expect(otherProjectRead.ok).toBe(false);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("rejects symlinked spill root or parent directories without writing outside", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-spill-sym-state-" });
      const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-spill-sym-outside-" });

      // Plant symlink at projectDir pointing to outsideDir.
      const { spillRoot, projectDir } = spillDirectoryForThread({
        stateDir,
        projectId: "project:victim",
        threadId: "thread:victim",
        path,
      });
      yield* fs.makeDirectory(spillRoot, { recursive: true });
      yield* fs.symlink(outsideDir, projectDir);

      const raw = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n");
      const result = yield* spillOversizedTextOutput({
        text: raw,
        stateDir,
        projectId: "project:victim",
        threadId: "thread:victim",
        toolName: "logs",
        maxInlineLines: 50,
        maxInlineBytes: 2_000,
      });
      expect(result.truncated).toBe(true);
      expect(result.spillPath).toBeUndefined();
      expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(2_000);

      // Outside target directory must remain completely empty.
      const outsideEntries = yield* fs.readDirectory(outsideDir);
      expect(outsideEntries).toEqual([]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("enforces per-file quota, global disk quota eviction, and TTL cleanup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-spill-quota-" });

      // 1. Payload exceeding per-file quota is not persisted to disk.
      const huge = "x".repeat(5_000);
      const overFileLimit = yield* spillOversizedTextOutput({
        text: huge,
        stateDir,
        projectId: "proj:q",
        threadId: "thread:q",
        toolName: "huge",
        maxInlineBytes: 512,
        maxInlineLines: 10,
        maxFileBytes: 4_000,
        maxTotalBytes: 20_000,
      });
      expect(overFileLimit.spillPath).toBeUndefined();
      expect(overFileLimit.text).toContain("per-file spill quota");

      const fixedNowMs = Date.parse("2026-08-01T12:00:00Z");
      yield* TestClock.setTime(fixedNowMs);

      // 2. Write two 2 KiB files; backdate file 1 past TTL and file 2 slightly older.
      const payloadA = Array.from({ length: 100 }, (_, i) => `A-${i}-${"a".repeat(15)}`).join("\n");
      const first = yield* spillOversizedTextOutput({
        text: payloadA,
        stateDir,
        projectId: "proj:q",
        threadId: "thread:1",
        toolName: "run1",
        maxInlineBytes: 512,
        maxInlineLines: 10,
        maxFileBytes: 10_000,
        maxTotalBytes: 4_500,
        ttlMs: 60_000,
      });
      expect(first.spillPath).toBeDefined();
      // Backdate first spill file by 2 hours so TTL cleanup must remove it.
      const twoHoursAgoSec = (fixedNowMs - 2 * 60 * 60 * 1000) / 1000;
      yield* Effect.promise(() => NodeFSP.utimes(first.spillPath!, twoHoursAgoSec, twoHoursAgoSec));

      const payloadB = Array.from({ length: 100 }, (_, i) => `B-${i}-${"b".repeat(15)}`).join("\n");
      const second = yield* spillOversizedTextOutput({
        text: payloadB,
        stateDir,
        projectId: "proj:q",
        threadId: "thread:2",
        toolName: "run2",
        maxInlineBytes: 512,
        maxInlineLines: 10,
        maxFileBytes: 10_000,
        maxTotalBytes: 4_500,
        ttlMs: 60_000,
      });
      expect(second.spillPath).toBeDefined();
      // Expired file 1 was deleted by TTL cleanup.
      expect(yield* fs.exists(first.spillPath!)).toBe(false);
      expect(yield* fs.exists(second.spillPath!)).toBe(true);

      // Backdate second file by 5s so third file triggers global quota eviction of second.
      const fiveSecondsAgoSec = (fixedNowMs - 5_000) / 1000;
      yield* Effect.promise(() =>
        NodeFSP.utimes(second.spillPath!, fiveSecondsAgoSec, fiveSecondsAgoSec),
      );

      const payloadC = Array.from({ length: 120 }, (_, i) => `C-${i}-${"c".repeat(18)}`).join("\n");
      const third = yield* spillOversizedTextOutput({
        text: payloadC,
        stateDir,
        projectId: "proj:q",
        threadId: "thread:3",
        toolName: "run3",
        maxInlineBytes: 512,
        maxInlineLines: 10,
        maxFileBytes: 10_000,
        maxTotalBytes: 3_500,
        ttlMs: 60_000,
      });
      expect(third.spillPath).toBeDefined();
      expect(yield* fs.exists(second.spillPath!)).toBe(false);
      expect(yield* fs.exists(third.spillPath!)).toBe(true);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "never spills sensitive tool outputs to disk and redacts secrets in inline summaries",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-spill-secret-" });
        const secretToken = "sk-ant-api03-supersecretvalue1234567890abcdef";
        const raw = [
          `Authorization: Bearer super_secret_bearer_token_987654321`,
          `OPENAI_API_KEY=${secretToken}`,
          ...Array.from({ length: 300 }, (_, i) => `padding line ${i}`),
        ].join("\n");

        expect(containsSensitiveToolOutput(raw)).toBe(true);
        expect(redactSensitiveToolOutput(raw)).not.toContain(secretToken);

        const result = yield* spillOversizedTextOutput({
          text: raw,
          stateDir,
          projectId: "proj:sec",
          threadId: "thread:sec",
          toolName: "env_dump",
          maxInlineBytes: 2_000,
          maxInlineLines: 50,
        });
        expect(result.truncated).toBe(true);
        expect(result.spillPath).toBeUndefined();
        expect(result.sensitiveRedacted).toBe(true);
        expect(result.text).not.toContain(secretToken);
        expect(result.text).not.toContain("super_secret_bearer_token_987654321");
        expect(result.text).toContain("[REDACTED]");
        expect(result.text).toContain("not persisted to disk");
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "serializes concurrent spills per spill root so 3x6KB writes never breach an 8,192B global quota",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-spill-concurrent-" });
        const fixedNowMs = Date.parse("2026-08-01T12:00:00Z");
        yield* TestClock.setTime(fixedNowMs);

        const makePayload = (tag: string) => `${tag}-`.padEnd(6_000, tag);
        const results = yield* Effect.all(
          [
            spillOversizedTextOutput({
              text: makePayload("A"),
              stateDir,
              projectId: "proj:race",
              threadId: "thread:1",
              toolName: "bulk_a",
              maxInlineBytes: 512,
              maxInlineLines: 10,
              maxFileBytes: 8_192,
              maxTotalBytes: 8_192,
              ttlMs: 60_000,
            }),
            spillOversizedTextOutput({
              text: makePayload("B"),
              stateDir,
              projectId: "proj:race",
              threadId: "thread:2",
              toolName: "bulk_b",
              maxInlineBytes: 512,
              maxInlineLines: 10,
              maxFileBytes: 8_192,
              maxTotalBytes: 8_192,
              ttlMs: 60_000,
            }),
            spillOversizedTextOutput({
              text: makePayload("C"),
              stateDir,
              projectId: "proj:race",
              threadId: "thread:3",
              toolName: "bulk_c",
              maxInlineBytes: 512,
              maxInlineLines: 10,
              maxFileBytes: 8_192,
              maxTotalBytes: 8_192,
              ttlMs: 60_000,
            }),
          ],
          { concurrency: "unbounded" },
        );
        expect(results.some((r) => r.spillPath !== undefined)).toBe(true);

        // Sum all persisted files remaining under spillRoot; must strictly obey maxTotalBytes (8,192B).
        const { spillRoot } = spillDirectoryForThread({
          stateDir,
          projectId: "proj:race",
          threadId: "thread:1",
          path,
        });
        const totalPersistedBytes = yield* Effect.promise(async () => {
          let sum = 0;
          const walk = async (dir: string): Promise<void> => {
            const entries = await NodeFSP.readdir(dir, { withFileTypes: true });
            for (const entry of entries) {
              const full = path.join(dir, entry.name);
              if (entry.isDirectory()) await walk(full);
              else if (entry.isFile()) {
                sum += (await NodeFSP.stat(full)).size;
              }
            }
          };
          await walk(spillRoot);
          return sum;
        });
        expect(totalPersistedBytes).toBeLessThanOrEqual(8_192);
        expect(totalPersistedBytes).toBe(6_000);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "detects and redacts quoted JSON sensitive fields without spilling raw values to disk",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-spill-json-sec-" });

        const sensitiveCases: ReadonlyArray<readonly [string, string]> = [
          ["password", "hunter2"],
          ["access_token", "tok_access_999"],
          ["refresh_token", "tok_refresh_888"],
          ["api_key", "key_live_777"],
          ["secret", "s3cr3t_val"],
          ["client_secret", "cs_prod_666"],
          ["authorization", "Bearer jwt.payload.sig"],
          ["apiKey", "camel_key_555"],
        ];

        for (const [field, value] of sensitiveCases) {
          const jsonPayload = `${JSON.stringify({ ok: true, [field]: value })}\n${"padding\n".repeat(300)}`;
          expect(containsSensitiveToolOutput(jsonPayload)).toBe(true);
          const redacted = redactSensitiveToolOutput(jsonPayload);
          expect(redacted).not.toContain(value);
          expect(redacted).toContain(`"${field}":"[REDACTED]"`);

          const spilled = yield* spillOversizedTextOutput({
            text: jsonPayload,
            stateDir,
            projectId: "proj:json",
            threadId: "thread:json",
            toolName: "http_response",
            maxInlineBytes: 1_024,
            maxInlineLines: 20,
          });
          expect(spilled.spillPath).toBeUndefined();
          expect(spilled.sensitiveRedacted).toBe(true);
          expect(spilled.text).not.toContain(value);
        }

        // Empty/whitespace or benign non-credential JSON fields must not false-positive.
        expect(
          containsSensitiveToolOutput(
            JSON.stringify({ password: "", secret: "   ", secretary: "Alice", max_tokens: "100" }),
          ),
        ).toBe(false);
      }).pipe(Effect.provide(testLayer)),
  );
});
