import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId, NodeId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { Profiler } from "react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { environmentSession } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import { vcsEnvironment } from "~/state/vcs";
import { CoordinatorHubContext, CoordinatorWorkersContext } from "./CoordinatorHubContext";
import { ThreadContextChip } from "../ThreadContextChip";
import { CoordinatorWorkerCard } from "./CoordinatorWorkerCard";
import type { CoordinatorWorkerCardModel } from "./coordinatorHub.logic";

function makeCard(overrides: Partial<CoordinatorWorkerCardModel> = {}): CoordinatorWorkerCardModel {
  return {
    id: "env-local:thread-worker-1",
    threadRef: {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread-worker-1"),
    },
    title: "Build firmware",
    column: "running",
    attentionKind: null,
    watchdogAlert: {
      silentSince: "2026-12-20T10:00:00.000Z",
      alertedAt: "2026-12-20T11:00:00.000Z",
      wakeCount: 3,
      exhausted: true,
      lastWakeAt: "2026-12-20T11:00:00.000Z",
    },
    peerOfflineAlert: null,
    active: true,
    isDelegatedByCoordinator: true,
    isRemote: false,
    remoteEnvironmentLabel: null,
    remoteConnectionState: null,
    delegatedFrom: null,
    providerInstanceId: "antigravity",
    modelSlug: "gemini-3-pro",
    branch: "feat/watchdog",
    worktreePath: null,
    summary: "Running build script",
    updatedAt: "2026-12-20T10:00:00.000Z",
    startedAt: "2026-12-20T09:55:00.000Z",
    completedAt: null,
    status: "waiting",
    hasDiffTarget: true,
    pullRequestCount: 0,
    childShell: null,
    subagent: null,
    ...overrides,
  };
}

it("keeps closed Hub quotes independent of worker updates and guards a pending board stop", async () => {
  const card = makeCard();
  const ref = card.threadRef!;
  const pending = Promise.withResolvers<void>();
  const stop = vi.fn(() => pending.promise);
  const renders = vi.fn();
  const quote = (
    <CoordinatorHubContext value={{ coordinatorRef: null, openWorker: vi.fn() }}>
      <Profiler id="quote" onRender={renders}>
        <ThreadContextChip record={{ ...ref, title: card.title }} unreadable />
      </Profiler>
    </CoordinatorHubContext>
  );
  const board = (summary: string) => (
    <CoordinatorWorkersContext
      value={{ cards: [{ ...card, summary }], operable: new Set([ref.environmentId]), stop }}
    >
      {quote}
    </CoordinatorWorkersContext>
  );
  await using screen = await render(board("Initial progress"));
  const pill = screen.getByRole("button", { name: "Open Build firmware" });
  await expect.element(pill).toHaveAttribute("data-state", "invalid");
  expect(pill.element().getAttribute("aria-description")).toContain("can't read it");
  renders.mockClear();
  await screen.rerender(board("Latest progress"));
  expect(renders).not.toHaveBeenCalled();
  await userEvent.hover(pill);
  await expect.element(page.getByText("Latest progress")).toBeVisible();
  await expect.element(page.getByText(/can't read it/)).toBeVisible();
  const button = page.getByRole("button", { name: "Stop", exact: true });
  await button.click();
  expect(stop).toHaveBeenCalledTimes(1);
  await expect.element(button).not.toBeInTheDocument();
  await userEvent.hover(pill);
  await expect.element(button).toBeDisabled();
  await act(async () => {
    pending.resolve();
    await pending.promise;
  });
  await expect.element(button).toBeEnabled();
});

it("folds a topic review into the card with one scoped link and its original report", async () => {
  const parent = makeCard().threadRef!;
  const openWorker = vi.fn();
  const onInspectThread = vi.fn();
  const remoteChild = {
    environmentId: EnvironmentId.make("peer"),
    threadId: ThreadId.make("check"),
    label: "Box",
    title: "Audit",
  };
  const commitSha = "1".repeat(40);
  const reviewer = { instanceId: ProviderInstanceId.make("antigravity"), model: "neon" };
  const now = DateTime.makeUnsafe("2026-12-21T12:00:00.000Z");
  const task: OrchestrationV2Subagent = {
    assignment: {
      parent,
      depth: 2,
      review: {
        commitSha,
        reviewer,
        implementer: { instanceId: ProviderInstanceId.make("codex"), model: "astra" },
      },
    },
    id: NodeId.make("review"),
    threadId: parent.threadId,
    runId: null,
    parentNodeId: NodeId.make("origin"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("antigravity"),
    providerInstanceId: reviewer.instanceId,
    providerThreadId: null,
    childThreadId: null,
    remoteChild,
    nativeTaskRef: null,
    prompt: "Review",
    title: "Audit",
    model: "neon",
    executedModel: "neon-high",
    status: "completed",
    result: null,
    report: { verdict: "pass", p0: 0, p1: 0, notes: "Exact report" },
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  };
  using _session = vi
    .spyOn(environmentSession, "sessionStateAtom")
    .mockReturnValue(
      Atom.make(
        AsyncResult.success({ authenticated: true, permissions: [AuthFilesystemReadScope] }),
      ) as never,
    );
  using worktree = vi
    .spyOn(environmentThreadDetails, "worktreePathAtom")
    .mockReturnValue(Atom.make("/topic"));
  using status = vi
    .spyOn(vcsEnvironment, "status")
    .mockReturnValue(
      Atom.make(
        AsyncResult.success({ isRepo: true, headSha: commitSha, hasWorkingTreeChanges: false }),
      ) as never,
    );
  const card = (linked: boolean) => (
    <CoordinatorHubContext value={{ coordinatorRef: null, openWorker }}>
      <CoordinatorWorkerCard
        card={makeCard({
          watchdogAlert: null,
          remoteConnectionState: linked ? "linked" : null,
          isRemote: linked,
          topicTasks: linked ? [{ ...task, reviewHead: commitSha }] : [task],
        })}
        providerEntry={undefined}
        selected={false}
        stopping={false}
        waking={false}
        canOperate
        canWakeCheck
        onInspectDiff={vi.fn()}
        onInspectThread={onInspectThread}
        onStop={vi.fn()}
        onWakeCheck={vi.fn()}
      />
    </CoordinatorHubContext>
  );
  await using screen = await render(card(true));
  const toggle = screen.getByRole("button", { name: "Subtasks (1)" });
  const link = screen.getByRole("button", { name: "Audit" });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText(/Review passed · 11111111/)).toBeVisible();
  await expect.element(link).not.toBeInTheDocument();
  await toggle.click();
  await screen.getByText(/Original review/).click();
  await expect.element(screen.getByText(commitSha)).toBeVisible();
  await expect.element(screen.getByText(/Exact report/)).toBeVisible();
  await link.click();
  expect(openWorker).toHaveBeenCalledExactlyOnceWith({
    environmentId: remoteChild.environmentId,
    threadId: remoteChild.threadId,
  });
  expect(onInspectThread).not.toHaveBeenCalled();
  await toggle.click();
  await expect.element(link).not.toBeInTheDocument();
  expect(worktree).not.toHaveBeenCalled();
  expect(status).not.toHaveBeenCalled();
  await screen.rerender(card(false));
  expect(worktree).toHaveBeenCalledWith(parent);
  expect(status).toHaveBeenCalledWith({
    environmentId: parent.environmentId,
    input: { cwd: "/topic" },
  });
  await expect.element(screen.getByText(/Review passed · 11111111/)).toBeVisible();
});

describe("CoordinatorWorkerCard watchdog alert", () => {
  it("renders static stuck alert and triggers one-click wake check in Chinese locale", async () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-20T11:05:00.000Z"));
    const onWakeCheck = vi.fn();
    const onInspectThread = vi.fn();
    const card = makeCard({
      delegatedFrom: {
        environmentId: EnvironmentId.make("parent"),
        threadId: ThreadId.make("coordinator"),
        title: "Coordinator",
        role: "design",
        icon: "cpu",
      },
    });

    await using screen = await render(
      <CoordinatorWorkerCard
        card={card}
        providerEntry={undefined}
        selected={false}
        stopping={false}
        waking={false}
        canOperate
        canWakeCheck
        onInspectDiff={vi.fn()}
        onInspectThread={onInspectThread}
        onStop={vi.fn()}
        onWakeCheck={onWakeCheck}
      />,
      { locale: "zh" },
    );

    expect(screen.container.querySelector('[data-worker-icon="cpu"]')).not.toBeNull();
    const alert = screen.getByTestId("worker-watchdog-alert");
    await expect.element(alert).toBeVisible();
    await expect.element(screen.getByText("可能卡住（已静默 65 分钟）")).toBeVisible();
    expect(
      screen.container.querySelector(".animate-status-pulse, .animate-pulse, .animate-spin"),
    ).toBeNull();

    const button = screen.getByTestId("worker-wake-check-button");
    await expect.element(button).toBeEnabled();
    await expect.element(button).toHaveTextContent("唤醒检查");
    await userEvent.click(button);

    expect(onWakeCheck).toHaveBeenCalledTimes(1);
    expect(onWakeCheck).toHaveBeenCalledWith(card);
    expect(onInspectThread).not.toHaveBeenCalled();
  });

  it("disables wake check button when environment is offline or permission is denied", async () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-20T11:00:00.000Z"));
    const onWakeCheck = vi.fn();

    const offlineCard = makeCard({
      isRemote: true,
      remoteEnvironmentLabel: "GCP-DevBox",
      remoteConnectionState: "offline",
    });

    await using screen = await render(
      <CoordinatorWorkerCard
        card={offlineCard}
        providerEntry={undefined}
        selected={false}
        stopping={false}
        waking={false}
        canOperate
        canWakeCheck
        onInspectDiff={vi.fn()}
        onInspectThread={vi.fn()}
        onStop={vi.fn()}
        onWakeCheck={onWakeCheck}
      />,
    );

    await expect.element(screen.getByText("Possibly stuck (silent for 60m)")).toBeVisible();
    await expect.element(screen.getByTestId("worker-wake-check-button")).toBeDisabled();

    await screen.rerender(
      <CoordinatorWorkerCard
        card={makeCard()}
        providerEntry={undefined}
        selected={false}
        stopping={false}
        waking={false}
        canOperate={false}
        canWakeCheck={false}
        onInspectDiff={vi.fn()}
        onInspectThread={vi.fn()}
        onStop={vi.fn()}
        onWakeCheck={onWakeCheck}
      />,
    );

    await expect.element(screen.getByTestId("worker-wake-check-button")).toBeDisabled();
    expect(onWakeCheck).not.toHaveBeenCalled();
  });

  it("renders remote peer offline alert with duration in English and Chinese and clears on recovery", async () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-20T10:04:30.000Z"));
    const offlineAlert = {
      unreachableSince: "2026-12-20T10:00:00.000Z",
      alertedAt: "2026-12-20T10:03:00.000Z",
      failureCount: 5,
      reason: "unreachable",
    };
    const peerCard = makeCard({
      watchdogAlert: null,
      peerOfflineAlert: offlineAlert,
      isRemote: true,
      remoteEnvironmentLabel: "GCP-DevBox",
      remoteConnectionState: "linked",
      title: "Renamed remote task",
    });

    await using screenEn = await render(
      <CoordinatorWorkerCard
        card={peerCard}
        providerEntry={undefined}
        selected={false}
        stopping={false}
        waking={false}
        canOperate
        canWakeCheck={false}
        onInspectDiff={vi.fn()}
        onInspectThread={vi.fn()}
        onStop={vi.fn()}
        onWakeCheck={vi.fn()}
      />,
    );
    await expect.element(screenEn.getByText("Renamed remote task")).toBeVisible();
    await expect.element(screenEn.getByTestId("worker-peer-offline-alert")).toBeVisible();
    await expect
      .element(screenEn.getByTestId("worker-peer-offline-alert"))
      .toHaveTextContent("Remote offline / awaiting wake (4m)");

    // Clearing peerOfflineAlert on recovery removes the warning banner cleanly.
    await screenEn.rerender(
      <CoordinatorWorkerCard
        card={{ ...peerCard, peerOfflineAlert: null }}
        providerEntry={undefined}
        selected={false}
        stopping={false}
        waking={false}
        canOperate
        canWakeCheck={false}
        onInspectDiff={vi.fn()}
        onInspectThread={vi.fn()}
        onStop={vi.fn()}
        onWakeCheck={vi.fn()}
      />,
    );
    await expect.element(screenEn.getByTestId("worker-peer-offline-alert")).not.toBeInTheDocument();

    await using screenZh = await render(
      <CoordinatorWorkerCard
        card={peerCard}
        providerEntry={undefined}
        selected={false}
        stopping={false}
        waking={false}
        canOperate
        canWakeCheck={false}
        onInspectDiff={vi.fn()}
        onInspectThread={vi.fn()}
        onStop={vi.fn()}
        onWakeCheck={vi.fn()}
      />,
      { locale: "zh" },
    );
    await expect
      .element(screenZh.getByTestId("worker-peer-offline-alert"))
      .toHaveTextContent("远端离线 / 待唤醒（4 分钟）");
  });
});
