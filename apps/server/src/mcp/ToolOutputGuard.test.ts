import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";

import {
  boundExplicitLineSlice,
  spillOversizedTextOutput,
  summarizeOversizedToolOutput,
} from "./ToolOutputGuard.ts";

describe("ToolOutputGuard", () => {
  it("passes small outputs through untouched", () => {
    const small = "line 1\nline 2\nOK";
    const result = summarizeOversizedToolOutput(small);
    expect(result.truncated).toBe(false);
    expect(result.text).toBe(small);
    expect(result.totalLines).toBe(3);
  });

  it("extracts head, deduplicated key errors with line numbers, and tail for oversized logs", () => {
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
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(9_500);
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
    expect(result.content).toContain("Continue with line=");
    expect(result.content).toContain("/repo/huge.log");
  });

  it.effect("spills oversized output to a temporary log file and returns the spill path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-spill-test-" });
      const raw = Array.from({ length: 400 }, (_, i) =>
        i === 199 ? "FATAL: database locked" : `log line ${i + 1}`,
      ).join("\n");
      const result = yield* spillOversizedTextOutput({
        text: raw,
        spillDir: dir,
        prefix: "ci-logs",
        maxInlineLines: 100,
        maxInlineBytes: 4_000,
      });
      expect(result.truncated).toBe(true);
      expect(result.spillPath).toBeDefined();
      expect(result.text).toContain(result.spillPath!);
      expect(result.text).toContain("L200: FATAL: database locked");
      const saved = yield* fs.readFileString(result.spillPath!);
      expect(saved).toBe(raw);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer).pipe(Layer.provideMerge(Layer.empty)),
      ),
    ),
  );
});
