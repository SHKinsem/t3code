import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { Profiler } from "react";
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
        onOpenMainView={vi.fn()}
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
        onOpenMainView={vi.fn()}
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
        onOpenMainView={vi.fn()}
        onStop={vi.fn()}
        onWakeCheck={onWakeCheck}
      />,
    );

    await expect.element(screen.getByTestId("worker-wake-check-button")).toBeDisabled();
    expect(onWakeCheck).not.toHaveBeenCalled();
  });
});
