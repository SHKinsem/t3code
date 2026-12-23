import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  it("keeps every entry within Codex's per-entry cap with browser and device tools", () => {
    const context = buildCodexAdditionalContext(
      { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
      { browser: true, device: true },
    );

    for (const [key, entry] of Object.entries(context)) {
      // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
      const bytes = Buffer.byteLength(entry.value, "utf8");
      const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
      NodeAssert.ok(
        bytes <= limit,
        `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
      );
    }
  });

  it("trims parent orchestration and browser instructions for delegated workers", () => {
    const parent = buildCodexAdditionalContext(
      { model: "gpt-5.4", reasoningEffort: "high" },
      { browser: true, device: false },
    );
    const worker = buildCodexAdditionalContext(
      { model: "gpt-5.4", reasoningEffort: "high" },
      { browser: true, device: false, isDelegatedWorker: true },
    );
    const parentOrchestrationBytes = Object.entries(parent)
      .filter(([key]) => key.startsWith("t3_code_orchestration_") || key === "t3_code_tools")
      .reduce((sum, [, entry]) => sum + Buffer.byteLength(entry.value, "utf8"), 0);
    const workerOrchestrationBytes = Object.entries(worker)
      .filter(([key]) => key.startsWith("t3_code_orchestration_") || key === "t3_code_tools")
      .reduce((sum, [, entry]) => sum + Buffer.byteLength(entry.value, "utf8"), 0);

    NodeAssert.equal(worker["t3_code_tools"], undefined);
    NodeAssert.equal(worker["t3_code_orchestration_02"], undefined);
    NodeAssert.ok(
      worker["t3_code_orchestration_01"]?.value.includes("## T3 Code delegated worker"),
    );
    NodeAssert.ok(!worker["t3_code_orchestration_01"]?.value.includes("t3_thread_launch"));
    NodeAssert.ok(
      workerOrchestrationBytes < 1_000 &&
        (parentOrchestrationBytes - workerOrchestrationBytes) / parentOrchestrationBytes >= 0.7,
      `expected >= 70% reduction from ${parentOrchestrationBytes} to ${workerOrchestrationBytes}`,
    );
  });
});
