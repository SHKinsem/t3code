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

  it("uses the trimmed read-only orchestration section for Coordinator threads and skips PR linking for research/design workers", () => {
    const coord = buildCodexAdditionalContext(
      { model: "gpt-5.4", reasoningEffort: "high" },
      { browser: true, device: true, nativeSubagents: false, coordinatorReadOnly: true },
    );
    NodeAssert.equal(coord["t3_code_tools"], undefined);
    NodeAssert.equal(coord["t3_code_orchestration_02"], undefined);
    const coordSection = coord["t3_code_orchestration_01"]?.value ?? "";
    NodeAssert.ok(coordSection.includes("## T3 Code orchestration (read-only Coordinator)"));
    NodeAssert.ok(!coordSection.includes("Fix small findings yourself"));
    NodeAssert.ok(!coordSection.includes("use your native tool"));
    NodeAssert.ok(
      Buffer.byteLength(coordSection, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
    );

    const research = buildCodexAdditionalContext(
      { model: "gpt-5.4", reasoningEffort: "high" },
      { browser: false, device: false, isDelegatedWorker: true, delegatedRole: "research" },
    );
    const design = buildCodexAdditionalContext(
      { model: "gpt-5.4", reasoningEffort: "high" },
      { browser: false, device: false, isDelegatedWorker: true, delegatedRole: "design" },
    );
    const impl = buildCodexAdditionalContext(
      { model: "gpt-5.4", reasoningEffort: "high" },
      { browser: false, device: false, isDelegatedWorker: true, delegatedRole: "implementation" },
    );
    NodeAssert.ok(!research["t3_code_runtime"]?.value.includes("<pull_request_linking>"));
    NodeAssert.ok(!design["t3_code_runtime"]?.value.includes("<pull_request_linking>"));
    NodeAssert.ok(impl["t3_code_runtime"]?.value.includes("<pull_request_linking>"));
  });
});
