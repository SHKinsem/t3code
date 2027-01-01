import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChildThreadUserInput } from "@t3tools/client-runtime/state/thread-requests";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";

import { peerLinkEnvironment } from "~/state/peerLinks";
import { serverEnvironment } from "~/state/server";
import { render } from "../../../test/render";
import {
  LinkedThreadPendingQuestions,
  resolveLinkedProxyCoordinatorThreadId,
} from "./LinkedThreadPane";

const HOST_ENV = EnvironmentId.make("env-host");
const REMOTE_ENV = EnvironmentId.make("env-remote");
const REMOTE_THREAD_ID = ThreadId.make("thread-remote-worker");
const DELEGATING_COORD_ID = ThreadId.make("thread-real-coordinator");
const PANEL_THREAD_ID = ThreadId.make("thread-other-panel");

function makePendingUserInput(
  questions: ChildThreadUserInput["userInput"]["questions"],
): ChildThreadUserInput["userInput"] {
  return {
    requestId: RuntimeRequestId.make("req-linked-q1"),
    createdAt: "2026-12-21T10:00:00.000Z",
    responseCapability: "message",
    responseMode: "message",
    dismissible: false,
    triageState: "escalated_to_user",
    questions,
  };
}

it("prefers projection.thread.delegatedFrom on viaEnvironmentId over panelRef and falls back for remote L1 topics", () => {
  expect(
    resolveLinkedProxyCoordinatorThreadId({
      projection: {
        thread: {
          delegatedFrom: {
            environmentId: HOST_ENV,
            threadId: DELEGATING_COORD_ID,
            title: "Main Coordinator",
            projectId: ProjectId.make("proj-host"),
          },
        } as never,
      },
      panelRef: { environmentId: HOST_ENV, threadId: PANEL_THREAD_ID },
      viaEnvironmentId: HOST_ENV,
    }),
  ).toBe(DELEGATING_COORD_ID);

  // L2 child delegated by a remote L1 topic falls back to panelRef on viaEnvironmentId.
  expect(
    resolveLinkedProxyCoordinatorThreadId({
      projection: {
        thread: {
          delegatedFrom: {
            environmentId: REMOTE_ENV,
            threadId: ThreadId.make("remote-l1-topic"),
            title: "Remote Topic",
            projectId: ProjectId.make("proj-remote"),
          },
        } as never,
      },
      panelRef: { environmentId: HOST_ENV, threadId: PANEL_THREAD_ID },
      viaEnvironmentId: HOST_ENV,
    }),
  ).toBe(PANEL_THREAD_ID);

  expect(
    resolveLinkedProxyCoordinatorThreadId({
      projection: null,
      panelRef: null,
      viaEnvironmentId: HOST_ENV,
    }),
  ).toBeNull();
});

it("removes the card wrapper immediately after proxy submission and skips empty-question shells", async () => {
  using _perm = vi
    .spyOn(peerLinkEnvironment.answerPendingQuestion, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  using _config = vi.spyOn(serverEnvironment, "configValueAtom").mockReturnValue(
    Atom.make({
      environment: {
        platform: { os: "linux", arch: "x64" },
        capabilities: { linkPendingQuestionProxy: true },
      },
    }) as never,
  );
  const runProxy = vi
    .spyOn(peerLinkEnvironment.answerPendingQuestion, "run")
    .mockImplementation(() => Effect.succeed({ sequence: NonNegativeInt.make(42) }));

  try {
    // Empty questions array would make ChildUserInputCard return null -> no wrapper shell rendered.
    await using emptyScreen = await render(
      <LinkedThreadPendingQuestions
        proxyCoordinatorThreadId={DELEGATING_COORD_ID}
        pendingQuestions={[makePendingUserInput([])]}
        remoteThreadRef={{ environmentId: REMOTE_ENV, threadId: REMOTE_THREAD_ID }}
        linkedThreadTitleText="Remote Worker"
        viaEnvironmentId={HOST_ENV}
        label="GCP-DevBox"
        via="Laptop"
        visible
        onConnect={vi.fn()}
      />,
    );
    await expect
      .element(emptyScreen.getByTestId("linked-thread-pending-questions"))
      .not.toBeInTheDocument();

    const question = makePendingUserInput([
      {
        id: "env",
        header: "Target",
        question: "Deploy to staging?",
        multiSelect: false,
        options: [{ label: "Yes, staging", description: "Proceed with staging" }],
      },
    ]);
    await using screen = await render(
      <LinkedThreadPendingQuestions
        proxyCoordinatorThreadId={DELEGATING_COORD_ID}
        pendingQuestions={[question]}
        remoteThreadRef={{ environmentId: REMOTE_ENV, threadId: REMOTE_THREAD_ID }}
        linkedThreadTitleText="Remote Worker"
        viaEnvironmentId={HOST_ENV}
        label="GCP-DevBox"
        via="Laptop"
        visible
        onConnect={vi.fn()}
      />,
    );

    await expect.element(screen.getByTestId("linked-thread-pending-questions")).toBeVisible();
    await screen.getByRole("button", { name: /Yes, staging/ }).click();
    await screen.getByRole("button", { name: "Submit answer" }).click();

    expect(runProxy).toHaveBeenCalledTimes(1);
    expect(runProxy.mock.calls[0]?.[1]).toEqual({
      environmentId: HOST_ENV,
      input: {
        coordinatorThreadId: DELEGATING_COORD_ID,
        environmentId: REMOTE_ENV,
        threadId: REMOTE_THREAD_ID,
        requestId: RuntimeRequestId.make("req-linked-q1"),
        answers: { env: "Yes, staging" },
      },
    });

    // Submitting unmounts the card shell immediately instead of leaving an empty header frame.
    await expect
      .element(screen.getByTestId("linked-thread-pending-questions"))
      .not.toBeInTheDocument();
  } finally {
    runProxy.mockRestore();
  }
});
