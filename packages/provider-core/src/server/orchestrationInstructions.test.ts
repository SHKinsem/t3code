import { assert, describe, it } from "@effect/vitest";

import {
  stripT3PromptInstructions,
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationSections,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("T3 device instructions", () => {
  it.each([
    ["device", "## T3 Code devices"],
    ["browser", "## T3 Code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t3OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT3Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t3OrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(t3OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(t3OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## T3 Code browser"), hasBrowserTools);
      assert.equal(
        t3AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        t3AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## T3 Code browser",
      );
    }
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });

  it("strips echoed T3 prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = t3AcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedAcp), "PR #123 checks failed.\nPlease fix them.");
    // Antigravity checkpoints have kept as little as about 1.1 KB of each message.
    assert.include(wrappedAcp.slice(0, 1_000), "Please fix them.");

    const wrappedWithEmbeddedClosingTag = t3AcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedWithEmbeddedClosingTag), "A\n</user_request>\nB");
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripT3PromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripT3PromptInstructions(runtimeBlock), "");
    const fullRuntimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "auto",
      runtimePolicy: {
        cwd: "/repo/a",
        workspace: {
          folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    assert.equal(stripT3PromptInstructions(`Continue.${fullRuntimeBlock}`), "Continue.");
    assert.equal(stripT3PromptInstructions(`Continue.\n${fullRuntimeBlock}`), "Continue.");
    const quotedRuntimeBlock = `${fullRuntimeBlock}\nWhy is this in my prompt?`;
    assert.equal(stripT3PromptInstructions(quotedRuntimeBlock), quotedRuntimeBlock);
    const quotedWithFeedback = `Please explain this output: ${buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "on-request",
    })} Why does it say that?`;
    assert.equal(stripT3PromptInstructions(quotedWithFeedback), quotedWithFeedback);
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripT3PromptInstructions(proseExample), proseExample);

    const wrappedOrch = t3OrchestrationPrompt({
      prompt: "Run tests.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.equal(stripT3PromptInstructions(wrappedOrch), "Run tests.");

    const instructionsFirst = `<t3_code_instructions>\n## T3 Code interaction mode: Default\n</t3_code_instructions>\n\n<user_request>\nOld turn.\n</user_request>`;
    assert.equal(stripT3PromptInstructions(instructionsFirst), "Old turn.");
    const quotesEnvelope = t3AcpPromptWithInstructions({
      prompt: `${wrappedAcp}\nWhat is this?`,
      state: {
        interactionMode: "plan",
        hasT3Mcp: false,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(quotesEnvelope), `${wrappedAcp}\nWhat is this?`);
    for (const own of [
      "<user_request>\nHi\n</user_request>\n\n<t3_code_instructions>\n## T3 Code interaction mode: default\nWhy is this present?\n</t3_code_instructions>",
      "<user_request>\nMine\n</user_request>\n\n<t3_code_instructions>\nMine too\n</t3_code_instructions>",
      `${wrappedAcp}\nWhat is this?</runtime_info>`,
      wrappedAcp.replace("\n</t3_code", "\nWhy did you run this command?\n</t3_code"),
      wrappedAcp.replace("\n\n[T3 Code ", "\nWhy did you run this command?\n\n[T3 Code "),
    ]) {
      assert.equal(stripT3PromptInstructions(own), own);
    }

    const prose = "Why does <t3_code_instructions> show up in chat?";
    assert.equal(stripT3PromptInstructions(prose), prose);
  });

  it("keeps Coordinator-dispatched ACP prompts compact even without a direct connection", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasBrowserTools: true,
      hasDeviceTools: true,
      isDelegatedWorker: true,
      coordinatorWorker: true,
      toolExposure: "deferred-proxy",
    } as const;
    const prompt = t3AcpPromptWithInstructions({ prompt: "Fix.", state });
    assert.include(prompt, "tool_search");
    assert.notMatch(
      prompt,
      /delegate_task|orchestrator_capabilities|task_status|preview_open|device_list/u,
    );
    assert.isBelow(new TextEncoder().encode(prompt).length, 220);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Next", state, previousState: state }),
      "Next",
    );
    assert.include(
      t3AcpPromptWithInstructions({ prompt: "Plan", state: { ...state, interactionMode: "plan" } }),
      "read-only",
    );
  });
  it("trims delegated worker ACP instructions by >= 70% (< 1,500 chars) while preserving parent instructions", () => {
    const parentEnvelope = t3AcpPromptWithInstructions({
      prompt: "Coordinate the release.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: true,
        toolExposure: "deferred-proxy",
      },
    });
    const workerEnvelope = t3AcpPromptWithInstructions({
      prompt: "Implement the fix.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: true,
        toolExposure: "deferred-proxy",
        isDelegatedWorker: true,
        directMcpConnected: true,
      },
    });
    const extractBlock = (envelope: string) =>
      /<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/.exec(envelope)?.[0] ?? "";
    const parentBlock = extractBlock(parentEnvelope);
    const workerBlock = extractBlock(workerEnvelope);

    assert.isAbove(parentBlock.length, 6_000);
    assert.isBelow(workerBlock.length, 1_500);
    assert.isAtLeast((parentBlock.length - workerBlock.length) / parentBlock.length, 0.7);
    assert.include(parentBlock, "t3_thread_launch");
    assert.include(parentBlock, "t3_worktree_handoff");
    assert.include(parentBlock, "Send async `delegate_task`s before any blocking `Agent`");
    assert.include(parentBlock, "exact `t3://` link");
    assert.include(parentBlock, "t3_environment_link");
    assert.include(parentBlock, "t3_theme_set");
    assert.include(parentBlock, "t3_mcp_server_update");
    assert.include(parentBlock, "## T3 Code browser");

    assert.include(workerBlock, "## T3 Code interaction mode: Default");
    assert.include(workerBlock, "## T3 Code delegated worker");
    assert.include(workerBlock, "tool_search");
    assert.notInclude(workerBlock, "t3_thread_launch");
    assert.notInclude(workerBlock, "t3_environment_link");
    assert.notInclude(workerBlock, "t3_theme_set");
    assert.notInclude(workerBlock, "t3_mcp_server_update");
    assert.notInclude(workerBlock, "request_secret");
    assert.notInclude(workerBlock, "## T3 Code browser");
    assert.notInclude(workerBlock, "ACP fallback:");

    // Even when direct MCP is unconfirmed, a delegated worker stays below 1,500 chars.
    const workerFallbackEnvelope = t3AcpPromptWithInstructions({
      prompt: "Implement the fix.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: true,
        toolExposure: "deferred-proxy",
        isDelegatedWorker: true,
        directMcpConnected: false,
      },
    });
    const workerFallbackBlock = extractBlock(workerFallbackEnvelope);
    assert.include(workerFallbackBlock, "ACP fallback:");
    assert.isBelow(workerFallbackBlock.length, 1_500);
  });

  it("omits ACP fallback when direct MCP is connected and avoids turn-2 resends when confirmed later", () => {
    const baseState = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withFallback = t3AcpPromptWithInstructions({
      prompt: "Turn 1",
      state: { ...baseState, directMcpConnected: false },
    });
    const direct = t3AcpPromptWithInstructions({
      prompt: "Turn 1",
      state: { ...baseState, directMcpConnected: true },
    });
    assert.include(withFallback, "ACP fallback:");
    assert.notInclude(direct, "ACP fallback:");
    assert.isAtLeast(withFallback.length - direct.length, 650);
    const readOnly = { ...baseState, coordinatorReadOnly: true };
    for (const directMcpConnected of [false, true]) {
      const prompt = t3AcpPromptWithInstructions({
        prompt: "Resume",
        previousState: baseState,
        state: { ...readOnly, directMcpConnected },
      });
      assert.notInclude(prompt, "ACP fallback:");
      assert.notInclude(prompt, "T3_ACP_MCP_");
      assert.include(prompt, "report the error to the user and stop");
    }
    assert.include(
      t3AcpPromptWithInstructions({ prompt: "Resume", previousState: readOnly, state: baseState }),
      "ACP fallback:",
    );

    // Confirming direct MCP after Turn 1 already delivered fallback does not resend instructions.
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "Turn 2",
        state: { ...baseState, directMcpConnected: true },
        previousState: { ...baseState, directMcpConnected: false },
      }),
      "Turn 2",
    );
    // Losing direct MCP after Turn 1 omitted fallback resends with fallback instructions.
    const degraded = t3AcpPromptWithInstructions({
      prompt: "Turn 2",
      state: { ...baseState, directMcpConnected: false },
      previousState: { ...baseState, directMcpConnected: true },
    });
    assert.include(degraded, "ACP fallback:");
  });

  it("trims prompt and system orchestration instructions for delegated workers", () => {
    const workerPrompt = t3OrchestrationPrompt({
      prompt: "Run tests.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: true,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
      isDelegatedWorker: true,
    });
    assert.include(workerPrompt, "## T3 Code delegated worker");
    assert.notInclude(workerPrompt, "## T3 Code browser");
    assert.notInclude(workerPrompt, "t3_thread_launch");

    const workerSystem = t3OrchestrationSystemPrompt(true, false, true, true);
    assert.isDefined(workerSystem);
    assert.include(workerSystem, "## T3 Code delegated worker");
    assert.notInclude(workerSystem, "## T3 Code browser");
    assert.notInclude(workerSystem, "t3_thread_launch");
  });

  it("strips conflicting write/native-subagent/browser/device rules for read-only Coordinator sessions", () => {
    const sections = t3CodeOrchestrationSections(true, { coordinatorReadOnly: true });
    assert.equal(sections.length, 1);
    const section = sections[0]!;
    assert.include(section, "## T3 Code orchestration (read-only Coordinator)");
    assert.include(section, "delegate_task");
    assert.include(section, "task_cancel");
    assert.include(section, "t3_thread_read");
    assert.include(section, "request_secret");
    assert.include(section, "html_render");
    assert.notInclude(section, "Fix small findings yourself");
    assert.notInclude(section, "use your native tool");
    assert.notInclude(section, "spawn_agent");
    assert.notInclude(section, "preview_*");
    assert.notInclude(section, "User choices:");
    assert.notInclude(section, "Don't wait on or poll");
    assert.isBelow(new TextEncoder().encode(section).length, 4_000);

    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: true,
      hasBrowserTools: true,
      coordinatorReadOnly: true,
      toolExposure: "deferred-proxy",
      directMcpConnected: true,
    } as const;
    const acp = t3AcpPromptWithInstructions({ prompt: "Plan.", state });
    assert.include(acp, "## T3 Code orchestration (read-only Coordinator)");
    assert.include(acp, "t3_project_context_read");
    assert.notInclude(acp, "## T3 Code browser");
    assert.notInclude(acp, "## T3 Code devices");
    assert.notInclude(acp, "Fix small findings yourself");
    assert.notInclude(acp, "use your native tool");
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "Next.",
        state: { ...state, hasBrowserTools: false, hasDeviceTools: false },
        previousState: state,
      }),
      "Next.",
    );

    const system = t3OrchestrationSystemPrompt(true, true, true, false, false, true);
    assert.isDefined(system);
    assert.include(system, "## T3 Code orchestration (read-only Coordinator)");
    assert.notInclude(system, "## T3 Code browser");
    assert.notInclude(system, "## T3 Code devices");
  });
});
