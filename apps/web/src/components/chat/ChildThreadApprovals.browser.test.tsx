import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ChildThreadApproval,
  ChildThreadUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";

import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  respond: vi.fn(),
  respondProxy: vi.fn(),
  connect: vi.fn(),
  proxyPermittedAtom: null as unknown,
  proxyHostConfigAtom: null as unknown,
  approvalsAtom: null as unknown,
  questionsAtom: null as unknown,
  detailsAtom: null as unknown,
}));

const PROXY_COMMAND = vi.hoisted(() => ({
  kind: "answerPendingQuestion",
  permissionAtom: () => state.proxyPermittedAtom,
}));

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === PROXY_COMMAND ? state.respondProxy : state.respond,
}));
vi.mock("~/state/peerLinks", async (original) => ({
  ...(await original<typeof import("~/state/peerLinks")>()),
  peerLinkEnvironment: {
    answerPendingQuestion: PROXY_COMMAND,
  },
}));
vi.mock("~/state/server", async (original) => ({
  ...(await original<typeof import("~/state/server")>()),
  serverEnvironment: {
    configValueAtom: () => state.proxyHostConfigAtom,
  },
}));
vi.mock("~/state/linkedThreadView", async (original) => ({
  ...(await original<typeof import("~/state/linkedThreadView")>()),
  useConnectLinkedEnvironment: () => ({
    state: { phase: "idle" as const },
    connect: state.connect,
    addWithCode: vi.fn(),
  }),
}));
vi.mock(import("../ChatMarkdown"), () => ({
  default: (({ text }: { text: string }) => <p>{text}</p>) as never,
}));
vi.mock("../../state/threads", async (original) => ({
  ...(await original<typeof import("../../state/threads")>()),
  childThreadApprovalsAtom: () => state.approvalsAtom,
  childThreadUserInputsAtom: () => state.questionsAtom,
  environmentThreadDetails: { pendingRequestsAtom: () => state.detailsAtom },
  threadEnvironment: { respondToApproval: {}, respondToUserInput: {}, dismissUserInput: {} },
}));

import { ChildThreadRequests } from "./ChildThreadApprovals";

function setup() {
  state.respond.mockReset();
  state.respondProxy.mockReset().mockResolvedValue(AsyncResult.success({ sequence: 1 }));
  state.connect.mockReset().mockResolvedValue({ type: "idle" });
  state.proxyPermittedAtom = Atom.make(true);
  state.proxyHostConfigAtom = Atom.make({
    environment: { capabilities: { linkPendingQuestionProxy: true } },
  });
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
  const question = screen.getByRole("button", { name: "Choose build", exact: true });
  await question.click();
  const choice = screen.getByRole("button", { name: /Debug/ });
  await userEvent.keyboard("1");
  await expect.element(choice).toHaveAttribute("aria-pressed", "true");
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

it("keeps review silent and exposes one source and one recommendation for the original request", async () => {
  const thread = setup();
  const inspect = vi.fn();
  const entry: ChildThreadUserInput = {
    thread,
    title: "Build",
    userInput: {
      requestId: RuntimeRequestId.make("build"),
      createdAt: "2026-11-01T00:01:00.000Z",
      responseCapability: "live",
      dismissible: false,
      triageState: "escalated_to_user",
      triageCoordinator: { threadId: ThreadId.make("topic"), title: "Deploy" },
      coordinatorRecommendation: { optionIndex: 1, reason: "Keep symbols" },
      questions: [
        {
          id: "variant",
          header: "Target",
          question: "Which build?",
          multiSelect: false,
          options: [
            { label: "Release", description: "Fast" },
            { label: "Debug", description: "Include symbols" },
          ],
        },
      ],
    },
  };
  state.approvalsAtom = Atom.make([]);
  state.questionsAtom = Atom.make([
    entry,
    {
      ...entry,
      title: "Hidden",
      userInput: {
        ...entry.userInput,
        requestId: RuntimeRequestId.make("hidden"),
        triageState: "awaiting_coordinator",
      },
    },
  ]);
  await using screen = await render(
    <ChildThreadRequests threadRef={thread} onInspectThread={inspect} />,
  );
  await expect.element(screen.getByText("Needs your attention · 1")).toBeVisible();
  await expect.element(screen.getByText("View thread")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Open Deploy · Build" }).click();
  expect(inspect).toHaveBeenCalledExactlyOnceWith(thread);
  await screen.getByRole("button", { name: "Use recommendation" }).click();
  await expect
    .element(screen.getByRole("button", { name: /Debug/ }))
    .toHaveAttribute("aria-pressed", "true");
  await screen.getByRole("textbox").fill("3");
  await userEvent.keyboard("{Alt>}1{/Alt}");
  await expect
    .element(screen.getByRole("button", { name: /Release/ }))
    .toHaveAttribute("aria-pressed", "true");
});

it("answers an escalated pure PeerLink remote question through the coordinator host and degrades on legacy hosts", async () => {
  setup();
  const hostEnv = EnvironmentId.make("env-host");
  const coordinatorRef = {
    environmentId: hostEnv,
    threadId: ThreadId.make("coord-main"),
  };
  const remoteThread = {
    environmentId: EnvironmentId.make("env-remote"),
    threadId: ThreadId.make("remote-worker"),
  };
  const escalatedQuestion: ChildThreadUserInput["userInput"] = {
    requestId: RuntimeRequestId.make("req-remote-q"),
    createdAt: "2026-12-21T10:00:00.000Z",
    responseCapability: "live",
    dismissible: false,
    triageState: "escalated_to_user",
    coordinatorRecommendation: { optionIndex: 0, reason: "Fastest path" },
    questions: [
      {
        id: "target",
        header: "Deploy",
        question: "Ship to staging or prod?",
        multiSelect: false,
        options: [
          { label: "Staging", description: "Safe rollout" },
          { label: "Prod", description: "Immediate release" },
        ],
      },
    ],
  };
  state.approvalsAtom = Atom.make([]);
  state.questionsAtom = Atom.make([]);

  const extraPending = [
    {
      thread: remoteThread,
      title: "Remote Worker",
      hasPendingApprovals: false,
      hasPendingUserInput: true,
      linked: {
        via: hostEnv,
        label: "GCP-DevBox",
        pending: { approvals: [], userInputs: [escalatedQuestion] },
      },
    },
  ];

  await using screen = await render(
    <ChildThreadRequests threadRef={coordinatorRef} extraPendingThreads={extraPending} />,
  );

  await expect.element(screen.getByText("Needs your attention · 1")).toBeVisible();
  // Capable host lets the user answer directly without showing Connect to respond.
  await expect
    .element(screen.getByRole("button", { name: "Connect to respond" }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: /Staging/ }).click();
  await screen.getByRole("button", { name: "Submit answer" }).click();

  expect(state.respondProxy).toHaveBeenCalledExactlyOnceWith({
    environmentId: hostEnv,
    input: {
      coordinatorThreadId: coordinatorRef.threadId,
      environmentId: remoteThread.environmentId,
      threadId: remoteThread.threadId,
      requestId: escalatedQuestion.requestId,
      answers: { target: "Staging" },
    },
  });
  expect(state.respond).not.toHaveBeenCalled();

  // Legacy host without linkPendingQuestionProxy degrades gracefully and offers Connect to respond.
  state.proxyHostConfigAtom = Atom.make({
    environment: { capabilities: {} },
  });
  await using legacyScreen = await render(
    <ChildThreadRequests threadRef={coordinatorRef} extraPendingThreads={extraPending} />,
  );
  await expect
    .element(
      legacyScreen.getByText(
        "Update the host environment or connect directly to answer this question.",
      ),
    )
    .toBeVisible();
  await expect
    .element(legacyScreen.getByRole("button", { name: "Connect to respond" }))
    .toBeVisible();
  await expect.element(legacyScreen.getByRole("button", { name: "Submit answer" })).toBeDisabled();
});
