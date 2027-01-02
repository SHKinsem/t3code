import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  BARE_SHORT_ENV_LINK,
  canonicalEnvLinkHref,
  hasEnvLinks,
  hasT3Links,
  parseEnvLinkHref,
  parseMarkdownEnvLink,
  parseShortEnvLinkHref,
  replaceEnvLinks,
  unlinkedEnvLinkHref,
  visitEnvLinks,
} from "./envLinks.ts";
import { expandShortEnvLinks, shortEnvFallback } from "./envLinksCopy.ts";
import { envCode, parseShortEnvId, shortEnvLink, uniqueEnvCode } from "./envShortId.ts";
import {
  BARE_SHORT_THREAD_LINK,
  parseMarkdownThreadLink,
  parseShortThreadLinkHref,
  replaceThreadLinks,
} from "./threadLinks.ts";
import { parseShortThreadId } from "./threadShortId.ts";

describe("envShortId", () => {
  it("computes deterministic 8-char lowercase base36 codes and disambiguates collisions", () => {
    const codeA = envCode("cd78c26e-89cb-4504-8c7c-a40e19d0238f");
    expect(codeA).toMatch(/^[a-z0-9]{8}$/);
    expect(envCode("cd78c26e-89cb-4504-8c7c-a40e19d0238f")).toBe(codeA);
    expect(shortEnvLink(codeA.slice(0, 6))).toBe(`t3://env/${codeA.slice(0, 6)}`);

    expect(uniqueEnvCode("k9x2m4ab", [])).toBe("k9x2m4");
    expect(uniqueEnvCode("k9x2m4ab", ["k9x2m4cd"])).toBe("k9x2m4a");
    expect(uniqueEnvCode("k9x2m4ab", ["k9x2m4ac"])).toBe("k9x2m4ab");
    expect(uniqueEnvCode("k9x2m4ab", ["k9x2m4ab"])).toBeUndefined();
  });

  it("parses short env ids and reserves the env namespace against thread short ids", () => {
    expect(parseShortEnvId("k9x2m4")).toEqual({ code: "k9x2m4" });
    expect(parseShortEnvId("t3://env/K9X2M4AB")).toEqual({ code: "k9x2m4ab" });
    expect(parseShortEnvId("t3://proj/k9x2m4")).toBeUndefined();
    expect(parseShortEnvId("k9x2m")).toBeUndefined();
    expect(parseShortEnvId("k9x2m4abc")).toBeUndefined();

    // Zero conflict with #56 thread shortcodes: `env` is reserved under `t3://`.
    expect(parseShortThreadId("t3://env/k9x2m4")).toBeUndefined();
    expect(parseShortThreadId("t3://ENV/k9x2m4")).toBeUndefined();
    expect(parseShortThreadId("t3://%65nv/k9x2m4")).toBeUndefined();
    expect(parseShortThreadLinkHref("t3://env/k9x2m4")).toBeNull();
    expect(parseMarkdownThreadLink("t3://env/k9x2m4")).toBeNull();

    // Non-env project thread shortcodes remain unaffected.
    expect(parseShortThreadId("t3://k9x2m4")).toEqual({ projectId: undefined, code: "k9x2m4" });
    expect(parseShortThreadId("t3://proj-1/k9x2m4")).toEqual({
      projectId: "proj-1",
      code: "k9x2m4",
    });
    expect(parseShortThreadId("t3://env2/k9x2m4")).toEqual({
      projectId: "env2",
      code: "k9x2m4",
    });
    expect(parseShortThreadLinkHref("t3://proj-1/k9x2m4")).toEqual({
      projectId: "proj-1",
      code: "k9x2m4",
    });
  });
});

describe("envLinks", () => {
  const gcpEnv = EnvironmentId.make("cd78c26e-89cb-4504-8c7c-a40e19d0238f");

  it("parses short and canonical env hrefs", () => {
    expect(parseShortEnvLinkHref("t3://env/k9x2m4")).toEqual({ code: "k9x2m4" });
    expect(parseShortEnvLinkHref("t3://env/k9x2m4ab")).toEqual({ code: "k9x2m4ab" });
    expect(parseShortEnvLinkHref("t3://env/K9X2M4")).toBeNull();
    expect(parseShortEnvLinkHref("t3://env/k9x2m")).toBeNull();
    expect(parseShortEnvLinkHref("t3://k9x2m4")).toBeNull();

    const canonical = canonicalEnvLinkHref(gcpEnv);
    expect(parseEnvLinkHref(canonical)).toEqual({ kind: "environment", environmentId: gcpEnv });
    expect(parseMarkdownEnvLink(canonical)).toEqual({ kind: "environment", environmentId: gcpEnv });

    const unlinked = unlinkedEnvLinkHref("k9x2m4", gcpEnv);
    expect(parseEnvLinkHref(unlinked)).toEqual({
      kind: "unlinked",
      code: "k9x2m4",
      environmentId: gcpEnv,
    });
    expect(parseEnvLinkHref(unlinkedEnvLinkHref("k9x2m4"))).toEqual({
      kind: "unlinked",
      code: "k9x2m4",
    });
  });

  it("handles bare links, labeled links, English/CJK punctuation, and skips code spans/blocks", () => {
    const markdown = [
      "Run on t3://env/k9x2m4, then check [旧主机](t3://env/a1b2c3d) 和在t3://env/x9y8z7上验证。",
      "Question: ready on t3://env/k9x2m4? （t3://env/m1n2o3）",
      "Keep inline code `t3://env/skip01` untouched.",
      "```bash",
      "echo t3://env/skip02",
      "```",
      "Thread link t3://proj-1/t1h2r3 and t3://t4h5r6 stay thread links.",
    ].join("\n");

    expect(hasEnvLinks(markdown)).toBe(true);
    expect(hasT3Links(markdown)).toBe(true);

    const visited: Array<{ code: string; label?: string | undefined }> = [];
    visitEnvLinks(markdown, (link, label) => {
      if ("code" in link) visited.push({ code: link.code, label });
    });
    expect(visited).toEqual([
      { code: "k9x2m4", label: undefined },
      { code: "a1b2c3d", label: "旧主机" },
      { code: "x9y8z7", label: undefined },
      { code: "k9x2m4", label: undefined },
      { code: "m1n2o3", label: undefined },
    ]);

    // Bare thread regex must never match `t3://env/...`.
    const threadBareMatches = [...markdown.matchAll(new RegExp(BARE_SHORT_THREAD_LINK, "g"))].map(
      (match) => match[0],
    );
    expect(threadBareMatches).toEqual(["t3://proj-1/t1h2r3", "t3://t4h5r6"]);

    // Bare env regex matches only `t3://env/...` with clean punctuation boundaries.
    const envBareMatches = [
      ..."在t3://env/k9x2m4上，测试 t3://env/a1b2c3? 不匹配 t3://env/toolong99 或 https://x.test/?a=t3://env/k9x2m4".matchAll(
        new RegExp(BARE_SHORT_ENV_LINK, "g"),
      ),
    ].map((match) => match[0]);
    expect(envBareMatches).toEqual(["t3://env/k9x2m4", "t3://env/a1b2c3"]);

    // Thread link replacement ignores `t3://env/...` completely.
    const threadReplaced = replaceThreadLinks(
      "Env t3://env/k9x2m4 and thread t3://proj-1/t1h2r3",
      () => undefined,
      (link) => `[THREAD:${link.projectId}/${link.code}]`,
    );
    expect(threadReplaced).toBe("Env t3://env/k9x2m4 and thread [THREAD:proj-1/t1h2r3]");
  });

  it("expands short env links and falls back gracefully without touching code", () => {
    const input =
      "Deploy to t3://env/k9x2m4 and [OldBox](t3://env/u1n2l3) vs t3://env/miss01 (`t3://env/k9x2m4`).";
    const expanded = expandShortEnvLinks(input, (link) => {
      if (link.code === "k9x2m4") {
        return { kind: "environment", environmentId: gcpEnv, label: "GCP-DevBox" };
      }
      if (link.code === "u1n2l3") {
        return { kind: "unlinked", code: "u1n2l3", label: "LegacyHost (unlinked)" };
      }
      return "not_found";
    });
    expect(expanded).toBe(
      `Deploy to [GCP-DevBox](${canonicalEnvLinkHref(gcpEnv)}) and [LegacyHost (unlinked)](${unlinkedEnvLinkHref("u1n2l3")}) vs [env/miss01](${unlinkedEnvLinkHref("miss01")}) (\`t3://env/k9x2m4\`).`,
    );
    expect(shortEnvFallback("not_found")).toBe("Unknown or unlinked environment");
    expect(shortEnvFallback("ambiguous")).toBe("Ambiguous environment code");
  });

  it("reports bareEnd accurately for streaming debounce", () => {
    const seen: Array<{ code: string; bareEnd: boolean }> = [];
    replaceEnvLinks(
      "Running on t3://env/k9x2m4",
      () => undefined,
      (link, _label, bareEnd) => {
        seen.push({ code: link.code, bareEnd });
        return undefined;
      },
    );
    expect(seen).toEqual([{ code: "k9x2m4", bareEnd: true }]);

    const seenBounded: Array<{ code: string; bareEnd: boolean }> = [];
    replaceEnvLinks(
      "Running on t3://env/k9x2m4.",
      () => undefined,
      (link, _label, bareEnd) => {
        seenBounded.push({ code: link.code, bareEnd });
        return undefined;
      },
    );
    expect(seenBounded).toEqual([{ code: "k9x2m4", bareEnd: false }]);
  });
});
