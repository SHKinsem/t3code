// oxlint-disable effecttsgo/node-builtin-import -- Tests POSIX file modes (0600/0700), mtime manipulation for TTL, and symlink rejection.
import { hasOnlyPairedSurrogates } from "@t3tools/contracts/threadMetadataMcp";
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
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
  parseReadContinuationPath,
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
    expect(parseReadContinuationPath("C:\\logs\\single.txt\\#byteOffset=42")).toEqual({
      filePath: "C:\\logs\\single.txt",
      byteOffset: 42,
    });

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

  it.effect(
    "blocks disk spill and redacts previews via boundMcpTextBlocks for plain token, dot-property, backtick, and unquoted JS secrets without false-positiving on LLM usage JSON",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const padding = Array.from({ length: 120 }, (_, i) => `log line ${i + 1}: ok`).join("\n");

        const sensitiveCases: ReadonlyArray<{
          readonly label: string;
          readonly snippet: string;
          readonly secret: string;
        }> = [
          {
            label: "dot-property double-quoted token",
            snippet: 'auth.token = "tok_dot_double_918273"',
            secret: "tok_dot_double_918273",
          },
          {
            label: "dot-property single-quoted token",
            snippet: "auth.token = 'tok_dot_single_827364'",
            secret: "tok_dot_single_827364",
          },
          {
            label: "dot-property backtick token",
            snippet: "auth.token = `tok_dot_backtick_736455`",
            secret: "tok_dot_backtick_736455",
          },
          {
            label: "dot-property unquoted assignment token",
            snippet: "auth.token = tok_dot_unquoted_645546",
            secret: "tok_dot_unquoted_645546",
          },
          {
            label: "dot-property colon token",
            snippet: "auth.token: tok_dot_colon_554637",
            secret: "tok_dot_colon_554637",
          },
          {
            label: "unquoted JS object single-quoted token",
            snippet: "const cfg = { token: 'tok_js_obj_sq_463728' };",
            secret: "tok_js_obj_sq_463728",
          },
          {
            label: "nested JS object backtick token",
            snippet: "const cfg = { auth: { token: `tok_nested_bt_372819` } };",
            secret: "tok_nested_bt_372819",
          },
          {
            label: "quoted JSON plain token",
            snippet: '{"ok": true, "token": "tok_json_plain_281910"}',
            secret: "tok_json_plain_281910",
          },
          {
            label: "unquoted JS object secret",
            snippet: "const creds = { secret: 'js_obj_secret_191021' };",
            secret: "js_obj_secret_191021",
          },
          {
            label: "unquoted JS object apiKey",
            snippet: 'const creds = { apiKey: "js_obj_apikey_102132" };',
            secret: "js_obj_apikey_102132",
          },
          {
            label: "unquoted JS object password",
            snippet: "const creds = { password: `js_obj_pass_213243` };",
            secret: "js_obj_pass_213243",
          },
          {
            label: "escaped JSON log containing dot-property token",
            snippet: JSON.stringify({ stdout: 'auth.token = "tok_escaped_log_324354"' }),
            secret: "tok_escaped_log_324354",
          },
        ];

        for (const testCase of sensitiveCases) {
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-sec-" });
          const payload = `${testCase.snippet}\n${padding}`;
          expect(containsSensitiveToolOutput(payload), testCase.label).toBe(true);
          expect(redactSensitiveToolOutput(payload), testCase.label).not.toContain(testCase.secret);

          const bounded = yield* boundMcpTextBlocks({
            blocks: [{ type: "text" as const, text: payload }],
            maxTotalBytes: 1_024,
            maxTotalLines: 20,
            toolName: "inspect_output",
            stateDir,
            projectId: "proj:sec-p17",
            threadId: "thread:sec-p17",
          });

          expect(bounded.truncated, testCase.label).toBe(true);
          expect(bounded.spillPath, testCase.label).toBeUndefined();
          // Confirm no spill directory or file was ever created on disk.
          expect(yield* fs.readDirectory(stateDir), testCase.label).toEqual([]);

          const preview = bounded.blocks
            .filter(
              (block): block is { readonly type: "text"; readonly text: string } =>
                block.type === "text",
            )
            .map((block) => block.text)
            .join("\n");
          expect(preview, testCase.label).not.toContain(testCase.secret);
          expect(preview, testCase.label).toContain("[REDACTED]");
          expect(preview, testCase.label).toContain("not persisted to disk");
        }

        // Normal LLM usage / counting / metadata JSON and benign code must NOT false-positive.
        const usageStateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-usage-" });
        const benignUsagePayload = [
          JSON.stringify({
            ok: true,
            tokens: 1200,
            input_tokens: 500,
            output_tokens: 300,
            cached_tokens: 200,
            total_tokens: 1000,
            max_tokens: 4096,
            tokenCount: 1000,
            token_count: 1000,
            token_type: "bearer",
            tokenType: "Bearer",
            inputTokens: 500,
            outputTokens: 300,
            cachedInputTokens: 200,
            cacheCreationTokens: 50,
            beforeTokenCount: 120_000,
            afterTokenCount: 28_000,
            token: 1200,
            nullableToken: null,
          }),
          "const stats = { tokens: 1200, input_tokens: 500, token_count: 700, token_type: 'bearer', token: 0 };",
          "interface AuthShape { readonly token: string | null; }",
          'if (auth.token === "expected_shape") { /* compare only */ }',
          padding,
        ].join("\n");

        expect(containsSensitiveToolOutput(benignUsagePayload)).toBe(false);
        expect(redactSensitiveToolOutput(benignUsagePayload)).toBe(benignUsagePayload);

        const usageBounded = yield* boundMcpTextBlocks({
          blocks: [{ type: "text" as const, text: benignUsagePayload }],
          maxTotalBytes: 1_024,
          maxTotalLines: 20,
          toolName: "thread_usage_summary",
          stateDir: usageStateDir,
          projectId: "proj:usage-p17",
          threadId: "thread:usage-p17",
        });

        expect(usageBounded.truncated).toBe(true);
        expect(usageBounded.spillPath).toBeDefined();
        expect(yield* fs.exists(usageBounded.spillPath!)).toBe(true);
        const usagePreview = usageBounded.blocks
          .filter(
            (block): block is { readonly type: "text"; readonly text: string } =>
              block.type === "text",
          )
          .map((block) => block.text)
          .join("\n");
        expect(usagePreview).not.toContain("[REDACTED]");
        expect(usagePreview).not.toContain("Sensitive content detected");
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "blocks disk spill and redacts previews via boundMcpTextBlocks for numeric explicit credentials and concatenated credential field names",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const padding = Array.from({ length: 120 }, (_, i) => `log line ${i + 1}: ok`).join("\n");

        const regressionCases: ReadonlyArray<{
          readonly label: string;
          readonly snippet: string;
          readonly secret: string;
        }> = [
          {
            label: "numeric unquoted DB_PASSWORD",
            snippet: "DB_PASSWORD=123456789012",
            secret: "123456789012",
          },
          {
            label: "concatenated JSON string dbpassword",
            snippet: '{"dbpassword":"db_pass_str_998877"}',
            secret: "db_pass_str_998877",
          },
          {
            label: "concatenated JSON numeric dbpassword",
            snippet: '{"dbpassword":123456789012}',
            secret: "123456789012",
          },
          {
            label: "concatenated JSON userpasswd",
            snippet: '{"userpasswd":"upw_112233"}',
            secret: "upw_112233",
          },
          {
            label: "concatenated JSON appsecret",
            snippet: '{"appsecret":"asec_223344"}',
            secret: "asec_223344",
          },
          {
            label: "concatenated JSON myapikey",
            snippet: '{"myapikey":"mak_334455"}',
            secret: "mak_334455",
          },
          {
            label: "concatenated JSON accesstoken",
            snippet: '{"accesstoken":"atok_445566"}',
            secret: "atok_445566",
          },
          {
            label: "concatenated JSON refreshtoken",
            snippet: '{"refreshtoken":"rtok_556677"}',
            secret: "rtok_556677",
          },
          {
            label: "concatenated JSON authtoken",
            snippet: '{"authtoken":"auth_667788"}',
            secret: "auth_667788",
          },
          {
            label: "concatenated JSON clientsecret",
            snippet: '{"clientsecret":"csec_778899"}',
            secret: "csec_778899",
          },
          {
            label: "concatenated JSON privatekey",
            snippet: '{"privatekey":"pkey_889900"}',
            secret: "pkey_889900",
          },
          {
            label: "numeric unquoted API_KEY",
            snippet: "API_KEY=987654321012",
            secret: "987654321012",
          },
          {
            label: "numeric unquoted ACCESS_TOKEN",
            snippet: "ACCESS_TOKEN=112233445566",
            secret: "112233445566",
          },
          {
            label: "numeric unquoted AUTH_TOKEN",
            snippet: "AUTH_TOKEN=665544332211",
            secret: "665544332211",
          },
          {
            label: "numeric unquoted PRIVATE_KEY",
            snippet: "PRIVATE_KEY=445566778899",
            secret: "445566778899",
          },
          {
            label: "numeric dot-property auth.token",
            snippet: "auth.token = 334455667788",
            secret: "334455667788",
          },
        ];

        for (const testCase of regressionCases) {
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-cred-reg-" });
          const payload = `${testCase.snippet}\n${padding}`;
          expect(containsSensitiveToolOutput(payload), testCase.label).toBe(true);
          expect(redactSensitiveToolOutput(payload), testCase.label).not.toContain(testCase.secret);

          const bounded = yield* boundMcpTextBlocks({
            blocks: [{ type: "text" as const, text: payload }],
            maxTotalBytes: 1_024,
            maxTotalLines: 20,
            toolName: "inspect_env",
            stateDir,
            projectId: "proj:cred-reg",
            threadId: "thread:cred-reg",
          });

          expect(bounded.truncated, testCase.label).toBe(true);
          expect(bounded.spillPath, testCase.label).toBeUndefined();
          expect(yield* fs.readDirectory(stateDir), testCase.label).toEqual([]);

          const preview = bounded.blocks
            .filter(
              (block): block is { readonly type: "text"; readonly text: string } =>
                block.type === "text",
            )
            .map((block) => block.text)
            .join("\n");
          expect(preview, testCase.label).not.toContain(testCase.secret);
          expect(preview, testCase.label).toContain("[REDACTED]");
          expect(preview, testCase.label).toContain("not persisted to disk");
        }

        // Bare/usage numeric token counts remain exempted.
        const benignNumericTokens = [
          '{"token": 1200, "input_token": 500, "output_token": 300, "token_count": 800, "token_type": "bearer"}',
          "usage.token = 1200",
        ].join("\n");
        expect(containsSensitiveToolOutput(benignNumericTokens)).toBe(false);
        expect(redactSensitiveToolOutput(benignNumericTokens)).toBe(benignNumericTokens);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "processes 32 KiB and 64 KiB continuous uppercase field names in linear time without stalling while still detecting trailing credentials",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const upper32k = "A".repeat(32 * 1024);
        const upper64k = "A".repeat(64 * 1024);

        // 1. 32 KiB / 64 KiB continuous uppercase key ending in PASSWORD (previously quadratic backtrack).
        const upper32kPasswordPayload = `${upper32k}PASSWORD=123456789012`;
        const upper64kPasswordPayload = `${upper64k}PASSWORD=123456789012`;
        // 2. 32 KiB continuous uppercase key ending in _TOKEN with numeric value (non-sensitive).
        const upperNumericTokenPayload = `${upper32k}_TOKEN=123456`;
        // 3. 32 KiB continuous uppercase line with short credentials hidden at the tail.
        const upperWithTailSecret = `${upper32k}\nDB_PASSWORD=123456789012\n{"dbpassword":"tail_secret_4242"}`;

        expect(containsSensitiveToolOutput(upper32kPasswordPayload)).toBe(true);
        const redactedUpper32k = redactSensitiveToolOutput(upper32kPasswordPayload);
        expect(redactedUpper32k).not.toContain("123456789012");
        expect(redactedUpper32k).toContain("PASSWORD=[REDACTED]");

        expect(containsSensitiveToolOutput(upper64kPasswordPayload)).toBe(true);
        const redactedUpper64k = redactSensitiveToolOutput(upper64kPasswordPayload);
        expect(redactedUpper64k).not.toContain("123456789012");
        expect(redactedUpper64k).toContain("PASSWORD=[REDACTED]");

        expect(containsSensitiveToolOutput(upperNumericTokenPayload)).toBe(false);
        expect(redactSensitiveToolOutput(upperNumericTokenPayload)).toBe(upperNumericTokenPayload);

        expect(containsSensitiveToolOutput(upperWithTailSecret)).toBe(true);
        const redactedTail = redactSensitiveToolOutput(upperWithTailSecret);
        expect(redactedTail).not.toContain("123456789012");
        expect(redactedTail).not.toContain("tail_secret_4242");
        expect(redactedTail).toContain("DB_PASSWORD=[REDACTED]");
        expect(redactedTail).toContain('"dbpassword":"[REDACTED]"');

        const secretStateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-upper-sec-" });
        const boundedTailSecret = yield* boundMcpTextBlocks({
          blocks: [{ type: "text" as const, text: upperWithTailSecret }],
          maxTotalBytes: 1_024,
          maxTotalLines: 20,
          toolName: "large_dump",
          stateDir: secretStateDir,
          projectId: "proj:perf",
          threadId: "thread:perf-sec",
        });

        const benignStateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-upper-ok-" });
        const boundedBenignUpper = yield* boundMcpTextBlocks({
          blocks: [{ type: "text" as const, text: upperNumericTokenPayload }],
          maxTotalBytes: 1_024,
          maxTotalLines: 20,
          toolName: "large_dump",
          stateDir: benignStateDir,
          projectId: "proj:perf",
          threadId: "thread:perf-ok",
        });

        expect(boundedTailSecret.truncated).toBe(true);
        expect(boundedTailSecret.spillPath).toBeUndefined();
        expect(yield* fs.readDirectory(secretStateDir)).toEqual([]);
        const secretPreview = boundedTailSecret.blocks
          .filter(
            (block): block is { readonly type: "text"; readonly text: string } =>
              block.type === "text",
          )
          .map((block) => block.text)
          .join("\n");
        expect(secretPreview).not.toContain("123456789012");
        expect(secretPreview).not.toContain("tail_secret_4242");
        expect(secretPreview).toContain("[REDACTED]");
        expect(secretPreview).toContain("not persisted to disk");

        expect(boundedBenignUpper.truncated).toBe(true);
        expect(boundedBenignUpper.spillPath).toBeDefined();
        expect(yield* fs.exists(boundedBenignUpper.spillPath!)).toBe(true);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "blocks disk spill and redacts previews via boundMcpTextBlocks for forward, reverse, mixed-space, and unspaced chained assignments",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const padding = Array.from({ length: 120 }, (_, i) => `log line ${i + 1}: ok`).join("\n");

        const chainedCases: ReadonlyArray<{
          readonly label: string;
          readonly snippet: string;
          readonly expectedRedacted: string;
          readonly secret: string;
        }> = [
          {
            label: "mixed-space bare chain: inputToken = auth.token= fake_918273",
            snippet: "inputToken = auth.token= fake_918273",
            expectedRedacted: "inputToken = auth.token= [REDACTED]",
            secret: "fake_918273",
          },
          {
            label: "mixed-space bare chain: token = auth.token= fake_918273",
            snippet: "token = auth.token= fake_918273",
            expectedRedacted: "token = auth.token= [REDACTED]",
            secret: "fake_918273",
          },
          {
            label: 'reverse chain quoted: auth.token = cachedValue = "fake_918273"',
            snippet: 'auth.token = cachedValue = "fake_918273"',
            expectedRedacted: 'auth.token = cachedValue = "[REDACTED]"',
            secret: "fake_918273",
          },
          {
            label: "reverse chain bare: auth.token = cachedValue = fake_918273",
            snippet: "auth.token = cachedValue = fake_918273",
            expectedRedacted: "auth.token = cachedValue = [REDACTED]",
            secret: "fake_918273",
          },
          {
            label: "reverse chain unspaced bare: auth.token=cachedValue=bare_secret_918273",
            snippet: "auth.token=cachedValue=bare_secret_918273",
            expectedRedacted: "auth.token=cachedValue=[REDACTED]",
            secret: "bare_secret_918273",
          },
          {
            label:
              "reverse chain numeric explicit credential: auth.token = cachedValue = 123456789012",
            snippet: "auth.token = cachedValue = 123456789012",
            expectedRedacted: "auth.token = cachedValue = [REDACTED]",
            secret: "123456789012",
          },
          {
            label: "non-sensitive inputToken chained to quoted auth.token",
            snippet: 'const inputToken = auth.token = "fake_918273";',
            expectedRedacted: 'const inputToken = auth.token = "[REDACTED]";',
            secret: "fake_918273",
          },
          {
            label: "ambiguous token chained to quoted auth.token",
            snippet: 'const token = auth.token = "fake_918273";',
            expectedRedacted: 'const token = auth.token = "[REDACTED]";',
            secret: "fake_918273",
          },
          {
            label: "non-sensitive inputToken chained to bare unquoted auth.token",
            snippet: "const inputToken = auth.token = bare_secret_918273;",
            expectedRedacted: "const inputToken = auth.token = [REDACTED];",
            secret: "bare_secret_918273",
          },
          {
            label: "ambiguous token chained to bare unquoted auth.token",
            snippet: "const token = auth.token = bare_secret_918273;",
            expectedRedacted: "const token = auth.token = [REDACTED];",
            secret: "bare_secret_918273",
          },
          {
            label: "non-sensitive inputToken chained to backtick auth.token",
            snippet: "const inputToken = auth.token = `fake_backtick_918273`;",
            expectedRedacted: "const inputToken = auth.token = `[REDACTED]`;",
            secret: "fake_backtick_918273",
          },
          {
            label: "unspaced chained assignment inputToken=auth.token=bare_secret_918273",
            snippet: "inputToken=auth.token=bare_secret_918273",
            expectedRedacted: "inputToken=auth.token=[REDACTED]",
            secret: "bare_secret_918273",
          },
          {
            label: "const unspaced chained assignment inputToken=auth.token=bare_secret",
            snippet: "const inputToken=auth.token=bare_secret_918273;",
            expectedRedacted: "const inputToken=auth.token=[REDACTED];",
            secret: "bare_secret_918273",
          },
          {
            label: "generic variable chained to bare unquoted auth.token",
            snippet: "const a = auth.token = bare_secret_918273;",
            expectedRedacted: "const a = auth.token = [REDACTED];",
            secret: "bare_secret_918273",
          },
          {
            label: "embedded assignment inside non-sensitive JSON string field",
            snippet: '{"log": "auth.token=secret_in_log_918273"}',
            expectedRedacted: '{"log": "auth.token=[REDACTED]"}',
            secret: "secret_in_log_918273",
          },
          {
            label: "Authorization Basic header with space-separated scheme",
            snippet: "Authorization: Basic dXNlcjpwYXNz",
            expectedRedacted: "Authorization: Basic [REDACTED]",
            secret: "dXNlcjpwYXNz",
          },
          {
            label: "Authorization Token header with space-separated scheme",
            snippet: "Authorization: Token tok_header_918273",
            expectedRedacted: "Authorization: Token [REDACTED]",
            secret: "tok_header_918273",
          },
          {
            label: "Base64 env secret ending with single =",
            snippet: "DB_PASSWORD=dGVzdHBhc3N3b3Jk=",
            expectedRedacted: "DB_PASSWORD=[REDACTED]",
            secret: "dGVzdHBhc3N3b3Jk=",
          },
          {
            label: "Base64 env secret ending with ==",
            snippet: "DB_PASSWORD=dGVzdHBhc3N3b3Jk==",
            expectedRedacted: "DB_PASSWORD=[REDACTED]",
            secret: "dGVzdHBhc3N3b3Jk==",
          },
          {
            label: "URL query param access_token separated by &",
            snippet: "https://example.com/cb?state=ok&access_token=tok_query_918273&next=home",
            expectedRedacted: "https://example.com/cb?state=ok&access_token=[REDACTED]&next=home",
            secret: "tok_query_918273",
          },
          {
            label: "bracket property access numeric explicit credential",
            snippet: 'auth["token"] = 123456789012',
            expectedRedacted: 'auth["token"] = [REDACTED]',
            secret: "123456789012",
          },
        ];

        for (const testCase of chainedCases) {
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-chain-sec-" });
          const payload = `${testCase.snippet}\n${padding}`;
          expect(containsSensitiveToolOutput(payload), testCase.label).toBe(true);

          const redactedLine = redactSensitiveToolOutput(testCase.snippet);
          expect(redactedLine, testCase.label).toBe(testCase.expectedRedacted);
          expect(redactedLine, testCase.label).not.toContain(testCase.secret);
          expect(containsSensitiveToolOutput(redactedLine), `${testCase.label} idempotent`).toBe(
            false,
          );

          const bounded = yield* boundMcpTextBlocks({
            blocks: [{ type: "text" as const, text: payload }],
            maxTotalBytes: 1_024,
            maxTotalLines: 20,
            toolName: "inspect_code",
            stateDir,
            projectId: "proj:chain-sec",
            threadId: "thread:chain-sec",
          });

          expect(bounded.truncated, testCase.label).toBe(true);
          expect(bounded.spillPath, testCase.label).toBeUndefined();
          expect(yield* fs.readDirectory(stateDir), testCase.label).toEqual([]);

          const preview = bounded.blocks
            .filter(
              (block): block is { readonly type: "text"; readonly text: string } =>
                block.type === "text",
            )
            .map((block) => block.text)
            .join("\n");
          expect(preview, testCase.label).not.toContain(testCase.secret);
          expect(preview, testCase.label).toContain("[REDACTED]");
          expect(preview, testCase.label).toContain("not persisted to disk");
        }

        // Benign chained numeric usage assignment must not false-positive and must still spill.
        const benignChained = "const token = usage.token = 1200;";
        expect(containsSensitiveToolOutput(benignChained)).toBe(false);
        expect(redactSensitiveToolOutput(benignChained)).toBe(benignChained);

        const benignStateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-chain-ok-" });
        const boundedBenign = yield* boundMcpTextBlocks({
          blocks: [{ type: "text" as const, text: `${benignChained}\n${padding}` }],
          maxTotalBytes: 1_024,
          maxTotalLines: 20,
          toolName: "inspect_code",
          stateDir: benignStateDir,
          projectId: "proj:chain-ok",
          threadId: "thread:chain-ok",
        });
        expect(boundedBenign.truncated).toBe(true);
        expect(boundedBenign.spillPath).toBeDefined();
        expect(yield* fs.exists(boundedBenign.spillPath!)).toBe(true);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "scans 8/16/32/64 KiB repeated chained inputToken= assignments in linear time without quadratic regression",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const unit = "inputToken=";

        for (const targetBytes of [8 * 1024, 16 * 1024, 32 * 1024, 64 * 1024]) {
          const repeats = Math.ceil(targetBytes / unit.length);
          const benignPayload = `${unit.repeat(repeats)}usage.token = 1200;`;
          expect(containsSensitiveToolOutput(benignPayload)).toBe(false);
          expect(redactSensitiveToolOutput(benignPayload)).toBe(benignPayload);
        }

        // 32 KiB repeated inputToken= ending in a real secret must still block spill and redact.
        const secretRepeats = Math.ceil((32 * 1024) / unit.length);
        const secretPayload = `${unit.repeat(secretRepeats)}auth.token = fake_918273;`;
        expect(containsSensitiveToolOutput(secretPayload)).toBe(true);
        const redactedSecret = redactSensitiveToolOutput(secretPayload);
        expect(redactedSecret).not.toContain("fake_918273");
        expect(redactedSecret.endsWith("auth.token = [REDACTED];")).toBe(true);

        const secretStateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-rep-sec-" });
        const boundedSecret = yield* boundMcpTextBlocks({
          blocks: [{ type: "text" as const, text: secretPayload }],
          maxTotalBytes: 1_024,
          maxTotalLines: 20,
          toolName: "large_chain",
          stateDir: secretStateDir,
          projectId: "proj:rep",
          threadId: "thread:rep-sec",
        });
        expect(boundedSecret.truncated).toBe(true);
        expect(boundedSecret.spillPath).toBeUndefined();
        expect(yield* fs.readDirectory(secretStateDir)).toEqual([]);

        // 32 KiB benign repeated inputToken= ending in usage.token = 1200; must still spill.
        const benignRepeats = Math.ceil((32 * 1024) / unit.length);
        const benign32k = `${unit.repeat(benignRepeats)}usage.token = 1200;`;
        const benignStateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-rep-ok-" });
        const boundedBenign = yield* boundMcpTextBlocks({
          blocks: [{ type: "text" as const, text: benign32k }],
          maxTotalBytes: 1_024,
          maxTotalLines: 20,
          toolName: "large_chain",
          stateDir: benignStateDir,
          projectId: "proj:rep",
          threadId: "thread:rep-ok",
        });
        expect(boundedBenign.truncated).toBe(true);
        expect(boundedBenign.spillPath).toBeDefined();
        expect(yield* fs.exists(boundedBenign.spillPath!)).toBe(true);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "handles cross-line quoted assignments and Base64 trailing = / == padding boundaries via boundMcpTextBlocks without swallowing adjacent env assignments",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const padding = Array.from({ length: 120 }, (_, i) => `log line ${i + 1}: ok`).join("\n");

        const sensitiveBoundaryCases: ReadonlyArray<{
          readonly label: string;
          readonly snippet: string;
          readonly expectedRedacted: string;
          readonly secrets: ReadonlyArray<string>;
          readonly preserved?: ReadonlyArray<string>;
        }> = [
          {
            label: "cross-line double-quoted assignment",
            snippet: 'auth.token =\n  "fake_918273"',
            expectedRedacted: 'auth.token =\n  "[REDACTED]"',
            secrets: ["fake_918273"],
          },
          {
            label: "cross-line CRLF single-quoted assignment",
            snippet: "auth.token =\r\n  'fake_single_918273'",
            expectedRedacted: "auth.token =\r\n  '[REDACTED]'",
            secrets: ["fake_single_918273"],
          },
          {
            label: "cross-line backtick assignment",
            snippet: "auth.token =\n  `fake_backtick_918273`",
            expectedRedacted: "auth.token =\n  `[REDACTED]`",
            secrets: ["fake_backtick_918273"],
          },
          {
            label: "cross-line colon double-quoted assignment",
            snippet: 'api_key:\n  "secret_multiline_918273"',
            expectedRedacted: 'api_key:\n  "[REDACTED]"',
            secrets: ["secret_multiline_918273"],
          },
          {
            label: "cross-line JSON quoted key with double-quoted value",
            snippet: '"password":\n  "json_multiline_918273"',
            expectedRedacted: '"password":\n  "[REDACTED]"',
            secrets: ["json_multiline_918273"],
          },
          {
            label: "cross-line reverse chained assignment to quoted value",
            snippet: 'auth.token = cachedValue =\n  "fake_918273"',
            expectedRedacted: 'auth.token = cachedValue =\n  "[REDACTED]"',
            secrets: ["fake_918273"],
          },
          {
            label: "cross-line 3-way chained assignment to quoted value",
            snippet: 'const inputToken = auth.token = cachedValue =\n  "fake_918273";',
            expectedRedacted: 'const inputToken = auth.token = cachedValue =\n  "[REDACTED]";',
            secrets: ["fake_918273"],
          },
          {
            label: "short prefix and numeric suffix form a single credential",
            snippet: "DB_PASSWORD=ab=123",
            expectedRedacted: "DB_PASSWORD=[REDACTED]",
            secrets: ["ab=123"],
          },
          {
            label: "repeated single-letter segments form a single credential",
            snippet: "DB_PASSWORD=a=b=c",
            expectedRedacted: "DB_PASSWORD=[REDACTED]",
            secrets: ["a=b=c"],
          },
          {
            label: "version prefix is part of the bare credential",
            snippet: "DB_PASSWORD=v1=fake_918273 DB_USER=alice",
            expectedRedacted: "DB_PASSWORD=[REDACTED] DB_USER=alice",
            secrets: ["v1=", "fake_918273"],
            preserved: ["DB_USER=alice"],
          },
          {
            label: "versioned padded credential before a shell command",
            snippet: "DB_PASSWORD=v1=YWJjZGU= psql -U alice",
            expectedRedacted: "DB_PASSWORD=[REDACTED] psql -U alice",
            secrets: ["v1=", "YWJjZGU="],
            preserved: ["psql -U alice"],
          },
          {
            label: "short padded credential before a lowercase assignment",
            snippet: "DB_PASSWORD=ab= foo=bar",
            expectedRedacted: "DB_PASSWORD=[REDACTED] foo=bar",
            secrets: ["ab="],
            preserved: ["foo=bar"],
          },
          {
            label: "versioned short padded credential before a user variable",
            snippet: "DB_PASSWORD=v1=ab= DB_USER=alice",
            expectedRedacted: "DB_PASSWORD=[REDACTED] DB_USER=alice",
            secrets: ["v1=", "ab="],
            preserved: ["DB_USER=alice"],
          },
          {
            label: "single-letter credential segments before a tab-separated assignment",
            snippet: "DB_PASSWORD=a=b=\tfoo=bar",
            expectedRedacted: "DB_PASSWORD=[REDACTED]\tfoo=bar",
            secrets: ["a=b="],
            preserved: ["foo=bar"],
          },
          {
            label: "short padded credential before a quoted log key",
            snippet: 'DB_PASSWORD=v1=ab= "user"="alice"',
            expectedRedacted: 'DB_PASSWORD=[REDACTED] "user"="alice"',
            secrets: ["v1=", "ab="],
            preserved: ['"user"="alice"'],
          },
          {
            label: "a prefixed credential can end in a sensitive field name",
            snippet: "DB_PASSWORD=v1=secret= foo=bar",
            expectedRedacted: "DB_PASSWORD=[REDACTED] foo=bar",
            secrets: ["v1=", "secret="],
            preserved: ["foo=bar"],
          },
          {
            label: "short intermediate before an unspaced quoted assignment",
            snippet: 'DB_PASSWORD=A=CACHE_VAR="fake_918273"',
            expectedRedacted: 'DB_PASSWORD=A=CACHE_VAR="[REDACTED]"',
            secrets: ["fake_918273"],
          },
          {
            label: "uppercase intermediate variable before a spaced quoted value",
            snippet: 'DB_PASSWORD=CACHE_VAR= "fake_918273"',
            expectedRedacted: 'DB_PASSWORD=CACHE_VAR= "[REDACTED]"',
            secrets: ["fake_918273"],
            preserved: ["CACHE_VAR="],
          },
          {
            label: "inherited credential sensitivity across uppercase variables and a newline",
            snippet: "auth.token = A= CACHE_VAR=\n  'fake_918273'",
            expectedRedacted: "auth.token = A= CACHE_VAR=\n  '[REDACTED]'",
            secrets: ["fake_918273"],
            preserved: ["A= CACHE_VAR="],
          },
          {
            label: "uppercase padded Base64 is ambiguous before a quoted command",
            snippet: 'DB_PASSWORD=QUJDRAA= "fake_918273"',
            expectedRedacted: 'DB_PASSWORD=[REDACTED] "[REDACTED]"',
            secrets: ["QUJDRAA=", "fake_918273"],
          },
          {
            label: "ambiguous uppercase padding includes the version prefix",
            snippet: 'DB_PASSWORD=v1=QUJDRAA= "fake_918273"',
            expectedRedacted: 'DB_PASSWORD=[REDACTED] "[REDACTED]"',
            secrets: ["v1=", "QUJDRAA=", "fake_918273"],
          },
          {
            label: "Base64 single = followed by # comment",
            snippet: "DB_PASSWORD=YWJjZGU= # sample",
            expectedRedacted: "DB_PASSWORD=[REDACTED] # sample",
            secrets: ["YWJjZGU="],
            preserved: ["# sample"],
          },
          {
            label: "Base64 double == followed by # comment",
            snippet: "DB_PASSWORD=YWJjZA== # sample",
            expectedRedacted: "DB_PASSWORD=[REDACTED] # sample",
            secrets: ["YWJjZA=="],
            preserved: ["# sample"],
          },
          {
            label: "Base64 single = followed by // comment",
            snippet: "DB_PASSWORD=YWJjZGU= // sample",
            expectedRedacted: "DB_PASSWORD=[REDACTED] // sample",
            secrets: ["YWJjZGU="],
            preserved: ["// sample"],
          },
          {
            label: "Base64 single = followed by newline and DB_USER=alice",
            snippet: "DB_PASSWORD=YWJjZGU=\nDB_USER=alice",
            expectedRedacted: "DB_PASSWORD=[REDACTED]\nDB_USER=alice",
            secrets: ["YWJjZGU="],
            preserved: ["DB_USER=alice"],
          },
          {
            label: "Base64 double == followed by newline and DB_USER=alice",
            snippet: "DB_PASSWORD=YWJjZA==\nDB_USER=alice",
            expectedRedacted: "DB_PASSWORD=[REDACTED]\nDB_USER=alice",
            secrets: ["YWJjZA=="],
            preserved: ["DB_USER=alice"],
          },
          {
            label: "Base64 single = followed by same-line DB_USER=alice",
            snippet: "DB_PASSWORD=YWJjZGU= DB_USER=alice",
            expectedRedacted: "DB_PASSWORD=[REDACTED] DB_USER=alice",
            secrets: ["YWJjZGU="],
            preserved: ["DB_USER=alice"],
          },
          {
            label: "Base64 double == followed by same-line DB_USER=alice",
            snippet: "DB_PASSWORD=YWJjZA== DB_USER=alice",
            expectedRedacted: "DB_PASSWORD=[REDACTED] DB_USER=alice",
            secrets: ["YWJjZA=="],
            preserved: ["DB_USER=alice"],
          },
          {
            label: "Base64 single = followed by same-line quoted DB_USER",
            snippet: 'DB_PASSWORD=YWJjZGU= DB_USER="alice"',
            expectedRedacted: 'DB_PASSWORD=[REDACTED] DB_USER="alice"',
            secrets: ["YWJjZGU="],
            preserved: ['DB_USER="alice"'],
          },
          {
            label: "two adjacent same-line Base64 sensitive env vars",
            snippet: "DB_PASSWORD=YWJjZGU= DB_SECRET=c2VjcmV0=",
            expectedRedacted: "DB_PASSWORD=[REDACTED] DB_SECRET=[REDACTED]",
            secrets: ["YWJjZGU=", "c2VjcmV0="],
          },
          {
            label: "Base64 single = env prefix before shell command",
            snippet: "DB_PASSWORD=YWJjZGU= psql -U alice",
            expectedRedacted: "DB_PASSWORD=[REDACTED] psql -U alice",
            secrets: ["YWJjZGU="],
            preserved: ["psql -U alice"],
          },
          {
            label: "spaced = with Base64 single = followed by DB_USER=alice",
            snippet: "DB_PASSWORD = YWJjZGU= DB_USER=alice",
            expectedRedacted: "DB_PASSWORD = [REDACTED] DB_USER=alice",
            secrets: ["YWJjZGU="],
            preserved: ["DB_USER=alice"],
          },
          {
            label: "Base64 single = inside embedded JSON string field",
            snippet: '{"cmd": "DB_PASSWORD=YWJjZGU=", "user": "alice"}',
            expectedRedacted: '{"cmd": "DB_PASSWORD=[REDACTED]", "user": "alice"}',
            secrets: ["YWJjZGU="],
            preserved: ['"user": "alice"'],
          },
          {
            label: "padded Base64 before JSON whitespace and a comma",
            snippet: '{"cmd": "DB_PASSWORD=YWJjZGU=" \t, "user": "alice"}',
            expectedRedacted: '{"cmd": "DB_PASSWORD=[REDACTED]" \t, "user": "alice"}',
            secrets: ["YWJjZGU="],
            preserved: ['"user": "alice"'],
          },
          {
            label: "punctuation at the start of a quoted credential is not a JSON separator",
            snippet: 'DB_PASSWORD=CACHE_VAR=" ,fake_918273"',
            expectedRedacted: 'DB_PASSWORD=CACHE_VAR="[REDACTED]"',
            secrets: ["fake_918273"],
          },
          {
            label: "a quoted credential can resemble a separator and an assignment",
            snippet: 'DB_PASSWORD=CACHE_VAR=" ,fake_918273=" user="alice"',
            expectedRedacted: 'DB_PASSWORD=CACHE_VAR="[REDACTED]" user="alice"',
            secrets: ["fake_918273"],
            preserved: ['user="alice"'],
          },
          {
            label: "padded credential before an unquoted object key",
            snippet: '{ cmd: "DB_PASSWORD=YWJjZGU=" , user: "alice" }',
            expectedRedacted: '{ cmd: "DB_PASSWORD=[REDACTED]" , user: "alice" }',
            secrets: ["YWJjZGU="],
            preserved: ['" , user: "alice" }'],
          },
          {
            label: "padded credential before a closing object and a log field",
            snippet: 'log={"cmd":"DB_PASSWORD=YWJjZGU=" } user="alice"',
            expectedRedacted: 'log={"cmd":"DB_PASSWORD=[REDACTED]" } user="alice"',
            secrets: ["YWJjZGU="],
            preserved: ['" } user="alice"'],
          },
          {
            label: "versioned padded credential before a closing array and a log field",
            snippet: `log=["echo 'ready' DB_PASSWORD=v1=YWJjZGU=" \t] user="alice"`,
            expectedRedacted: `log=["echo 'ready' DB_PASSWORD=[REDACTED]" \t] user="alice"`,
            secrets: ["v1=", "YWJjZGU="],
            preserved: ['" \t] user="alice"'],
          },
          {
            label: "padded Base64 before whitespace and an object boundary",
            snippet: '[{"cmd":"password=YWJjZGU=" }, {"user":"alice"}]',
            expectedRedacted: '[{"cmd":"password=[REDACTED]" }, {"user":"alice"}]',
            secrets: ["YWJjZGU="],
            preserved: ['"user":"alice"'],
          },
          {
            label: "padded Base64 before whitespace and an array boundary",
            snippet: '[["DB_PASSWORD=YWJjZGU=" \t], ["alice"]]',
            expectedRedacted: '[["DB_PASSWORD=[REDACTED]" \t], ["alice"]]',
            secrets: ["YWJjZGU="],
            preserved: ['["alice"]'],
          },
          {
            label: "empty DB_PASSWORD followed by quoted JSON api_key on next line",
            snippet: 'DB_PASSWORD=\n"api_key": "real_secret_918273"',
            expectedRedacted: 'DB_PASSWORD=\n"api_key": "[REDACTED]"',
            secrets: ["real_secret_918273"],
            preserved: ['"api_key":'],
          },
        ];

        for (const testCase of sensitiveBoundaryCases) {
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-edge-sec-" });
          const payload = `${testCase.snippet}\n${padding}`;
          expect(containsSensitiveToolOutput(payload), testCase.label).toBe(true);

          const redactedSnippet = redactSensitiveToolOutput(testCase.snippet);
          expect(redactedSnippet, testCase.label).toBe(testCase.expectedRedacted);
          for (const secret of testCase.secrets) {
            expect(redactedSnippet, testCase.label).not.toContain(secret);
          }
          expect(containsSensitiveToolOutput(redactedSnippet), `${testCase.label} idempotent`).toBe(
            false,
          );

          const bounded = yield* boundMcpTextBlocks({
            blocks: [{ type: "text" as const, text: payload }],
            maxTotalBytes: 1_024,
            maxTotalLines: 20,
            toolName: "inspect_env",
            stateDir,
            projectId: "proj:edge-sec",
            threadId: "thread:edge-sec",
          });

          expect(bounded.truncated, testCase.label).toBe(true);
          expect(bounded.spillPath, testCase.label).toBeUndefined();
          expect(yield* fs.readDirectory(stateDir), testCase.label).toEqual([]);

          const preview = bounded.blocks
            .filter(
              (block): block is { readonly type: "text"; readonly text: string } =>
                block.type === "text",
            )
            .map((block) => block.text)
            .join("\n");
          for (const secret of testCase.secrets) {
            expect(preview, testCase.label).not.toContain(secret);
          }
          for (const kept of testCase.preserved ?? []) {
            expect(preview, testCase.label).toContain(kept);
          }
          expect(preview, testCase.label).toContain("[REDACTED]");
          expect(preview, testCase.label).toContain("not persisted to disk");
        }

        // Bare (unquoted) values must never cross a newline and swallow the next assignment.
        const benignEmptyEnvCases: ReadonlyArray<{
          readonly label: string;
          readonly snippet: string;
        }> = [
          {
            label: "empty DB_PASSWORD followed by bare DB_USER=alice on next line",
            snippet: "DB_PASSWORD=\nDB_USER=alice",
          },
          {
            label: "empty DB_PASSWORD with spaces followed by indented DB_USER=alice",
            snippet: "DB_PASSWORD=   \n  DB_USER=alice",
          },
          {
            label: "empty DB_PASSWORD followed by quoted DB_USER on next line",
            snippet: 'DB_PASSWORD=\nDB_USER="alice"',
          },
          {
            label: "empty DB_PASSWORD followed by quoted JSON DB_USER key on next line",
            snippet: 'DB_PASSWORD=\n"DB_USER": "alice"',
          },
        ];

        for (const testCase of benignEmptyEnvCases) {
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-edge-ok-" });
          const payload = `${testCase.snippet}\n${padding}`;
          expect(containsSensitiveToolOutput(payload), testCase.label).toBe(false);
          expect(redactSensitiveToolOutput(testCase.snippet), testCase.label).toBe(
            testCase.snippet,
          );

          const bounded = yield* boundMcpTextBlocks({
            blocks: [{ type: "text" as const, text: payload }],
            maxTotalBytes: 1_024,
            maxTotalLines: 20,
            toolName: "inspect_env",
            stateDir,
            projectId: "proj:edge-ok",
            threadId: "thread:edge-ok",
          });

          expect(bounded.truncated, testCase.label).toBe(true);
          expect(bounded.spillPath, testCase.label).toBeDefined();
          expect(yield* fs.exists(bounded.spillPath!), testCase.label).toBe(true);
          const preview = bounded.blocks
            .filter(
              (block): block is { readonly type: "text"; readonly text: string } =>
                block.type === "text",
            )
            .map((block) => block.text)
            .join("\n");
          expect(preview, testCase.label).toContain("DB_USER");
          expect(preview, testCase.label).toContain("alice");
          expect(preview, testCase.label).not.toContain("[REDACTED]");
        }
      }).pipe(Effect.provide(testLayer)),
  );
});
