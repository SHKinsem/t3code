import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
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
    { router: "/settings/threads" },
  );

  startWhatsNewSpotlight({
    anchor: "coordinator-profile-selector",
    targetPath: "/settings/threads",
    title: "Coordinator dispatch profiles",
    body: "Switch Economy, Balanced, or Turbo here.",
    fallbackHint: "Opened Threads settings.",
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
    { router: "/settings/threads" },
  );

  startWhatsNewSpotlight({
    anchor: "unrendered-hidden-anchor",
    targetPath: "/settings/threads",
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
  await expect.element(page.getByText("mod-v0.1.28")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Got it" }));
  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="dialog-popup"]')).toBeNull();
  });
  expect(getClientSettings().lastSeenModReleaseVersion).toBe("mod-v0.1.28");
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
    { router: "/settings/threads" },
  );

  startWhatsNewSpotlight({
    anchor: "coordinator-rollover",
    targetPath: "/settings/threads",
    title: "Coordinator rolling sessions",
    body: "Tune cold-cache rollover thresholds.",
    fallbackHint: "Opened Threads settings.",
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
