// oxlint-disable effecttsgo/node-builtin-import -- Spawns the generated standalone Node CJS hook script over stdin/stdout in a temp directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  ANTIGRAVITY_COORDINATOR_DENIAL_LOG_ENV,
  ANTIGRAVITY_COORDINATOR_DENIAL_LOG_FILENAME,
  ANTIGRAVITY_COORDINATOR_RUN_ID_ENV,
  ANTIGRAVITY_INDEPENDENT_REVIEW_ENV,
  CLAUDE_COORDINATOR_DISALLOWED_TOOLS,
  buildAntigravityCoordinatorHooksJson,
  buildCoordinatorBridgeAnchorNote,
  COORDINATOR_BRIDGE_DIGEST_ANCHOR,
  COORDINATOR_SESSION_PROMPT,
  coordinatorDeniedExternalMcpReason,
  coordinatorDeniedToolReason,
  isCoordinatorExternalMcpToolName,
  isCoordinatorT3McpToolName,
  isCoordinatorToolDenied,
  parseCoordinatorHookDenialLine,
  parseCoordinatorPolicyDenialText,
  renderAntigravityCoordinatorHookScript,
  splitCoordinatorPromptSections,
} from "./coordinatorReadOnly.ts";

const VENDOR_OR_PROVIDER_PREFERENCE_PATTERN =
  /\b(antigravity|codex|openai|gemini|claude)\b|separate-quota|quota pool|best-effort/i;

interface GuardResult {
  readonly decision?: "allow" | "deny";
  readonly reason?: string;
  readonly injectSteps?: ReadonlyArray<{
    readonly systemMessage?: { readonly systemMessage?: string };
  }>;
}

describe("coordinatorReadOnly", () => {
  it("keeps the Coordinator protocol provider-agnostic and supports single-instance shared providers", () => {
    expect(COORDINATOR_SESSION_PROMPT).toContain("[Project Coordinator Mode - Hard Read-Only]");
    expect(COORDINATOR_SESSION_PROMPT).toContain('delegate_task(role="research")');
    expect(COORDINATOR_SESSION_PROMPT).toMatch(
      /14\..*`delegate_task`.*`t3_thread_send`.*only when/,
    );
    expect(COORDINATOR_SESSION_PROMPT).toMatch(
      /Prefer `forwardUserRequest`.*`userRequest` if needed/,
    );
    expect(COORDINATOR_SESSION_PROMPT).toMatch(/Omit both for routine.*Never forward secrets\./);
    expect(COORDINATOR_SESSION_PROMPT).toContain("orchestrator_capabilities");
    expect(COORDINATOR_SESSION_PROMPT).toContain("defaultDelegateTarget");
    expect(COORDINATOR_SESSION_PROMPT).toContain("delegated child threads on a regular shared");
    expect(COORDINATOR_SESSION_PROMPT).toContain("External MCP servers are NOT mounted");
    expect(COORDINATOR_SESSION_PROMPT).not.toContain("read Notion");
    expect(COORDINATOR_SESSION_PROMPT).toContain("escalate");
    expect(COORDINATOR_SESSION_PROMPT).not.toContain("request_user_input");
    expect(COORDINATOR_SESSION_PROMPT).toContain("请选一下：");
    // P0-2 / P1-1 single-source & deduplication guards.
    expect(COORDINATOR_SESSION_PROMPT).toContain("active dispatch strategy");
    expect(COORDINATOR_SESSION_PROMPT).not.toContain("120k+");
    expect(COORDINATOR_SESSION_PROMPT).not.toContain("派单后继续其他工作");
    expect(COORDINATOR_SESSION_PROMPT.match(/workspace\.folders/g)?.length).toBe(2);
    expect(COORDINATOR_BRIDGE_DIGEST_ANCHOR).not.toContain("ask_question");
    expect(COORDINATOR_BRIDGE_DIGEST_ANCHOR).not.toContain("AskUserQuestion");
    expect(COORDINATOR_BRIDGE_DIGEST_ANCHOR).not.toContain("request_user_input");
    expect(COORDINATOR_BRIDGE_DIGEST_ANCHOR).toContain("请选一下：");
    expect(COORDINATOR_SESSION_PROMPT).not.toMatch(VENDOR_OR_PROVIDER_PREFERENCE_PATTERN);
    expect(COORDINATOR_BRIDGE_DIGEST_ANCHOR).not.toMatch(VENDOR_OR_PROVIDER_PREFERENCE_PATTERN);
  });

  it("splits the Coordinator prompt into Codex-safe UTF-8 chunks without losing content", () => {
    const sections = splitCoordinatorPromptSections(3_600);
    expect(sections.length).toBeGreaterThan(1);
    for (const section of sections) {
      expect(new TextEncoder().encode(section).length).toBeLessThanOrEqual(3_600);
    }
    expect(sections.join("\n")).toBe(COORDINATOR_SESSION_PROMPT);
  });

  it("denies mutating, shell, browser, web research, and native subagent tools while allowing read-only and T3 MCP tools", () => {
    for (const toolName of [
      "write_file",
      "edit_file",
      "Write",
      "Edit",
      "Bash",
      "run_command",
      "browser_open",
      "mcp__claude-in-chrome__navigate",
      "search_web",
      "WebSearch",
      "WebFetch",
      "read_url_content",
      "invoke_subagent",
      "run_workflow",
      "swarm",
      "swarm_add",
      "swarm_create",
      "spawn_agent",
      "Workflow",
      "Agent",
      "Task",
      "mcp_notion_notion-fetch",
      "mcp__notion__notion-search",
      "mcp__context7__query-docs",
    ]) {
      expect(isCoordinatorToolDenied(toolName)).toBe(true);
      const reason = coordinatorDeniedToolReason(toolName);
      expect(reason).toContain("orchestrator_capabilities.defaultDelegateTarget");
      expect(reason).not.toMatch(VENDOR_OR_PROVIDER_PREFERENCE_PATTERN);
      // Layer 1 deny suffixes stay strictly English (no CJK characters).
      expect(reason).not.toMatch(/[\u4e00-\u9fff]/u);
    }
    expect(CLAUDE_COORDINATOR_DISALLOWED_TOOLS).toContain("Workflow");
    expect(coordinatorDeniedToolReason("search_web")).toContain('delegate_task(role="research")');
    expect(coordinatorDeniedToolReason("mcp_notion_notion-fetch")).toBe(
      coordinatorDeniedExternalMcpReason("mcp_notion_notion-fetch"),
    );
    expect(isCoordinatorExternalMcpToolName("mcp_notion_notion-fetch")).toBe(true);
    expect(isCoordinatorExternalMcpToolName("mcp__notion__notion-search")).toBe(true);
    expect(isCoordinatorExternalMcpToolName("mcp_t3-code_delegate_task")).toBe(false);
    expect(isCoordinatorExternalMcpToolName("mcp__t3-code__delegate_task")).toBe(false);
    expect(isCoordinatorExternalMcpToolName("package.json")).toBe(false);

    for (const toolName of [
      "read_file",
      "Read",
      "Glob",
      "Grep",
      "ask_question",
      "update_steps",
      "mcp_t3-code_delegate_task",
      "mcp_t3-code_orchestrator_capabilities",
      "mcp__t3-code__delegate_task",
      "mcp__t3-code__t3_thread_read",
    ]) {
      expect(isCoordinatorToolDenied(toolName)).toBe(false);
    }
    expect(isCoordinatorT3McpToolName("mcp_t3-code_delegate_task")).toBe(true);
    expect(isCoordinatorT3McpToolName("mcp__t3-code__delegate_task")).toBe(true);
    expect(isCoordinatorT3McpToolName("read_file")).toBe(false);
  });

  it("emits bridge digest anchor only on worker wakeups and avoids double-anchoring", () => {
    expect(buildCoordinatorBridgeAnchorNote("普通用户消息")).toBeUndefined();
    expect(buildCoordinatorBridgeAnchorNote("Delegated task finished in child thread thr_1.")).toBe(
      COORDINATOR_BRIDGE_DIGEST_ANCHOR,
    );
    expect(buildCoordinatorBridgeAnchorNote("Wakeup from thread:dt:abcdefghijklmnopqrstuv")).toBe(
      COORDINATOR_BRIDGE_DIGEST_ANCHOR,
    );
    expect(
      buildCoordinatorBridgeAnchorNote("Wakeup from thread:delegated-task:command%3Alegacy"),
    ).toBe(COORDINATOR_BRIDGE_DIGEST_ANCHOR);
    expect(
      buildCoordinatorBridgeAnchorNote(
        `Delegated task finished in child thread thr_1.\n\n${COORDINATOR_BRIDGE_DIGEST_ANCHOR}`,
      ),
    ).toBeUndefined();
  });

  it("renders a runnable standalone CJS hook script and hooks.json with PreToolUse + PreInvocation", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-native-coord-hook-"));
    try {
      const scriptPath = NodePath.join(dir, "coordinator-readonly-hook.cjs");
      await NodeFSP.writeFile(scriptPath, renderAntigravityCoordinatorHookScript(), "utf8");

      const runHook = (
        payload: Record<string, unknown>,
        script = scriptPath,
        reviewing = false,
      ): GuardResult => {
        const proc = NodeChildProcess.spawnSync(process.execPath, [script], {
          env: { ...process.env, [ANTIGRAVITY_INDEPENDENT_REVIEW_ENV]: reviewing ? "1" : "0" },
          input: JSON.stringify(payload),
          encoding: "utf8",
        });
        expect(proc.status).toBe(0);
        return JSON.parse(proc.stdout.trim()) as GuardResult;
      };

      expect(runHook({ hookEventName: "PreToolUse", toolCall: { name: "search_web" } })).toEqual(
        expect.objectContaining({ decision: "deny" }),
      );
      expect(runHook({ hookEventName: "PreToolUse", toolCall: { name: "write_file" } })).toEqual(
        expect.objectContaining({ decision: "deny" }),
      );
      expect(runHook({ hookEventName: "PreToolUse", toolCall: { name: "browser_open" } })).toEqual(
        expect.objectContaining({ decision: "deny" }),
      );
      expect(
        runHook({ hookEventName: "PreToolUse", toolCall: { name: "invoke_subagent" } }),
      ).toEqual(expect.objectContaining({ decision: "deny" }));
      expect(
        runHook({
          hookEventName: "PreToolUse",
          toolCall: { name: "mcp_notion_notion-fetch" },
        }),
      ).toEqual(
        expect.objectContaining({
          decision: "deny",
          reason: expect.stringContaining("delegate_task"),
        }),
      );
      expect(
        runHook({
          hookEventName: "PreToolUse",
          toolCall: { name: "notion.notion-search" },
        }),
      ).toEqual(expect.objectContaining({ decision: "deny" }));
      expect(
        runHook({
          hookEventName: "PreToolUse",
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "notion", ToolName: "notion-fetch" },
          },
        }),
      ).toEqual(
        expect.objectContaining({
          decision: "deny",
          reason: expect.stringContaining("notion.notion-fetch"),
        }),
      );
      expect(
        runHook({
          hookEventName: "PreToolUse",
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "t3-code", ToolName: "delegate_task" },
          },
        }),
      ).toEqual({ decision: "allow" });
      expect(
        runHook({ hookEventName: "PreToolUse", toolCall: { name: "mcp_t3-code_delegate_task" } }),
      ).toEqual({ decision: "allow" });
      expect(runHook({ hookEventName: "PreToolUse", toolCall: { name: "read_file" } })).toEqual({
        decision: "allow",
      });

      // Skips duplicate wakeup injection when Layer A already placed the anchor in the prompt.
      expect(
        runHook({
          hookEventName: "PreInvocation",
          conversationId: "conv-layer-a",
          artifactDirectoryPath: dir,
          invocationNum: 0,
          initialNumSteps: 4,
          lastUserInput: `Delegated task finished.\n\n${COORDINATOR_BRIDGE_DIGEST_ANCHOR}`,
        }),
      ).toEqual({});

      // Arms and injects once after a mid-turn t3_thread_read call.
      expect(
        runHook({
          hookEventName: "PreInvocation",
          conversationId: "conv-read",
          artifactDirectoryPath: dir,
          invocationNum: 0,
          initialNumSteps: 5,
          lastUserInput: "看看进度",
        }),
      ).toEqual({});
      expect(
        runHook({
          hookEventName: "PreToolUse",
          conversationId: "conv-read",
          artifactDirectoryPath: dir,
          toolCall: { name: "mcp_t3-code_t3_thread_read" },
        }),
      ).toEqual({ decision: "allow" });
      expect(
        runHook({
          hookEventName: "PreInvocation",
          conversationId: "conv-read",
          artifactDirectoryPath: dir,
          invocationNum: 1,
          initialNumSteps: 5,
          lastUserInput: "看看进度",
        }).injectSteps?.[0]?.systemMessage?.systemMessage,
      ).toBe(COORDINATOR_BRIDGE_DIGEST_ANCHOR);

      const reviewHook = (payload: Record<string, unknown>) => runHook(payload, scriptPath, true);
      expect(reviewHook({ hookEventName: "SessionStart" })).toEqual({});
      expect(
        reviewHook({
          hookEventName: "PreInvocation",
          invocationNum: 0,
          initialNumSteps: 1,
          lastUserInput: "Delegated task finished.",
          artifactDirectoryPath: dir,
        }),
      ).toEqual({});
      for (const name of [
        "write_file",
        "spawn_agent",
        "swarm_create",
        "swarm_add",
        "run_workflow",
      ]) {
        expect(reviewHook({ hookEventName: "PreToolUse", toolCall: { name } }).decision).toBe(
          "deny",
        );
      }
      expect(
        reviewHook({ hookEventName: "PreToolUse", toolCall: { name: "read_file" } }).decision,
      ).toBe("allow");
      const workerScript = NodePath.join(dir, "worker.cjs");
      await NodeFSP.writeFile(workerScript, renderAntigravityCoordinatorHookScript(true), "utf8");
      for (const name of ["invoke_subagent", "swarm_create", "run_workflow", "spawn_agent"]) {
        expect(
          runHook({ hookEventName: "PreToolUse", toolCall: { name } }, workerScript),
        ).toMatchObject({ decision: "deny" });
      }
      for (const name of ["run_command", "write_to_file", "mcp_t3-code_delegate_task"]) {
        expect(
          runHook({ hookEventName: "PreToolUse", toolCall: { name } }, workerScript),
        ).toMatchObject({ decision: "allow" });
      }

      const hooks = JSON.parse(buildAntigravityCoordinatorHooksJson("node hook.cjs")) as Record<
        string,
        Record<string, unknown>
      >;
      expect(hooks["t3-coordinator-readonly"]).toMatchObject({
        enabled: true,
        PreInvocation: [{ type: "command", command: "node hook.cjs", timeout: 10 }],
        PreToolUse: [
          { matcher: "*", hooks: [{ type: "command", command: "node hook.cjs", timeout: 10 }] },
        ],
      });
      expect(hooks["t3-coordinator-readonly"]?.SessionStart).toBeUndefined();

      // PreToolUse denials append structured JSONL records for the ACP adapter to associate with the turn.
      const customDenialLogPath = NodePath.join(dir, ANTIGRAVITY_COORDINATOR_DENIAL_LOG_FILENAME);
      const deniedRaw = NodeChildProcess.execFileSync(process.execPath, [scriptPath], {
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          conversationId: "conv-deny-log",
          toolCall: {
            id: "tc-hook-1",
            name: "notion.notion-fetch",
            args: { id: "page-1" },
          },
        }),
        encoding: "utf8",
        env: { ...process.env, T3_COORDINATOR_DENIAL_LOG: customDenialLogPath },
      });
      const deniedResult = JSON.parse(deniedRaw) as { decision?: string; reason?: string };
      expect(deniedResult.decision).toBe("deny");
      expect(parseCoordinatorPolicyDenialText(deniedResult.reason ?? "")).toMatchObject({
        toolLabel: "notion.notion-fetch",
      });
      const loggedLines = (await NodeFSP.readFile(customDenialLogPath, "utf8")).trim().split("\n");
      expect(loggedLines).toHaveLength(1);
      expect(parseCoordinatorHookDenialLine(loggedLines[0]!)).toMatchObject({
        conversationId: "conv-deny-log",
        toolCallId: "tc-hook-1",
        toolLabel: "notion.notion-fetch",
      });

      // Missing conversationId omits conversationId (never fabricates "default") and records runId when provided.
      const isolatedLogPath = NodePath.join(dir, "coordinator-denials-run-a.jsonl");
      NodeChildProcess.execFileSync(process.execPath, [scriptPath], {
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          toolCall: { name: "search_web" },
        }),
        encoding: "utf8",
        env: {
          ...process.env,
          [ANTIGRAVITY_COORDINATOR_DENIAL_LOG_ENV]: isolatedLogPath,
          [ANTIGRAVITY_COORDINATOR_RUN_ID_ENV]: "run-isolated-a",
        },
      });
      const isolatedLines = (await NodeFSP.readFile(isolatedLogPath, "utf8")).trim().split("\n");
      expect(isolatedLines).toHaveLength(1);
      const parsedIsolated = parseCoordinatorHookDenialLine(isolatedLines[0]!);
      expect(parsedIsolated).toMatchObject({
        runId: "run-isolated-a",
        toolLabel: "search_web",
      });
      expect(parsedIsolated?.conversationId).toBeUndefined();
      // Legacy "default" conversationId is treated as unattributed (undefined).
      const legacyDefault = parseCoordinatorHookDenialLine(
        JSON.stringify({
          timestampMs: 123,
          conversationId: "default",
          toolLabel: "write_file",
          reason: "blocked",
        }),
      );
      expect(legacyDefault?.conversationId).toBeUndefined();
      expect(legacyDefault?.runId).toBeUndefined();
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});
