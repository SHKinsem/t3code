import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL_TIERS_CONFIG } from "@t3tools/contracts/modelTiers";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import { createSettingsSaveQueue } from "../settingsSaveQueue.ts";
import {
  addModelTierCandidate,
  addModelTierDefinition,
  addProjectTierCandidate,
  clearProjectTierOverride,
  commitQueuedGlobalModelTiers,
  commitQueuedProjectModelTierOverrides,
  countProjectModelTierOverrides,
  listEditableModelTiers,
  modelTierReservePercentChoices,
  moveModelTierCandidate,
  moveProjectTierCandidate,
  nextAvailableModelTierId,
  removeModelTierCandidate,
  removeModelTierDefinition,
  removeProjectTierAddition,
  resolveModelTiersLocks,
  resolveProjectTierCandidates,
  setModelTiersEnabled,
  toggleModelTierCandidateEnabled,
  toggleProjectTierCandidateDisabled,
  updateModelTierCandidate,
  updateModelTierDefinition,
} from "./modelTiers.ts";

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");
const gemini = ProviderInstanceId.make("antigravity");

describe("modelTiers helpers", () => {
  it("seeds starter T1-T3 tiers on first enable and expands up to T9", () => {
    const enabled = setModelTiersEnabled(DEFAULT_MODEL_TIERS_CONFIG, true);
    expect(enabled.enabled).toBe(true);
    expect(enabled.version).toBe(1);
    expect(listEditableModelTiers(enabled).map((entry) => entry.id)).toEqual(["T1", "T2", "T3"]);
    expect(nextAvailableModelTierId(enabled)).toBe("T4");

    const withT4 = addModelTierDefinition(enabled, "T4");
    expect(withT4.version).toBe(2);
    expect(withT4.tiers.T4?.name).toBe("Tier T4");
    expect(nextAvailableModelTierId(withT4)).toBe("T5");

    const removedT4 = removeModelTierDefinition(withT4, "T4");
    expect(removedT4.tiers.T4).toBeUndefined();
    expect(removedT4.version).toBe(3);
  });

  it("manages candidate queues: add, dedupe, reorder, cost/enabled update, and remove", () => {
    let config = setModelTiersEnabled(DEFAULT_MODEL_TIERS_CONFIG, true);
    const first = { instanceId: codex, model: "gpt-5.4" };
    const second = { instanceId: claude, model: "claude-opus-4-6" };

    config = addModelTierCandidate(config, "T1", first, "high");
    config = addModelTierCandidate(config, "T1", first, "high"); // duplicate ignored
    config = addModelTierCandidate(config, "T1", second, "medium");

    const candidates = config.tiers.T1!.candidates;
    expect(candidates.map((entry) => entry.selection.model)).toEqual([
      "gpt-5.4",
      "claude-opus-4-6",
    ]);

    const moved = moveModelTierCandidate(config, "T1", candidates[1]!.id, "up");
    expect(moved.tiers.T1!.candidates.map((entry) => entry.selection.model)).toEqual([
      "claude-opus-4-6",
      "gpt-5.4",
    ]);

    const disabled = updateModelTierCandidate(moved, "T1", candidates[1]!.id, {
      enabled: false,
      cost: "low",
    });
    expect(disabled.tiers.T1!.candidates[0]?.enabled).toBe(false);
    expect(disabled.tiers.T1!.candidates[0]?.cost).toBe("low");

    const updatedMeta = updateModelTierDefinition(disabled, "T1", {
      onExhausted: "downgrade",
      minRemainingPercent: 20,
    });
    expect(updatedMeta.tiers.T1?.onExhausted).toBe("downgrade");
    expect(updatedMeta.tiers.T1?.minRemainingPercent).toBe(20);

    const removed = removeModelTierCandidate(updatedMeta, "T1", candidates[0]!.id);
    expect(removed.tiers.T1!.candidates).toHaveLength(1);
  });

  it("supports project-level reorder, mute, additions, normalization, and per-tier restore", () => {
    let config = setModelTiersEnabled(DEFAULT_MODEL_TIERS_CONFIG, true);
    config = addModelTierCandidate(config, "T1", { instanceId: codex, model: "gpt-5.4" }, "high");
    config = addModelTierCandidate(
      config,
      "T1",
      { instanceId: claude, model: "claude-opus-4-6" },
      "high",
    );
    const tier = config.tiers.T1!;
    const [first, second] = tier.candidates;

    let overrides = moveProjectTierCandidate(tier, undefined, "T1", second!.id, "up");
    expect(countProjectModelTierOverrides(overrides)).toBe(1);
    expect(
      resolveProjectTierCandidates(tier, overrides.T1).map((entry) => entry.candidate.id),
    ).toEqual([second!.id, first!.id]);

    // Moving back to global order normalizes away redundant override.
    overrides = moveProjectTierCandidate(tier, overrides, "T1", second!.id, "down");
    expect(countProjectModelTierOverrides(overrides)).toBe(0);

    // Muting and adding project-only candidates.
    overrides = toggleProjectTierCandidateDisabled(tier, overrides, "T1", first!.id);
    overrides = addProjectTierCandidate(
      tier,
      overrides,
      "T1",
      { instanceId: gemini, model: "gemini-3-pro" },
      "medium",
    );
    const resolved = resolveProjectTierCandidates(tier, overrides.T1);
    expect(resolved[0]?.projectDisabled).toBe(true);
    expect(resolved[2]?.isAddition).toBe(true);

    overrides = removeProjectTierAddition(tier, overrides, "T1", resolved[2]!.candidate.id);
    expect(resolveProjectTierCandidates(tier, overrides.T1)).toHaveLength(2);

    overrides = clearProjectTierOverride(overrides, "T1");
    expect(countProjectModelTierOverrides(overrides)).toBe(0);
  });

  it("includes non-preset reserve percent values in sorted dropdown order", () => {
    expect(modelTierReservePercentChoices(10)).toEqual([0, 5, 10, 15, 20, 25]);
    expect(modelTierReservePercentChoices(12)).toEqual([0, 5, 10, 12, 15, 20, 25]);
    expect(modelTierReservePercentChoices(40)).toEqual([0, 5, 10, 15, 20, 25, 40]);
  });

  it("serializes rapid global model tier commits without lost writes or duplicate versions", async () => {
    const envId = EnvironmentId.make("env-mobile");
    let initialTiers = setModelTiersEnabled(DEFAULT_MODEL_TIERS_CONFIG, true);
    initialTiers = addModelTierCandidate(
      initialTiers,
      "T1",
      { instanceId: codex, model: "gpt-5.4" },
      "high",
    );
    initialTiers = addModelTierCandidate(
      initialTiers,
      "T1",
      { instanceId: claude, model: "claude-opus-4-6" },
      "high",
    );
    initialTiers = addModelTierCandidate(
      initialTiers,
      "T1",
      { instanceId: gemini, model: "gemini-4-neon" },
      "high",
    );
    const [first, , third] = initialTiers.tiers.T1!.candidates;

    // Client snapshot stays frozen at the pre-click settings while three taps fire rapidly.
    const staleClientCopy: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      modelTiers: initialTiers,
    };
    let serverStored: ServerSettings = staleClientCopy;
    const seenVersions: number[] = [];
    const queue = createSettingsSaveQueue(() => staleClientCopy);
    const firstGate = Promise.withResolvers<void>();

    const persist = async (patch: ServerSettingsPatch) => {
      if (seenVersions.length === 0) {
        await firstGate.promise;
      }
      if (patch.modelTiers) seenVersions.push(patch.modelTiers.version);
      serverStored = applyServerSettingsPatch(serverStored, patch);
      return { _tag: "Success" as const, value: serverStored };
    };

    const p1 = commitQueuedGlobalModelTiers({
      environmentId: envId,
      fallbackSettings: staleClientCopy,
      queue,
      transform: (current) => moveModelTierCandidate(current, "T1", third!.id, "up"),
      persist,
    });
    const p2 = commitQueuedGlobalModelTiers({
      environmentId: envId,
      fallbackSettings: staleClientCopy,
      queue,
      transform: (current) => moveModelTierCandidate(current, "T1", third!.id, "up"),
      persist,
    });
    const p3 = commitQueuedGlobalModelTiers({
      environmentId: envId,
      fallbackSettings: staleClientCopy,
      queue,
      transform: (current) => toggleModelTierCandidateEnabled(current, "T1", first!.id),
      persist,
    });

    firstGate.resolve();
    const results = await Promise.all([p1, p2, p3]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(seenVersions).toEqual([
      initialTiers.version + 1,
      initialTiers.version + 2,
      initialTiers.version + 3,
    ]);
    expect(serverStored.modelTiers.tiers.T1?.candidates.map((c) => c.id)).toEqual([
      third!.id,
      first!.id,
      initialTiers.tiers.T1!.candidates[1]!.id,
    ]);
    expect(
      serverStored.modelTiers.tiers.T1?.candidates.find((c) => c.id === first!.id)?.enabled,
    ).toBe(false);
  });

  it("serializes rapid project model tier override commits while preserving sibling overrides", async () => {
    const envId = EnvironmentId.make("env-mobile");
    const projectId = ProjectId.make("proj-mobile");
    let initialTiers = setModelTiersEnabled(DEFAULT_MODEL_TIERS_CONFIG, true);
    initialTiers = addModelTierCandidate(
      initialTiers,
      "T1",
      { instanceId: codex, model: "gpt-5.4" },
      "high",
    );
    initialTiers = addModelTierCandidate(
      initialTiers,
      "T1",
      { instanceId: claude, model: "claude-opus-4-6" },
      "high",
    );
    const [first, second] = initialTiers.tiers.T1!.candidates;

    const staleClientCopy: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      modelTiers: initialTiers,
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true },
      },
    };
    let serverStored: ServerSettings = staleClientCopy;
    const queue = createSettingsSaveQueue(() => staleClientCopy);
    const gate = Promise.withResolvers<void>();
    let calls = 0;

    const persist = async (patch: ServerSettingsPatch) => {
      calls += 1;
      if (calls === 1) await gate.promise;
      serverStored = applyServerSettingsPatch(serverStored, patch);
      return { _tag: "Success" as const, value: serverStored };
    };

    const p1 = commitQueuedProjectModelTierOverrides({
      environmentId: envId,
      projectId,
      fallbackSettings: staleClientCopy,
      queue,
      transform: (tiers, overrides) =>
        moveProjectTierCandidate(tiers.tiers.T1!, overrides, "T1", second!.id, "up"),
      persist,
    });
    const p2 = commitQueuedProjectModelTierOverrides({
      environmentId: envId,
      projectId,
      fallbackSettings: staleClientCopy,
      queue,
      transform: (tiers, overrides) =>
        toggleProjectTierCandidateDisabled(tiers.tiers.T1!, overrides, "T1", first!.id),
      persist,
    });

    gate.resolve();
    const results = await Promise.all([p1, p2]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(serverStored.projectSettingsOverrides[projectId]?.defaultAutoPull).toBe(true);
    expect(serverStored.projectSettingsOverrides[projectId]?.modelTierOverrides?.T1).toEqual({
      order: [second!.id, first!.id],
      disabled: [first!.id],
    });
  });

  it("locks both global and project model tiers on modelTiers managed policy (not projectSettingsOverrides)", () => {
    const projectId = ProjectId.make("proj-policy");
    const unlocked = resolveModelTiersLocks({
      singleEnvironment: true,
      projectId,
      canWriteGlobal: true,
      canWriteProject: true,
      managedPolicy: { organization: "Acme", lockedSettings: ["projectSettingsOverrides"] },
    });
    expect(unlocked).toEqual({ globalTiersLocked: false, projectOverridesLocked: false });

    const lockedByModelTiers = resolveModelTiersLocks({
      singleEnvironment: true,
      projectId,
      canWriteGlobal: true,
      canWriteProject: true,
      managedPolicy: { organization: "Acme", lockedSettings: ["modelTiers"] },
    });
    expect(lockedByModelTiers).toEqual({ globalTiersLocked: true, projectOverridesLocked: true });

    const multiEnv = resolveModelTiersLocks({
      singleEnvironment: false,
      projectId: null,
      canWriteGlobal: true,
      managedPolicy: undefined,
    });
    expect(multiEnv).toEqual({ globalTiersLocked: true, projectOverridesLocked: true });
  });
});
