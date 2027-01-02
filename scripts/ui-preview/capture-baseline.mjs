#!/usr/bin/env node
// Zero-dependency headless Chromium/Edge CDP verifier and baseline screenshot capturer.
// Requires Node 22+ built-in WebSocket; fails non-zero on console errors, exceptions, or external requests.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

function parseArgs(argv) {
  const args = {
    file: null,
    url: null,
    out: NodePath.resolve(process.cwd(), "ui-preview-captures"),
    viewport: "1440x900",
    browser: null,
    actions: null,
    allowExternal: false,
    waitMs: 350,
    fullPage: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--file" && argv[i + 1]) args.file = NodePath.resolve(argv[++i]);
    else if (token === "--url" && argv[i + 1]) args.url = argv[++i];
    else if (token === "--out" && argv[i + 1]) args.out = NodePath.resolve(argv[++i]);
    else if (token === "--viewport" && argv[i + 1]) args.viewport = argv[++i];
    else if (token === "--browser" && argv[i + 1]) args.browser = NodePath.resolve(argv[++i]);
    else if (token === "--actions" && argv[i + 1]) args.actions = NodePath.resolve(argv[++i]);
    else if (token === "--wait-ms" && argv[i + 1]) args.waitMs = Number(argv[++i]) || 350;
    else if (token === "--allow-external") args.allowExternal = true;
    else if (token === "--full-page") args.fullPage = true;
    else if (token === "-h" || token === "--help") {
      console.log(
        [
          "Usage: node capture-baseline.mjs (--file <html-path> | --url <url>) [options]",
          "",
          "Options:",
          "  --out <dir>          Output directory for PNG screenshots & report.json",
          "  --viewport <WxH>     Viewport size (default: 1440x900)",
          "  --browser <path>     Explicit Chrome/Edge/Chromium executable path",
          "  --actions <json>     Optional JSON file listing [{ name, click, eval, waitMs, fullPage }]",
          "  --wait-ms <ms>       Wait after load/action before capture (default: 350)",
          "  --full-page          Capture full scrollable height",
          "  --allow-external     Do not fail on http/https requests (for live dev URLs)",
        ].join("\n"),
      );
      process.exit(0);
    }
  }
  return args;
}

function findBrowser(explicitPath) {
  if (explicitPath) {
    if (!NodeFS.existsSync(explicitPath)) {
      throw new Error(`Browser not found at --browser: ${explicitPath}`);
    }
    return explicitPath;
  }
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Zero-dependency standalone Node CLI without Effect runtime.
  const platform = NodeOS.platform();
  const candidates =
    platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
      : platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/microsoft-edge",
          ];
  for (const candidate of candidates) {
    if (NodeFS.existsSync(candidate)) return candidate;
  }
  throw new Error("No Chromium/Chrome/Edge executable found. Pass --browser <path>.");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ws = null;
  }

  async connect() {
    if (typeof WebSocket !== "function") {
      throw new Error("Node 22+ built-in WebSocket is required to run capture-baseline.mjs.");
    }
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", (err) => reject(err), { once: true });
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      } else if (msg.method) {
        const handlers = this.listeners.get(msg.method);
        if (handlers) {
          for (const fn of handlers) fn(msg.params);
        }
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    }
  }
}

async function waitForDevToolsPort(proc, stderrChunks, userDataDir, timeoutMs = 15000) {
  const start = Date.now();
  const activePortFile = NodePath.join(userDataDir, "DevToolsActivePort");
  while (Date.now() - start < timeoutMs) {
    const joined = stderrChunks.join("");
    const match = joined.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (match) return match[1];
    if (NodeFS.existsSync(activePortFile)) {
      const lines = NodeFS.readFileSync(activePortFile, "utf8").trim().split(/\r?\n/);
      if (lines[0] && lines[1]) {
        return `ws://127.0.0.1:${lines[0].trim()}${lines[1].trim()}`;
      }
    }
    if (proc.exitCode !== null) {
      throw new Error(`Browser exited early (${proc.exitCode}): ${joined}`);
    }
    await sleep(60);
  }
  throw new Error(`Timed out waiting for DevTools endpoint. Stderr:\n${stderrChunks.join("")}`);
}

async function getPageWsUrl(browserWsUrl) {
  const parsed = new URL(browserWsUrl);
  const httpBase = `http://${parsed.host}`;
  for (let i = 0; i < 40; i += 1) {
    const res = await fetch(`${httpBase}/json/list`);
    if (res.ok) {
      const targets = await res.json();
      const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    }
    await sleep(60);
  }
  throw new Error("Could not locate page WebSocket debugger target.");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.file && !args.url) {
    console.error("ERROR: Provide --file <html-path> or --url <url>");
    process.exit(1);
  }
  if (args.file && !NodeFS.existsSync(args.file)) {
    console.error(`ERROR: File does not exist: ${args.file}`);
    process.exit(1);
  }

  const [width, height] = args.viewport.split("x").map((n) => Number(n));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 320 || height < 240) {
    throw new Error(`Invalid --viewport "${args.viewport}", expected e.g. 1440x900`);
  }

  const browserPath = findBrowser(args.browser);
  const targetUrl = args.url ?? NodeURL.pathToFileURL(args.file).href;
  const userDataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ui-preview-"));
  NodeFS.mkdirSync(args.out, { recursive: true });

  const actions = args.actions
    ? JSON.parse(NodeFS.readFileSync(args.actions, "utf8"))
    : [{ name: "baseline" }];

  const stderrChunks = [];
  const proc = NodeChildProcess.spawn(
    browserPath,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      `--window-size=${width},${height}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  proc.stderr.on("data", (buf) => stderrChunks.push(buf.toString("utf8")));

  const consoleErrors = [];
  const pageExceptions = [];
  const externalRequests = [];
  const captures = [];
  let client = null;

  try {
    const browserWs = await waitForDevToolsPort(proc, stderrChunks, userDataDir);
    const pageWs = await getPageWsUrl(browserWs);
    client = new CdpClient(pageWs);
    await client.connect();

    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Network.enable");
    await client.send("Log.enable");
    await client.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    client.on("Runtime.consoleAPICalled", (params) => {
      if (params.type === "error") {
        const text = (params.args ?? []).map((a) => a.value ?? a.description ?? a.type).join(" ");
        consoleErrors.push(text);
      }
    });

    client.on("Runtime.exceptionThrown", (params) => {
      const desc =
        params.exceptionDetails?.exception?.description ??
        params.exceptionDetails?.text ??
        "Uncaught exception";
      pageExceptions.push(desc);
    });

    client.on("Log.entryAdded", (params) => {
      if (params.entry?.level === "error") {
        consoleErrors.push(`[log] ${params.entry.text}`);
      }
    });

    client.on("Network.requestWillBeSent", (params) => {
      const url = params.request?.url ?? "";
      if (!url) return;
      if (
        !url.startsWith("file://") &&
        !url.startsWith("data:") &&
        !url.startsWith("blob:") &&
        !url.startsWith("about:")
      ) {
        externalRequests.push(url);
      }
    });

    const loaded = new Promise((resolve) => {
      client.on("Page.loadEventFired", () => resolve());
    });
    await client.send("Page.navigate", { url: targetUrl });
    await Promise.race([loaded, sleep(10000)]);
    await sleep(args.waitMs);

    for (const step of actions) {
      if (step.click) {
        const clickExpr = `(() => {
          const el = document.querySelector(${JSON.stringify(step.click)});
          if (!el) return "MISSING:" + ${JSON.stringify(step.click)};
          el.click();
          return "OK";
        })()`;
        const res = await client.send("Runtime.evaluate", {
          expression: clickExpr,
          returnByValue: true,
        });
        if (String(res?.result?.value ?? "").startsWith("MISSING:")) {
          throw new Error(`Action "${step.name}" selector not found: ${step.click}`);
        }
      }
      if (step.eval) {
        await client.send("Runtime.evaluate", {
          expression: step.eval,
          awaitPromise: true,
          returnByValue: true,
        });
      }
      await sleep(step.waitMs ?? args.waitMs);

      const metricsRes = await client.send("Runtime.evaluate", {
        expression: `(() => ({
          title: document.title,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          scrollHeight: document.documentElement.scrollHeight,
          innerHeight: window.innerHeight,
          bodyBg: getComputedStyle(document.body).backgroundColor,
          textLen: (document.body.innerText || "").trim().length
        }))()`,
        returnByValue: true,
      });
      const metrics = metricsRes?.result?.value ?? {};

      const shot = await client.send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: Boolean(step.fullPage ?? args.fullPage),
      });
      const safeName = String(step.name || "capture").replace(/[^a-zA-Z0-9_-]/g, "_");
      const pngPath = NodePath.join(args.out, `${safeName}.png`);
      NodeFS.writeFileSync(pngPath, Buffer.from(shot.data, "base64"));

      captures.push({
        name: step.name,
        screenshot: pngPath,
        overflowX: metrics.scrollWidth > metrics.innerWidth,
        ...metrics,
      });
    }

    const report = {
      target: targetUrl,
      browser: browserPath,
      viewport: { width, height },
      consoleErrorCount: consoleErrors.length,
      pageExceptionCount: pageExceptions.length,
      externalRequestCount: externalRequests.length,
      consoleErrors,
      pageExceptions,
      externalRequests,
      captures,
    };

    const reportPath = NodePath.join(args.out, "report.json");
    NodeFS.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
    console.log(JSON.stringify(report, null, 2));

    const hasFailures =
      consoleErrors.length > 0 ||
      pageExceptions.length > 0 ||
      (!args.allowExternal && externalRequests.length > 0);
    if (hasFailures) {
      process.exitCode = 1;
    }
    try {
      await client.send("Browser.close");
    } catch {
      // Best-effort graceful shutdown before terminating process handle.
    }
  } finally {
    client?.close();
    try {
      proc.kill("SIGKILL");
    } catch {
      // Already exited.
    }
    await sleep(120);
    try {
      NodeFS.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // Ignore transient file locks on Windows while headless browser shuts down.
    }
  }
  process.exit(process.exitCode ?? 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
