import { describe, expect, it } from "vite-plus/test";

import { resolveMarkdownLinkPresentation } from "./markdownLinks";

describe("resolveMarkdownLinkPresentation", () => {
  it("blocks unexpanded codes and keeps canonical threads and environments navigable", () => {
    for (const href of [
      "t3://abcdef",
      "t3://abc%2Fxyz/12345678",
      "t3://env/k9x2m4",
      " <t3://abc123> ",
    ])
      expect(resolveMarkdownLinkPresentation(href)).toEqual({ kind: "link", href: null });
    const threadHref = "t3-thread://v2/here/full-id";
    expect(resolveMarkdownLinkPresentation(threadHref)).toEqual({ kind: "link", href: threadHref });
    const envHref = "t3-env://v1/11111111-1111-4111-8111-111111111111";
    expect(resolveMarkdownLinkPresentation(envHref)).toEqual({ kind: "link", href: envHref });
    const unlinkedEnvHref = "t3-env://unlinked/k9x2m4";
    expect(resolveMarkdownLinkPresentation(unlinkedEnvHref)).toEqual({
      kind: "link",
      href: unlinkedEnvHref,
    });
  });
  it.each([
    ["file:///Users/julius/project/src/main.ts#L42C7", "/Users/julius/project/src/main.ts"],
  ])("preserves the file URL path and position for %s", (href, path) => {
    expect(resolveMarkdownLinkPresentation(href)).toEqual({
      kind: "file",
      href,
      icon: "typescript",
      label: "main.ts · L42:C7",
      path,
      line: 42,
      column: 7,
    });
  });

  it("recognizes relative source paths and bare filenames", () => {
    expect(resolveMarkdownLinkPresentation("apps/mobile/src/index.ts:10")).toEqual({
      kind: "file",
      href: "apps/mobile/src/index.ts:10",
      icon: "typescript",
      label: "index.ts · L10",
      path: "apps/mobile/src/index.ts",
      line: 10,
    });
    expect(resolveMarkdownLinkPresentation("AGENTS.md")).toEqual({
      kind: "file",
      href: "AGENTS.md",
      icon: "agents",
      label: "AGENTS.md",
      path: "AGENTS.md",
    });
    expect(resolveMarkdownLinkPresentation("package.json")).toEqual({
      kind: "file",
      href: "package.json",
      icon: "npm",
      label: "package.json",
      path: "package.json",
    });
  });
});
