import type {
  ChildThreadApproval,
  ChildThreadUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  respond: vi.fn(),
  approvalsAtom: null as unknown,
  questionsAtom: null as unknown,
  detailsAtom: null as unknown,
}));

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock(import("../ChatMarkdown"), () => ({
  default: (({ text }: { text: string }) => <p>{text}</p>) as never,
}));
vi.mock("../../state/threads", async (original) => ({
  ...(await original<typeof import("../../state/threads")>()),
  childThreadApprovalsAtom: () => state.approvalsAtom,
  childThreadUserInputsAtom: () => state.questionsAtom,
  environmentThreadDetails: { pendingRequestsAtom: () => state.detailsAtom },
  threadEnvironment: { respondToApproval: {} },
}));

import { ChildThreadRequests } from "./ChildThreadApprovals";

function setup() {
  state.respond.mockReset();
  state.respond
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Child environment offline"))))
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  const thread = {
    environmentId: EnvironmentId.make("child-env"),
    threadId: ThreadId.make("child"),
  };
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([
    {
      thread,
      title: "Compile task",
      approval: {
        requestId: RuntimeRequestId.make("approval"),
        requestKind: "command",
        detail: "Run compiler",
        createdAt: "2026-11-01T00:00:00.000Z",
        responseCapability: "live",
      },
    },
  ]);
  state.questionsAtom = Atom.make([]);
  state.detailsAtom = Atom.make(null);
  return thread;
}

it("opens a worker from the title without collapsing its approval controls", async () => {
  const thread = setup();
  const inspect = vi.fn();
  await using screen = await render(
    <ChildThreadRequests threadRef={thread} onInspectThread={inspect} />,
  );
  await screen.getByRole("button", { name: "Compile task", exact: true }).click();
  await screen.getByRole("button", { name: "Open Compile task" }).click();
  expect(inspect).toHaveBeenCalledWith(thread);
  await expect.element(screen.getByText("Run compiler")).toBeVisible();
});

it("shows a failed decision and clears the error when the user retries", async () => {
  const thread = setup();
  await using screen = await render(
    <ChildThreadRequests threadRef={thread} onOpenThread={() => {}} />,
  );
  await expect.element(screen.getByText("Run compiler")).not.toBeVisible();
  await screen.getByRole("button", { name: /Compile task/ }).click();
  await expect.element(screen.getByText("Run compiler")).toBeVisible();
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  expect(state.respond).toHaveBeenCalledWith({
    environmentId: thread.environmentId,
    input: { threadId: thread.threadId, requestId: "approval", decision: "accept" },
  });
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Child environment offline");
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it("deduplicates a replayed worker question and keeps the choice until explicit submit", async () => {
  const thread = setup();
  const entry: ChildThreadUserInput = {
    thread,
    title: "Choose build",
    userInput: {
      requestId: RuntimeRequestId.make("build"),
      createdAt: "2026-11-01T00:01:00.000Z",
      responseCapability: "live",
      dismissible: false,
      questions: [
        {
          id: "variant",
          header: "Target",
          question: "Which build?",
          multiSelect: false,
          options: [
            { label: "Debug", description: "Include symbols" },
            { label: "Release", description: "Optimized" },
          ],
        },
      ],
    },
  };
  state.respond.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.questionsAtom = Atom.make([entry]);
  state.detailsAtom = Atom.make({ approvals: [], userInputs: [entry.userInput] });
  await using screen = await render(
    <ChildThreadRequests
      threadRef={thread}
      extraPendingThreads={[
        { thread, title: entry.title, hasPendingApprovals: false, hasPendingUserInput: true },
      ]}
    />,
  );
  await expect.element(screen.getByText("Needs your attention · 2")).toBeVisible();
  const question = screen.getByRole("button", { name: /Choose build/ });
  await question.click();
  const choice = screen.getByRole("button", { name: /Debug/ });
  await choice.click();
  await screen.getByRole("button", { name: /Compile task/ }).click();
  await question.click();
  await expect.element(choice).toHaveAttribute("aria-pressed", "true");
  expect(state.respond).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Submit answer" }).click();
  expect(state.respond).toHaveBeenCalledExactlyOnceWith({
    environmentId: thread.environmentId,
    input: { threadId: thread.threadId, requestId: "build", answers: { variant: "Debug" } },
  });
});
