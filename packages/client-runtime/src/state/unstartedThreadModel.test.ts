import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  classicThreadModels,
  resolveUnstartedThreadModelSelection,
} from "./unstartedThreadModel.ts";

const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const claude = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-4-6" };
const unstarted = { modelSelection: codex, latestRun: null, itemCount: 0, runtime: null };

function codexProvider(fields: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: codex.instanceId,
    enabled: true,
    installed: false,
    status: "error",
    auth: { status: "unknown" },
    ...fields,
  } as ServerProvider;
}

describe("resolveUnstartedThreadModelSelection", () => {
  it("replaces an unstarted thread's seed whose agent is not installed", () => {
    expect(resolveUnstartedThreadModelSelection(unstarted, [codexProvider({})], () => claude)).toBe(
      claude,
    );
  });

  it("replaces an unstarted thread's seed whose agent is disabled", () => {
    const disabled = [codexProvider({ enabled: false, status: "disabled" })];
    expect(resolveUnstartedThreadModelSelection(unstarted, disabled, () => claude)).toBe(claude);
  });

  it("keeps the seed while its agent is still being checked, or once the thread started", () => {
    const checking = [codexProvider({ status: "warning" })];
    expect(resolveUnstartedThreadModelSelection(unstarted, checking, () => claude)).toBe(codex);
    const started = { ...unstarted, itemCount: 1 };
    expect(resolveUnstartedThreadModelSelection(started, [codexProvider({})], () => claude)).toBe(
      codex,
    );
  });

  it("replaces a seed whose provider instance was removed", () => {
    const custom = { instanceId: ProviderInstanceId.make("codex-custom"), model: "gpt-5.4" };
    const seeded = { ...unstarted, modelSelection: custom };
    const loaded = [codexProvider({ installed: true, status: "ready" })];
    const resolveDefault = vi.fn(() => claude);
    expect(resolveUnstartedThreadModelSelection(seeded, loaded, resolveDefault)).toBe(claude);
    expect(resolveDefault).toHaveBeenCalledTimes(1);
    expect(resolveUnstartedThreadModelSelection(seeded, [], resolveDefault)).toBe(custom);
    expect(resolveDefault).toHaveBeenCalledTimes(1);
    expect(resolveUnstartedThreadModelSelection(seeded, loaded, () => null)).toBe(custom);
  });
});

it("excludes dedicated instances from defaults, sticky picks and quota fallback candidates", () => {
  const dedicated = codexProvider({ displayName: "Antigravity COORDINATOR" });
  const ordinary = codexProvider({
    instanceId: claude.instanceId,
    installed: true,
    status: "ready",
  });
  const byId = codexProvider({ instanceId: ProviderInstanceId.make("local-Coordinator-1") });
  const models = classicThreadModels([dedicated, byId, ordinary]);
  expect(models.providers).toEqual([ordinary]);
  expect(models.selection(codex)).toBeNull();
  expect(models.selection(claude)).toBe(claude);
  expect(models.allows(byId.instanceId)).toBe(false);
});

it("keeps a healthy Coordinator when built-in providers cannot start", () => {
  const lead = codexProvider({
    instanceId: claude.instanceId,
    displayName: "Coordinator",
    installed: true,
    status: "ready",
  });
  for (const ordinary of [
    codexProvider({}),
    codexProvider({ installed: true }),
    codexProvider({ installed: true, status: "ready", auth: { status: "unauthenticated" } }),
  ]) {
    const models = classicThreadModels([ordinary, lead]);
    expect(models.providers).toContain(lead);
    expect(models.selection(claude)).toBe(claude);
  }
});

it("retains all candidates when no ordinary provider is enabled and available", () => {
  const lead = codexProvider({ displayName: "Coordinator" });
  const byId = codexProvider({ instanceId: ProviderInstanceId.make("remote-Coordinator") });
  const disabled = codexProvider({ instanceId: claude.instanceId, enabled: false });
  const unavailable = codexProvider({
    instanceId: ProviderInstanceId.make("other"),
    availability: "unavailable",
  });
  for (const providers of [[], [lead, byId], [lead, disabled, unavailable]]) {
    const models = classicThreadModels(providers);
    expect(models.providers).toEqual(providers);
    expect(models.selection(codex)).toBe(codex);
    expect(models.allows(byId.instanceId)).toBe(true);
  }
});
