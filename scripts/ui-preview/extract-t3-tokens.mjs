#!/usr/bin/env node
// Extracts T3 Code CSS tokens from apps/web/src/index.css into standalone t3-theme.css.
// Resolves the repo root via ../.. by default; override with --repo <path>.

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = {
    repo: NodePath.resolve(__dirname, "../.."),
    out: NodePath.resolve(__dirname, "t3-theme.css"),
    stdout: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--repo" && argv[i + 1]) {
      args.repo = NodePath.resolve(argv[++i]);
    } else if (token === "--out" && argv[i + 1]) {
      args.out = NodePath.resolve(argv[++i]);
    } else if (token === "--stdout") {
      args.stdout = true;
    } else if (token === "-h" || token === "--help") {
      console.log(
        [
          "Usage: node extract-t3-tokens.mjs [--repo <t3code-path>] [--out <css-path>] [--stdout]",
          "",
          "Defaults:",
          `  --repo  ${args.repo}`,
          `  --out   ${args.out}`,
        ].join("\n"),
      );
      process.exit(0);
    }
  }
  return args;
}

/**
 * Fallback Tailwind v4 color tokens referenced by apps/web/src/index.css
 * when apps/web/node_modules/tailwindcss/theme.css is not installed.
 */
const FALLBACK_TW_COLORS = {
  "--color-white": "#fff",
  "--color-black": "#000",
  "--color-zinc-50": "oklch(98.5% 0 none)",
  "--color-zinc-100": "oklch(96.7% 0.001 286.375)",
  "--color-zinc-200": "oklch(92% 0.004 286.32)",
  "--color-zinc-300": "oklch(87.1% 0.006 286.286)",
  "--color-zinc-400": "oklch(70.5% 0.015 286.067)",
  "--color-zinc-500": "oklch(55.2% 0.016 285.938)",
  "--color-zinc-600": "oklch(44.2% 0.017 285.786)",
  "--color-zinc-700": "oklch(37% 0.013 285.805)",
  "--color-zinc-800": "oklch(27.4% 0.006 286.033)",
  "--color-zinc-900": "oklch(21% 0.006 285.885)",
  "--color-zinc-950": "oklch(14.1% 0.005 285.823)",
  "--color-neutral-50": "oklch(98.5% 0 none)",
  "--color-neutral-100": "oklch(97% 0 none)",
  "--color-neutral-200": "oklch(92.2% 0 none)",
  "--color-neutral-300": "oklch(87% 0 none)",
  "--color-neutral-400": "oklch(70.8% 0 none)",
  "--color-neutral-500": "oklch(55.6% 0 none)",
  "--color-neutral-600": "oklch(43.9% 0 none)",
  "--color-neutral-700": "oklch(37.1% 0 none)",
  "--color-neutral-800": "oklch(26.9% 0 none)",
  "--color-neutral-900": "oklch(20.5% 0 none)",
  "--color-neutral-950": "oklch(14.5% 0 none)",
  "--color-red-400": "oklch(70.4% 0.191 22.216)",
  "--color-red-500": "oklch(63.7% 0.237 25.331)",
  "--color-red-700": "oklch(50.5% 0.213 27.518)",
  "--color-amber-400": "oklch(82.8% 0.189 84.429)",
  "--color-amber-500": "oklch(76.9% 0.188 70.08)",
  "--color-amber-700": "oklch(55.5% 0.163 48.998)",
  "--color-emerald-400": "oklch(76.5% 0.177 163.223)",
  "--color-emerald-500": "oklch(69.6% 0.17 162.48)",
  "--color-emerald-700": "oklch(50.8% 0.118 165.612)",
  "--color-blue-400": "oklch(70.7% 0.165 254.624)",
  "--color-blue-500": "oklch(62.3% 0.214 259.815)",
  "--color-blue-600": "oklch(54.6% 0.245 262.881)",
  "--color-blue-700": "oklch(48.8% 0.243 264.376)",
  "--color-fuchsia-300": "oklch(83.3% 0.145 321.434)",
  "--color-fuchsia-500": "oklch(66.7% 0.295 322.15)",
  "--color-fuchsia-600": "oklch(59.1% 0.293 322.896)",
  "--color-orange-400": "oklch(75% 0.183 55.934)",
  "--color-orange-600": "oklch(64.6% 0.222 41.116)",
};

/**
 * Find matching balanced `{ ... }` block starting at `openBraceIndex`.
 */
function extractBlockBody(source, openBraceIndex) {
  let depth = 0;
  let inComment = false;
  let inString = null;
  for (let i = openBraceIndex; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (inComment) {
      if (ch === "*" && next === "/") {
        inComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === "/" && next === "*") {
      inComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return {
          body: source.slice(openBraceIndex + 1, i),
          endIndex: i,
        };
      }
    }
  }
  return null;
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

/**
 * Parse top-level CSS custom property declarations from a block body,
 * skipping nested `@... { ... }` blocks and returning them separately.
 */
function parseBlockDeclarationsAndNested(body) {
  const clean = stripCssComments(body);
  const decls = [];
  const nested = [];

  let i = 0;
  while (i < clean.length) {
    while (i < clean.length && /\s/.test(clean[i])) i += 1;
    if (i >= clean.length) break;

    // Look for next `;` or `{` at depth 0
    let start = i;
    let inStr = null;
    let parenDepth = 0;
    let found = null;
    while (i < clean.length) {
      const ch = clean[i];
      if (inStr) {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === inStr) inStr = null;
      } else {
        if (ch === '"' || ch === "'") inStr = ch;
        else if (ch === "(") parenDepth += 1;
        else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
        else if (parenDepth === 0 && (ch === ";" || ch === "{")) {
          found = ch;
          break;
        }
      }
      i += 1;
    }

    if (found === ";") {
      const stmt = clean.slice(start, i).trim();
      const colonIdx = stmt.indexOf(":");
      if (colonIdx !== -1) {
        const prop = stmt.slice(0, colonIdx).trim();
        const val = stmt.slice(colonIdx + 1).trim();
        if (prop.startsWith("--") || prop === "color-scheme") {
          decls.push([prop, normalizeCssValue(val)]);
        }
      }
      i += 1;
    } else if (found === "{") {
      const prelude = clean.slice(start, i).trim();
      const block = extractBlockBody(clean, i);
      if (!block) break;
      nested.push({ prelude, body: block.body });
      i = block.endIndex + 1;
    } else {
      break;
    }
  }

  return { decls, nested };
}

/**
 * Convert Tailwind v4 CSS helpers (`--alpha(...)`) to standard CSS `color-mix(...)`.
 */
function normalizeCssValue(value) {
  let out = value.replace(/\s+/g, " ").trim();
  // Replace --alpha(X / Y%) with color-mix(in oklab, X Y%, transparent)
  out = out.replace(/--alpha\(\s*([^/]+?)\s*\/\s*([^)]+?)\s*\)/g, (_m, colorExpr, pct) => {
    return `color-mix(in oklab, ${colorExpr.trim()} ${pct.trim()}, transparent)`;
  });
  return out;
}

/**
 * Find all top-level blocks matching a selector/at-rule regex.
 */
function findTopLevelBlocks(source, selectorMatcher) {
  const clean = stripCssComments(source);
  const results = [];
  let i = 0;
  let depth = 0;
  let stmtStart = 0;
  let inStr = null;

  while (i < clean.length) {
    const ch = clean[i];
    if (inStr) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === inStr) inStr = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      i += 1;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) {
        const prelude = clean.slice(stmtStart, i).trim();
        const block = extractBlockBody(clean, i);
        if (!block) break;
        if (selectorMatcher(prelude)) {
          results.push({ prelude, body: block.body });
        }
        i = block.endIndex + 1;
        stmtStart = i;
        continue;
      }
      depth += 1;
    } else if (ch === "}") {
      depth = Math.max(0, depth - 1);
      if (depth === 0) stmtStart = i + 1;
    } else if (ch === ";" && depth === 0) {
      stmtStart = i + 1;
    }
    i += 1;
  }

  return results;
}

function loadTailwindColors(repoRoot) {
  const colors = { ...FALLBACK_TW_COLORS };
  const twThemePath = NodePath.join(repoRoot, "apps/web/node_modules/tailwindcss/theme.css");
  if (!NodeFS.existsSync(twThemePath)) return { colors, source: "fallback-tw-v4" };

  const text = NodeFS.readFileSync(twThemePath, "utf8");
  const needed = new Set(Object.keys(FALLBACK_TW_COLORS));
  const re = /(--color-[a-z0-9-]+)\s*:\s*([^;]+);/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const prop = match[1].trim();
    if (needed.has(prop)) {
      colors[prop] = match[2].trim();
    }
  }
  return { colors, source: "apps/web/node_modules/tailwindcss/theme.css" };
}

function extractProviderColors(repoRoot) {
  const providersPath = NodePath.join(repoRoot, "apps/web/src/components/usage/usageProviders.ts");
  if (!NodeFS.existsSync(providersPath)) return [];
  const src = NodeFS.readFileSync(providersPath, "utf8");
  const entries = [];
  const re = /(\w+)\s*:\s*\{[^}]*?color:\s*"([^"]+)"/g;
  let match;
  while ((match = re.exec(src)) !== null) {
    entries.push([`--provider-${match[1]}`, match[2]]);
  }
  return entries;
}

function formatDecls(entries, indent = "  ") {
  const map = new Map();
  for (const [k, v] of entries) {
    map.set(k, v);
  }
  return [...map.entries()].map(([k, v]) => `${indent}${k}: ${v};`).join("\n");
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const indexCssPath = NodePath.join(args.repo, "apps/web/src/index.css");
  if (!NodeFS.existsSync(indexCssPath)) {
    console.error(`ERROR: Could not find ${indexCssPath}`);
    console.error("Pass --repo <path-to-t3code-repo> to specify the T3 Code repository.");
    process.exit(1);
  }

  const indexCss = NodeFS.readFileSync(indexCssPath, "utf8");
  const { colors: twColors, source: twSource } = loadTailwindColors(args.repo);

  const rootLightDecls = [];
  const rootDarkDecls = [];
  const sidebarLightDecls = [];
  const sidebarDarkDecls = [];
  const contrastDecls = [];
  const themeFontDecls = [];
  const themeInlineDecls = [];

  // 1. @theme (font stacks)
  for (const block of findTopLevelBlocks(indexCss, (p) => p === "@theme")) {
    const { decls } = parseBlockDeclarationsAndNested(block.body);
    themeFontDecls.push(...decls);
  }

  // 2. @theme inline (text sizes, radii, shadows, zinc-25, semantic color mappings)
  for (const block of findTopLevelBlocks(indexCss, (p) => p === "@theme inline")) {
    const { decls } = parseBlockDeclarationsAndNested(block.body);
    for (const [k, v] of decls) {
      if (k.startsWith("--animate-")) continue;
      themeInlineDecls.push([k, v]);
    }
  }

  // 3. Top-level :root blocks (geometry, surface grain, light palette + nested @variant dark)
  for (const block of findTopLevelBlocks(indexCss, (p) => p === ":root")) {
    const { decls, nested } = parseBlockDeclarationsAndNested(block.body);
    rootLightDecls.push(...decls);
    for (const sub of nested) {
      if (sub.prelude === "@variant dark") {
        const parsed = parseBlockDeclarationsAndNested(sub.body);
        rootDarkDecls.push(...parsed.decls);
      }
    }
  }

  // 4. [data-app-sidebar] light + dark overrides
  for (const block of findTopLevelBlocks(indexCss, (p) => p === "[data-app-sidebar]")) {
    const { decls, nested } = parseBlockDeclarationsAndNested(block.body);
    sidebarLightDecls.push(...decls);
    for (const sub of nested) {
      if (sub.prelude === "@variant dark") {
        const parsed = parseBlockDeclarationsAndNested(sub.body);
        sidebarDarkDecls.push(...parsed.decls);
      }
    }
  }

  // 5. Contrast recomputation block (:root, [data-app-sidebar])
  for (const block of findTopLevelBlocks(
    indexCss,
    (p) => p.replace(/\s+/g, " ") === ":root, [data-app-sidebar]",
  )) {
    const { decls } = parseBlockDeclarationsAndNested(block.body);
    contrastDecls.push(...decls);
  }

  // 6. Provider accent colors
  const providerColors = extractProviderColors(args.repo);

  const output = `/* ============================================================================
 * T3 Code Real Design Tokens (auto-extracted, zero external dependencies)
 * Source: apps/web/src/index.css + ${twSource}
 * Generator: scripts/ui-preview/extract-t3-tokens.mjs
 * ========================================================================== */

:root {
  /* Tailwind v4 base palette subset referenced by T3 Code */
${formatDecls(Object.entries(twColors))}

  /* Font stacks (@theme) */
${formatDecls(themeFontDecls)}

  /* Scale, radius, elevation & semantic token aliases (@theme inline) */
  --spacing: 0.25rem;
${formatDecls(themeInlineDecls)}

  /* Light-mode geometry, chrome & semantic surface tokens (:root) */
${formatDecls(rootLightDecls)}

  /* Provider presentation accents (usageProviders.ts) */
${formatDecls(providerColors)}
}

:root.dark,
.dark {
  /* Dark-mode true-black canvas & lifted monochrome surfaces (@variant dark) */
${formatDecls(rootDarkDecls)}
}

[data-app-sidebar] {
${formatDecls(sidebarLightDecls)}
}

:root.dark [data-app-sidebar],
.dark [data-app-sidebar] {
${formatDecls(sidebarDarkDecls)}
}

/* Contrast-resolved semantic tokens (shared by :root and [data-app-sidebar]) */
:root,
:root.dark,
.dark,
[data-app-sidebar],
:root.dark [data-app-sidebar],
.dark [data-app-sidebar] {
${formatDecls(contrastDecls)}
}
`;

  if (args.stdout) {
    process.stdout.write(output);
    return;
  }

  NodeFS.mkdirSync(NodePath.dirname(args.out), { recursive: true });
  NodeFS.writeFileSync(args.out, output, "utf8");

  const stats = {
    source: indexCssPath,
    tailwindColorsSource: twSource,
    output: args.out,
    counts: {
      twColors: Object.keys(twColors).length,
      fonts: themeFontDecls.length,
      themeInline: themeInlineDecls.length,
      rootLight: rootLightDecls.length,
      rootDark: rootDarkDecls.length,
      sidebarLight: sidebarLightDecls.length,
      sidebarDark: sidebarDarkDecls.length,
      contrastTokens: contrastDecls.length,
      providerColors: providerColors.length,
    },
  };
  console.log(JSON.stringify(stats, null, 2));
}

main();
