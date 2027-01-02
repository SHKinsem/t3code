import { DEFAULT_MODEL_TIERS_CONFIG } from "@t3tools/contracts/modelTiers";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  addModelTierCandidate,
  addModelTierDefinition,
  addProjectTierCandidate,
  clearProjectTierOverride,
  countProjectModelTierOverrides,
  listEditableModelTiers,
  moveModelTierCandidate,
  moveProjectTierCandidate,
  nextAvailableModelTierId,
  removeModelTierCandidate,
  removeModelTierDefinition,
  removeProjectTierAddition,
  resolveProjectTierCandidates,
  setModelTiersEnabled,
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
});
