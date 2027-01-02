import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  getClientSettings,
} from "~/hooks/useSettings";
import {
  __resetWhatsNewStoreForTests,
  openWhatsNewHistory,
  startWhatsNewSpotlight,
} from "~/whatsNewStore";
import { render } from "../../../test/render";
import { AboutSettingsPanel } from "../settings/SettingsPanels";
import { ToastProvider } from "../ui/toast";
import { WhatsNewDialog } from "./WhatsNewDialog";
import { WhatsNewSpotlightOverlay } from "./WhatsNewSpotlightOverlay";

function setup() {
  __resetWhatsNewStoreForTests();
  __resetClientSettingsPersistenceForTests();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    lastSeenModReleaseVersion: "mod-v0.1.25",
  });
}

it("renders incremental release highlights, opens a static frosted spotlight, and lets target clicks pass through", async () => {
  setup();
  const onTargetClick = vi.fn();
  await using screen = await render(
    <ToastProvider>
      <div className="p-12">
        <button
          type="button"
          data-whats-new-target="boring-sidebar-grouping"
          onClick={onTargetClick}
        >
          Group sidebar control
        </button>
      </div>
      <WhatsNewDialog />
      <WhatsNewSpotlightOverlay resolveTimeoutMs={50} />
    </ToastProvider>,
    { router: "/settings/about", locale: "zh" },
  );

  openWhatsNewHistory("0.1.28");

  await expect.element(page.getByRole("dialog")).toBeVisible();
  await expect.element(page.getByText("mod-v0.1.28")).toBeVisible();
  await expect.element(page.getByText("mod-v0.1.26")).toBeVisible();

  // First "带我去看看" belongs to mod-v0.1.28's boring-sidebar-grouping anchor.
  await userEvent.click(page.getByRole("button", { name: "带我去看看" }).first());

  await expect.element(page.getByRole("dialog", { name: "功能引导" })).toBeVisible();
  expect(getClientSettings().lastSeenModReleaseVersion).toBe("mod-v0.1.28");

  const scrims = [
    ...document.querySelectorAll<HTMLElement>('[data-slot="whats-new-spotlight-scrim"]'),
  ];
  expect(scrims).toHaveLength(4);
  for (const scrim of scrims) {
    expect(scrim.classList.contains("dialog-backdrop")).toBe(true);
    expect(getComputedStyle(scrim).animationName).toBe("none");
  }

  const ring = document.querySelector<HTMLElement>('[data-slot="whats-new-spotlight-ring"]');
  expect(ring).not.toBeNull();
  expect(getComputedStyle(ring!).animationName).toBe("none");

  // Clicking the target control inside the crisp cutout fires its handler and clears the spotlight.
  await userEvent.click(screen.getByRole("button", { name: "Group sidebar control" }));
  expect(onTargetClick).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[data-slot="whats-new-spotlight"]')).toBeNull();
});

it("dismisses an active spotlight on Escape without leaving a scrim behind", async () => {
  setup();
  await using _screen = await render(
    <ToastProvider>
      <div className="p-12">
        <div data-whats-new-target="coordinator-profile-selector">Coordinator profiles</div>
      </div>
      <WhatsNewSpotlightOverlay resolveTimeoutMs={50} />
    </ToastProvider>,
    { router: "/settings/coordinator" },
  );

  startWhatsNewSpotlight({
    anchor: "coordinator-profile-selector",
    targetPath: "/settings/coordinator",
    title: "Coordinator dispatch profiles",
    body: "Switch Economy, Balanced, or Turbo here.",
    fallbackHint: "Opened Coordinator settings.",
  });

  await expect.element(page.getByRole("dialog", { name: "Feature highlight guide" })).toBeVisible();
  await userEvent.keyboard("{Escape}");

  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="whats-new-spotlight"]')).toBeNull();
  });
});

it("gracefully degrades to a non-blocking toast when the target anchor is missing", async () => {
  setup();
  await using _screen = await render(
    <ToastProvider>
      <div className="p-12">Settings page without anchor</div>
      <WhatsNewSpotlightOverlay resolveTimeoutMs={30} />
    </ToastProvider>,
    { router: "/settings/coordinator" },
  );

  startWhatsNewSpotlight({
    anchor: "unrendered-hidden-anchor",
    targetPath: "/settings/coordinator",
    title: "Advanced rules",
    body: "Hidden inside collapsed section.",
    fallbackHint: "Anchor unavailable in this view; expand Advanced rules.",
  });

  await expect
    .element(page.getByText("Anchor unavailable in this view; expand Advanced rules."))
    .toBeVisible();
  expect(document.querySelector('[data-slot="whats-new-spotlight"]')).toBeNull();
});

it("reopens What's New from AboutSettingsPanel and advances watermark on Got it", async () => {
  setup();
  await using screen = await render(
    <ToastProvider>
      <AboutSettingsPanel />
      <WhatsNewDialog />
    </ToastProvider>,
    { router: "/settings/about" },
  );

  await userEvent.click(screen.getByRole("button", { name: "View highlights" }));
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await expect.element(page.getByText("mod-v0.1.29")).toBeVisible();
  await expect.element(page.getByText("mod-v0.1.28")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Got it" }));
  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="dialog-popup"]')).toBeNull();
  });
  expect(getClientSettings().lastSeenModReleaseVersion).toBe("mod-v0.1.29");
});

it("dismisses an active spotlight when clicking an outer frosted scrim block", async () => {
  setup();
  await using _screen = await render(
    <ToastProvider>
      <div className="p-16">
        <div data-whats-new-target="coordinator-rollover">Coordinator rollover</div>
      </div>
      <WhatsNewSpotlightOverlay resolveTimeoutMs={50} />
    </ToastProvider>,
    { router: "/settings/coordinator" },
  );

  startWhatsNewSpotlight({
    anchor: "coordinator-rollover",
    targetPath: "/settings/coordinator",
    title: "Coordinator rolling sessions",
    body: "Tune cold-cache rollover thresholds.",
    fallbackHint: "Opened Coordinator settings.",
  });

  await expect.element(page.getByRole("dialog", { name: "Feature highlight guide" })).toBeVisible();
  const topScrim = document.querySelector<HTMLElement>(
    '[data-slot="whats-new-spotlight-scrim"][data-spotlight-side="top"]',
  );
  expect(topScrim).not.toBeNull();
  topScrim!.click();

  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="whats-new-spotlight"]')).toBeNull();
  });
});

it("rebinds the spotlight when the attached target is replaced by a new node and preserves click-through", async () => {
  setup();
  const onRealClick = vi.fn();

  function ReplacingTargetFixture() {
    const [phase, setPhase] = useState<"placeholder" | "real">("placeholder");
    return (
      <div className="space-y-4 p-12">
        <button type="button" onClick={() => setPhase("real")}>
          Swap target
        </button>
        {phase === "placeholder" ? (
          <section data-whats-new-target="coordinator-profile-selector" className="h-12 w-48">
            Loading profiles…
          </section>
        ) : (
          <section
            data-whats-new-target="coordinator-profile-selector"
            className="mt-8 h-32 w-80 p-4"
          >
            <button type="button" onClick={onRealClick}>
              Real profile action
            </button>
          </section>
        )}
      </div>
    );
  }

  await using screen = await render(
    <ToastProvider>
      <ReplacingTargetFixture />
      <WhatsNewSpotlightOverlay resolveTimeoutMs={50} />
    </ToastProvider>,
    { router: "/settings/coordinator" },
  );

  startWhatsNewSpotlight({
    anchor: "coordinator-profile-selector",
    targetPath: "/settings/coordinator",
    title: "Coordinator dispatch profiles",
    body: "Switch Economy, Balanced, or Turbo here.",
    fallbackHint: "Opened Coordinator settings.",
  });

  await expect.element(page.getByRole("dialog", { name: "Feature highlight guide" })).toBeVisible();
  const initialRingWidth = document
    .querySelector<HTMLElement>('[data-slot="whats-new-spotlight-ring"]')!
    .getBoundingClientRect().width;

  // Trigger React replacement of the placeholder section with the real taller/wider section.
  document.querySelector<HTMLButtonElement>("button")?.click();

  await expect.element(screen.getByRole("button", { name: "Real profile action" })).toBeVisible();
  await vi.waitFor(() => {
    const reboundRing = document.querySelector<HTMLElement>(
      '[data-slot="whats-new-spotlight-ring"]',
    );
    expect(reboundRing).not.toBeNull();
    expect(reboundRing!.getBoundingClientRect().width).toBeGreaterThan(initialRingWidth);
  });

  await userEvent.click(screen.getByRole("button", { name: "Real profile action" }));
  expect(onRealClick).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="whats-new-spotlight"]')).toBeNull();
  });
});

it("immediately clears the spotlight overlay when the attached target unmounts", async () => {
  setup();

  function UnmountingTargetFixture() {
    const [mounted, setMounted] = useState(true);
    return (
      <div className="space-y-4 p-12">
        <button type="button" data-testid="unmount-target" onClick={() => setMounted(false)}>
          Unmount target
        </button>
        {mounted ? (
          <div data-whats-new-target="coordinator-profile-selector" className="h-16 w-64">
            Coordinator profiles
          </div>
        ) : null}
      </div>
    );
  }

  await using _screen = await render(
    <ToastProvider>
      <UnmountingTargetFixture />
      <WhatsNewSpotlightOverlay resolveTimeoutMs={50} />
    </ToastProvider>,
    { router: "/settings/coordinator" },
  );

  startWhatsNewSpotlight({
    anchor: "coordinator-profile-selector",
    targetPath: "/settings/coordinator",
    title: "Coordinator dispatch profiles",
    body: "Switch Economy, Balanced, or Turbo here.",
    fallbackHint: "Opened Coordinator settings.",
  });

  await expect.element(page.getByRole("dialog", { name: "Feature highlight guide" })).toBeVisible();

  document.querySelector<HTMLButtonElement>('[data-testid="unmount-target"]')?.click();

  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="whats-new-spotlight"]')).toBeNull();
  });
});

it("waits out transient zero-sized targets and skips hidden duplicates instead of degrading early", async () => {
  setup();

  function DelayedVisibleTargetFixture() {
    const [visible, setVisible] = useState(false);
    return (
      <div className="space-y-4 p-12">
        <button type="button" data-testid="reveal-target" onClick={() => setVisible(true)}>
          Reveal
        </button>
        <div data-whats-new-target="delayed-anchor" style={{ display: "none" }}>
          Hidden duplicate
        </div>
        <div
          data-whats-new-target="delayed-anchor"
          style={visible ? { width: "240px", height: "48px" } : { width: 0, height: 0 }}
        >
          {visible ? "Visible target" : null}
        </div>
      </div>
    );
  }

  await using _screen = await render(
    <ToastProvider>
      <DelayedVisibleTargetFixture />
      <WhatsNewSpotlightOverlay resolveTimeoutMs={300} />
    </ToastProvider>,
    { router: "/settings/threads" },
  );

  startWhatsNewSpotlight({
    anchor: "delayed-anchor",
    targetPath: "/settings/threads",
    title: "Delayed target",
    body: "Waits until measurable.",
    fallbackHint: "Fallback should not fire early.",
  });

  // Still waiting, not degraded to toast yet.
  expect(document.querySelector('[data-slot="whats-new-spotlight"]')).toBeNull();
  expect(document.body.textContent).not.toContain("Fallback should not fire early.");

  document.querySelector<HTMLButtonElement>('[data-testid="reveal-target"]')?.click();

  await expect.element(page.getByRole("dialog", { name: "Feature highlight guide" })).toBeVisible();
  expect(document.body.textContent).not.toContain("Fallback should not fire early.");
});

it("navigates Coordinator What's New highlights directly to /settings/coordinator", async () => {
  setup();
  await using screen = await render(
    <ToastProvider>
      <div className="p-12">
        <div data-whats-new-target="coordinator-profile-selector" className="h-12 w-72">
          Auto Pace
        </div>
        <div data-whats-new-target="coordinator-rollover" className="mt-4 h-12 w-72">
          Coordinator rolling sessions
        </div>
      </div>
      <WhatsNewDialog />
      <WhatsNewSpotlightOverlay resolveTimeoutMs={50} />
    </ToastProvider>,
    { router: "/settings/about", locale: "zh" },
  );

  openWhatsNewHistory("0.1.28");
  await expect.element(page.getByRole("dialog")).toBeVisible();

  const buttons = page.getByRole("button", { name: "带我去看看" });
  // Highlight 0 is mod-v0.1.28 (boring-sidebar-grouping), highlight 1 is mod-v0.1.27 (coordinator-rollover),
  // highlight 2 is mod-v0.1.26 (coordinator-profile-selector).
  await userEvent.click(buttons.nth(1));

  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/settings/coordinator");
  });
  await expect.element(page.getByRole("dialog", { name: "功能引导" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="whats-new-spotlight"]')).toBeNull();
  });

  openWhatsNewHistory("0.1.28");
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "带我去看看" }).nth(2));

  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/settings/coordinator");
  });
  await expect.element(page.getByRole("dialog", { name: "功能引导" })).toBeVisible();
});
