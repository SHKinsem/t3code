import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import { patchProjectOverrides } from "./scopedSettings.ts";

const projectId = ProjectId.make("project-coord");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const antigravity = ProviderInstanceId.make("antigravity");

describe("patchProjectOverrides model selections", () => {
  it("replaces defaultCoordinatorModelSelection without leaking previous model options", () => {
    const initial = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultCoordinatorModelSelection: createModelSelection(claude, "claude-opus-4-6", [
        { id: "effort", value: "high" },
        { id: "thinking", value: true },
      ]),
    };

    const switched = patchProjectOverrides(initial, projectId, {
      defaultCoordinatorModelSelection: createModelSelection(codex, "gpt-5.4"),
    });
    expect(switched.defaultCoordinatorModelSelection).toEqual({
      instanceId: codex,
      model: "gpt-5.4",
    });
    expect(switched.defaultCoordinatorModelSelection?.options).toBeUndefined();

    // Switching again at project scope from a project override with options drops old options too.
    const withProjectOverride = {
      ...initial,
      projectSettingsOverrides: {
        [projectId]: {
          defaultCoordinatorModelSelection: createModelSelection(antigravity, "gemini-4-neon", [
            { id: "thought_level", value: "xhigh" },
          ]),
        },
      },
    };
    const switchedAgain = patchProjectOverrides(withProjectOverride, projectId, {
      defaultCoordinatorModelSelection: createModelSelection(codex, "gpt-5.4-mini"),
    });
    expect(switchedAgain.defaultCoordinatorModelSelection).toEqual({
      instanceId: codex,
      model: "gpt-5.4-mini",
    });
    expect(switchedAgain.defaultCoordinatorModelSelection?.options).toBeUndefined();

    // Resetting to null records an explicit null override (inherits automatic / clears global).
    const cleared = patchProjectOverrides(withProjectOverride, projectId, {
      defaultCoordinatorModelSelection: null,
    });
    expect(cleared.defaultCoordinatorModelSelection).toBeNull();
  });

  it("replaces defaultDelegateModelSelection without leaking previous model options", () => {
    const initial = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultDelegateModelSelection: createModelSelection(antigravity, "gemini-4-neon", [
        { id: "thought_level", value: "high" },
      ]),
    };

    const switched = patchProjectOverrides(initial, projectId, {
      defaultDelegateModelSelection: createModelSelection(codex, "gpt-5.4"),
    });
    expect(switched.defaultDelegateModelSelection).toEqual({
      instanceId: codex,
      model: "gpt-5.4",
    });
    expect(switched.defaultDelegateModelSelection?.options).toBeUndefined();
  });
});
