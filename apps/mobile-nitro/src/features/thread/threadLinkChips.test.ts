import type { EnvCodeResolution } from "@t3tools/client-runtime/state/env-links";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expandShortEnvLinks } from "@t3tools/shared/envLinksCopy";
import { expandShortThreadLinks } from "@t3tools/shared/threadLinksCopy";
import { messageLinkMenuItems, messageLinkTarget } from "./messageLinks.ts";
import { themeColorContrastRatio } from "@t3tools/shared/mobileTheme";
import { describe, expect, it } from "vite-plus/test";
import {
  mentionedSkills,
  mentionLinkPattern,
  mentionLinksJson,
  mentionLinkTarget,
} from "./mentionLinks.logic.ts";
import {
  ENV_CHIP_ICON,
  ENV_CHIP_OFFLINE_ACCENT,
  ENV_CHIP_SERVER_OFF_ICON,
  ENV_CHIP_UNLINKED_ICON,
  ENV_CHIP_WAKE_ACCENT,
  liveThreadLinkMarkdown,
  messageChipColor,
  messageTextColor,
  THREAD_CHIP_ACCENT,
  threadLinkEntries,
  threadLinkKey,
  type ThreadLinkTitle,
} from "./threadLinkChips.logic.ts";

const environmentId = EnvironmentId.make("env-a");
const resolve = (message: unknown) => String(message);
const look = { color: "#009c96", fontFamily: "" };

function titles(entries: Record<string, ThreadLinkTitle>) {
  return new Map(
    Object.entries(entries).map(([threadId, title]) => [
      threadLinkKey({ environmentId, threadId: ThreadId.make(threadId) }),
      title,
    ]),
  );
}

describe("thread link chips", () => {
  it("opens a short link with the current title and canonical ids", () => {
    const ref = { environmentId, threadId: ThreadId.make("child") };
    const expanded = expandShortThreadLinks("[old](t3://abc123)", () => ref);
    const live = liveThreadLinkMarkdown(
      expanded,
      environmentId,
      titles({ child: "New title" }),
      resolve as never,
    );
    expect(live).toBe("[New title](t3-thread://v2/env-a/child)");
    expect(messageLinkTarget(threadLinkEntries(live, look)[0]!.url)).toMatchObject({
      kind: "thread",
      link: ref,
    });
    expect(messageLinkTarget("t3://abc123")).toEqual({ kind: "none" });
  });
  it("writes a link with its thread's current title and gives that link a chip entry", () => {
    const live = liveThreadLinkMarkdown(
      "See [old name](t3-thread://v1/t1) and <t3-thread://v1/t2>.",
      environmentId,
      titles({ t1: "Fix the build", t2: "Ship it" }),
      resolve as never,
    );
    expect(live).toBe("See [Fix the build](t3-thread://v1/t1) and [Ship it](t3-thread://v1/t2).");
    expect(threadLinkEntries(live, look).map((entry) => entry.url)).toEqual([
      "t3-thread://v1/t1",
      "t3-thread://v1/t2",
    ]);
  });

  it("leaves a thread nobody can name as plain text, with no chip", () => {
    const live = liveThreadLinkMarkdown(
      "Gone: <t3-thread://v1/t9> and [docs](https://example.com).",
      environmentId,
      titles({}),
      resolve as never,
    );
    expect(live).not.toContain("t3-thread://");
    expect(threadLinkEntries(live, look)).toEqual([]);
  });

  it("renders expanded environment shortcodes as environment chips and degrades unlinked ones", () => {
    const expanded = expandShortEnvLinks(
      "Run on t3://env/k9x2m4 and old t3://env/u1n2l3",
      (link) =>
        link.code === "k9x2m4"
          ? { kind: "environment", environmentId, label: "GCP-DevBox" }
          : { kind: "unlinked", code: link.code, label: "OldBox (unlinked)" },
      resolve as never,
    );
    const entries = threadLinkEntries(expanded, {
      ...look,
      envColor: "#3f9a4f",
      unlinkedEnvColor: "#7f8793",
    });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      url: "t3-env://v1/env-a",
      icon: ENV_CHIP_ICON,
      color: "#3f9a4f",
    });
    expect(entries[1]).toMatchObject({
      url: "t3-env://unlinked/u1n2l3",
      icon: ENV_CHIP_UNLINKED_ICON,
      color: "#7f8793",
    });
    const activeTarget = messageLinkTarget(entries[0]!.url);
    expect(activeTarget).toEqual({
      kind: "environment",
      link: { kind: "environment", environmentId },
    });
    expect(messageLinkMenuItems(activeTarget, null)).toEqual(["open-environment", "copy-env-link"]);
    expect(messageLinkTarget("t3://env/k9x2m4")).toEqual({ kind: "none" });
  });

  it("applies wake/offline status colors and device icons when env resolutions are supplied", () => {
    const gcpId = EnvironmentId.make("env-gcp");
    const desktopId = EnvironmentId.make("env-desktop");
    const oldId = EnvironmentId.make("env-old");
    const markdown =
      "Check [GCP](t3-env://v1/env-gcp), [Desktop](t3-env://v1/env-desktop), and [Old](t3-env://unlinked/abc123/env-old).";
    const resolutions = new Map<string, EnvCodeResolution>([
      [
        "t3-env://v1/env-gcp",
        {
          status: "resolved",
          code: "k9x2m4",
          shortHref: "t3://env/k9x2m4",
          canonicalHref: "t3-env://v1/env-gcp",
          environmentId: gcpId,
          realLabel: "GCP-DevBox",
          isViewerLocal: false,
          role: "linked",
          onlineStatus: "wake",
          machine: "cloud",
          os: "linux",
          active: true,
          savedInCatalog: true,
          hasWakeCommand: true,
        },
      ],
      [
        "t3-env://v1/env-desktop",
        {
          status: "resolved",
          code: "d1e2s3",
          shortHref: "t3://env/d1e2s3",
          canonicalHref: "t3-env://v1/env-desktop",
          environmentId: desktopId,
          realLabel: "Desktop",
          isViewerLocal: false,
          role: "linked",
          onlineStatus: "offline",
          machine: "desktop",
          os: "windows",
          active: true,
          savedInCatalog: true,
          hasWakeCommand: false,
        },
      ],
      [
        "t3-env://unlinked/abc123/env-old",
        {
          status: "resolved",
          code: "abc123",
          shortHref: "t3://env/abc123",
          canonicalHref: "t3-env://unlinked/abc123/env-old",
          environmentId: oldId,
          realLabel: "Old",
          isViewerLocal: false,
          role: "unlinked",
          onlineStatus: "unlinked",
          machine: "server",
          os: "linux",
          active: false,
          savedInCatalog: false,
          hasWakeCommand: false,
        },
      ],
    ]);

    const entries = threadLinkEntries(
      markdown,
      {
        ...look,
        envColor: "#3f9a4f",
        wakeEnvColor: ENV_CHIP_WAKE_ACCENT,
        offlineEnvColor: ENV_CHIP_OFFLINE_ACCENT,
        unlinkedEnvColor: "#7f8793",
      },
      resolutions,
    );
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({
      url: "t3-env://v1/env-gcp",
      color: ENV_CHIP_WAKE_ACCENT,
      icon: "context-chip-icons/cloud.png",
    });
    expect(entries[1]).toMatchObject({
      url: "t3-env://v1/env-desktop",
      color: ENV_CHIP_OFFLINE_ACCENT,
      icon: "context-chip-icons/monitor.png",
    });
    expect(entries[2]).toMatchObject({
      url: "t3-env://unlinked/abc123/env-old",
      color: "#7f8793",
      icon: ENV_CHIP_SERVER_OFF_ICON,
    });
  });
});

describe("message chip color", () => {
  // A light theme whose user bubble is dark with light text, like Material You's primary bubble.
  const theme = {
    variables: {
      "--color-screen": "#ffffff",
      "--color-thread-canvas": "#ffffff",
      "--color-md-body": "#1a1a1a",
      "--color-composer-surface": "#f4f4f4",
      "--color-foreground": "#1a1a1a",
      "--color-user-bubble": "#1d3b36",
      "--color-user-bubble-foreground": "#ffffff",
    },
  } as never;

  it("is readable on the surface the message is drawn on", () => {
    const inBubble = messageChipColor(
      theme,
      THREAD_CHIP_ACCENT,
      messageTextColor(theme, "userBubble"),
    );
    expect(themeColorContrastRatio(inBubble, "#1d3b36")).toBeGreaterThanOrEqual(5);
    const onCanvas = messageChipColor(theme, THREAD_CHIP_ACCENT, messageTextColor(theme));
    expect(themeColorContrastRatio(onCanvas, "#ffffff")).toBeGreaterThanOrEqual(5);
  });
});

describe("mention links", () => {
  const skills = [{ name: "review", displayName: "Review", path: "/skills/review/SKILL.md" }];
  const models = [
    { source: "model:codex/gpt-6", label: "GPT-6", providerLabel: "Codex", driver: "codex" },
  ];
  const mentionLook = {
    color: (accent: string | undefined) => accent ?? "#111111",
    fontFamily: "",
  };

  it("recognises only the skills and models a message names", () => {
    const pattern = new RegExp(mentionLinkPattern(skills, models)!, "u");
    expect(pattern.exec("run $review now")?.[0]).toBe("$review");
    expect(pattern.exec("ask model:codex/gpt-6.")?.[0]).toBe("model:codex/gpt-6");
    expect(pattern.test("$reviewer and $$review and xmodel:codex/gpt-6")).toBe(false);
    expect(mentionedSkills("echo $HOME", skills)).toEqual([]);
    expect(mentionLinksJson([], [], mentionLook)).toBe("");
  });

  it("names what a mention's URL opens", () => {
    expect(mentionLinkTarget("$review", skills, models)).toEqual({
      kind: "skill",
      name: "review",
      title: "Review",
      instructionsPath: "/skills/review/SKILL.md",
    });
    expect(mentionLinkTarget("model:codex/gpt-6", skills, models)).toEqual({
      kind: "model",
      title: "GPT-6",
      details: "Codex\nmodel:codex/gpt-6",
    });
    expect(mentionLinkTarget("$HOME", skills, models)).toBeNull();
  });
});
