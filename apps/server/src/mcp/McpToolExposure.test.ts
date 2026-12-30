import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exposure from "./McpToolExposure.ts";

const caller = {
  threadId: ThreadId.make("worker"),
  providerSessionId: "worker-session",
  providerInstanceId: ProviderInstanceId.make("codex"),
  coordinatorWorker: true,
};
const tools = [
  { name: "t3_thread_read", description: "read", inputSchema: { type: "object" } },
  { name: "disabled_read", description: "read", inputSchema: {}, isEnabled: () => false },
];
it.effect(
  "uses proxy discovery only for the authenticated worker and leaves ordinary discovery dynamic",
  () =>
    Effect.gen(function* () {
      let changes = 0;
      const exposure = Exposure.make(
        () => tools,
        () =>
          Effect.sync(() => {
            changes++;
          }),
        {
          search: (_, query) =>
            Effect.succeed(
              query === "notion"
                ? [
                    {
                      name: "mcp:notion/find",
                      inputSchema: { type: "object" },
                      description: "Find notes",
                    },
                  ]
                : [],
            ),
        },
      );
      for (const hidden of [
        "delegate_task",
        "orchestrator_capabilities",
        "task_status",
        "t3_thread_read",
      ]) {
        expect(Exposure.WORKER_DIRECT_TOOLS.has(hidden)).toBe(false);
      }
      expect(yield* exposure.search(caller.providerSessionId, "read", { caller })).toEqual({
        tools: [tools[0]],
      });
      expect(yield* exposure.search(caller.providerSessionId, "notion", { caller })).toMatchObject({
        tools: [{ name: "mcp:notion/find" }],
      });
      expect(yield* exposure.search("other", "notion", { caller })).toEqual({ tools: [] });
      expect(
        yield* exposure.search(caller.providerSessionId, "notion", {
          caller: { ...caller, coordinator: true },
        }),
      ).toEqual({ tools: [] });
      expect(changes).toBe(0);
      expect(yield* exposure.search("manual", "read")).toEqual({
        tools: [{ name: "t3_thread_read", description: "read" }],
      });
      expect(changes).toBe(1);
      expect(exposure.isListed("manual", "t3_thread_read")).toBe(true);
      expect(exposure.isListed("other", "t3_thread_read")).toBe(false);
    }),
);
