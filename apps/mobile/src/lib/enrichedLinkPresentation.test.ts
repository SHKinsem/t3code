import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextId } from "@t3tools/contracts/composerContext";
import {
  ENRICHED_INLINE_FILE_LINK_REGEX,
  enrichedThreadLinkPresentation,
  formatMobileEnvContextMenu,
  threadChipTargets,
} from "./enrichedLinkPresentation";

describe("Enriched link presentation", () => {
  it("recognizes file-shaped code without turning commands or URLs into links", () => {
    for (const path of [
      "src/app.tsx",
      "./README.md",
      "/tmp/report.md",
      "C:\\repo\\app.tsx",
      "app.tsx:12:3",
      "src/http.ts:42-64",
      "http.ts:42-64",
      "src/a.ts#L10-L20",
      "a.ts#L10-L20",
      "app/(auth)/login/page.tsx",
      "src/routes/[id]/+page.svelte",
      "app/routes/posts.$id.tsx",
      "node_modules/@scope/pkg/index.js",
      "+page.svelte:42",
      "[id].tsx:10:2",
      "posts.$id.tsx:18-24",
      "(auth).tsx:5",
    ]) {
      expect(ENRICHED_INLINE_FILE_LINK_REGEX.test(path), path).toBe(true);
    }
    for (const text of [
      "npm run dev",
      "port:3000",
      "port:3000-3010",
      "TODO:12",
      "example.com",
      "https://example.com/app.tsx",
      "x + y",
      "README.md",
      "Dockerfile",
      "docker/Dockerfiles",
      "/app/settings",
      "src/a.ts#section",
      "src/a.ts#L10-L20-extra",
      "me@example.com:80",
      "+page.svelte",
    ]) {
      expect(ENRICHED_INLINE_FILE_LINK_REGEX.test(text), text).toBe(false);
    }
  });

  it("finds each linked thread once and resolves thread records to their own environment", () => {
    const here = "env-here" as EnvironmentId;
    const there = "env-there" as EnvironmentId;
    expect(
      threadChipTargets(
        here,
        "See [A](t3-thread://v1/thread_a), [A again](t3-thread://v1/thread_a), [B](t3-thread://v1/thread_b) and [D](t3-thread://v2/env-there/thread_d).",
        [
          {
            version: 1,
            contextId: "thr1" as ComposerContextId,
            kind: "thread",
            label: "C",
            environmentId: there,
            threadId: "thread_c" as ThreadId,
            title: "C",
          },
        ],
      ),
    ).toEqual([
      { href: "t3-thread://v1/thread_a", environmentId: here, threadId: "thread_a", link: true },
      { href: "t3-thread://v1/thread_b", environmentId: here, threadId: "thread_b", link: true },
      {
        href: "t3-thread://v2/env-there/thread_d",
        environmentId: there,
        threadId: "thread_d",
        link: true,
      },
      {
        href: "t3-context://v1/thread/thr1",
        environmentId: there,
        threadId: "thread_c",
        link: false,
      },
    ]);
    expect(threadChipTargets(here, "No links here.")).toEqual([]);
  });

  it("styles active, wake, offline, and unlinked environment links with matching colors and machine icons", () => {
    const active = enrichedThreadLinkPresentation("t3-env://v1/env-there");
    expect(active).toBeDefined();
    expect(active?.accent).toBe("#3f9a4f");
    expect(active?.icon).toEqual({ kind: "chip", name: "server" });

    const wakeCloud = enrichedThreadLinkPresentation("t3-env://v1/env-gcp", () => ({
      status: "resolved",
      code: "abc123",
      shortHref: "t3://env/abc123",
      canonicalHref: "t3-env://v1/env-gcp",
      environmentId: "env-gcp" as EnvironmentId,
      realLabel: "GCP-DevBox",
      isViewerLocal: false,
      role: "linked",
      onlineStatus: "wake",
      machine: "cloud",
      os: "linux",
      active: true,
      savedInCatalog: true,
      hasWakeCommand: true,
    }));
    expect(wakeCloud).toEqual({
      accent: "#b87501",
      icon: { kind: "chip", name: "cloud" },
    });

    const offlineLaptop = enrichedThreadLinkPresentation("t3-env://v1/env-laptop", () => ({
      status: "resolved",
      code: "def456",
      shortHref: "t3://env/def456",
      canonicalHref: "t3-env://v1/env-laptop",
      environmentId: "env-laptop" as EnvironmentId,
      realLabel: "Laptop",
      isViewerLocal: false,
      role: "linked",
      onlineStatus: "offline",
      machine: "laptop",
      os: "darwin",
      active: true,
      savedInCatalog: true,
      hasWakeCommand: false,
    }));
    expect(offlineLaptop).toEqual({
      accent: "#7f8793",
      icon: { kind: "chip", name: "laptop" },
    });

    const unlinkedSnapshot = enrichedThreadLinkPresentation(
      "t3-env://unlinked/abc123/env-old",
      () => ({
        status: "resolved",
        code: "abc123",
        shortHref: "t3://env/abc123",
        canonicalHref: "t3-env://unlinked/abc123/env-old",
        environmentId: "env-old" as EnvironmentId,
        realLabel: "OldBox",
        isViewerLocal: false,
        role: "unlinked",
        onlineStatus: "unlinked",
        machine: "desktop",
        os: "windows",
        active: false,
        savedInCatalog: false,
        hasWakeCommand: false,
      }),
    );
    expect(unlinkedSnapshot).toEqual({
      accent: "#7f8793",
      icon: { kind: "chip", name: "server-off" },
    });

    const unlinkedFallback = enrichedThreadLinkPresentation("t3-env://unlinked/abc123/env-there");
    expect(unlinkedFallback).toEqual({
      accent: "#7f8793",
      icon: { kind: "chip", name: "circle-dashed" },
    });

    expect(enrichedThreadLinkPresentation("https://example.com")).toBeUndefined();
  });

  it("formats mobile environment long-press menu with friendly name and canonical shortcode instead of internal URI", () => {
    const menu = formatMobileEnvContextMenu("t3-env://v1/11111111-1111-4111-8111-111111111111", {
      status: "resolved",
      code: "abc123a",
      shortHref: "t3://env/abc123a",
      canonicalHref: "t3-env://v1/11111111-1111-4111-8111-111111111111",
      environmentId: "11111111-1111-4111-8111-111111111111" as EnvironmentId,
      realLabel: "GCP-DevBox",
      isViewerLocal: false,
      role: "linked",
      onlineStatus: "wake",
      machine: "cloud",
      os: "linux",
      active: true,
      savedInCatalog: true,
      hasWakeCommand: true,
    });
    expect(menu).toEqual({
      title: "GCP-DevBox",
      copyHref: "t3://env/abc123a",
      actions: [
        { id: "open-environment", title: "Environment details" },
        { id: "copy-env-link", title: "Copy link" },
      ],
    });
    expect(menu?.title).not.toContain("t3-env://");
    expect(menu?.copyHref).not.toContain("t3-env://");
  });
});
