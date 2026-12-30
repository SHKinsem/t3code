import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";

import { PeerActivity, remoteThreadActivity } from "./RemoteThreadActivity";

const remote = EnvironmentId.make("remote");
const host = EnvironmentId.make("local");
const runId = RunId.make("run");
const now = DateTime.makeUnsafe("2026-12-01T10:30:00Z");
function call(id: string, toolName: string, input: unknown = { environmentId: "remote" }) {
  return {
    id: TurnItemId.make(id),
    threadId: ThreadId.make("coordinator"),
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "running",
    title: null,
    startedAt: now,
    updatedAt: now,
    completedAt: null,
    type: "dynamic_tool",
    toolName,
    input,
  } as const satisfies OrchestrationV2TurnItem;
}

it("ignores passive probes and groups active operations until the connection resumes", async () => {
  const view = (items: OrchestrationV2TurnItem[]) => {
    const { peers } = remoteThreadActivity(items, runId, host);
    const calls = peers.get(remote);
    return calls ? (
      <PeerActivity
        calls={calls}
        environmentId={remote}
        onRetry={null}
        link={{ status: "unreachable", label: "Build box", hasWakeCommand: true }}
      />
    ) : null;
  };
  expect(
    view([
      call("status", "t3_environment_read"),
      call("list", "t3_environment_links"),
      call("capabilities", "orchestrator_capabilities"),
      call("local", "t3_thread_read", { environmentId: host }),
    ]),
  ).toBeNull();
  const first = call("read", "mcp__t3_code__t3_thread_read");
  const second = call("task", "t3-code.delegate_task", {
    args: { target: JSON.stringify({ environmentId: "remote" }) },
  });
  await using screen = await render(view([first, second]));
  await expect
    .element(screen.getByText("Waiting for Build box to wake. 2 requests share one wake attempt."))
    .toBeVisible();
  await screen.rerender(
    view([first, second].map((item) => ({ ...item, status: "completed", output: { ok: true } }))),
  );
  await expect.element(screen.getByText("Reconnected to Build box")).toBeVisible();
});

it("offers an explicit retry after a wake timeout, even on reconnect, but not on a tool error", async () => {
  const retry = vi.fn();
  const view = (message: string) => (
    <PeerActivity
      environmentId={remote}
      onRetry={retry}
      calls={[
        {
          ...call("read", "t3_thread_read"),
          status: "completed",
          output: { isError: true, content: [{ type: "text", text: message }] },
        },
      ]}
    />
  );
  await using screen = await render(
    view("Build box did not become reachable within 120s after running the wake command."),
  );
  await expect
    .element(
      screen.getByText("Timed out waiting for remote to wake. Check the connection and try again."),
    )
    .toBeVisible();
  expect(retry).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Draft wake retry" }).click();
  expect(retry).toHaveBeenCalledExactlyOnceWith("remote");
  await screen.rerender(view("Thread not found"));
  await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
});
