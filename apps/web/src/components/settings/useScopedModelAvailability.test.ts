import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { describe, expect, it } from "vite-plus/test";

import type { ScopedSettingsTarget } from "./scopedSettings";
import { targetsLackingModel } from "./useScopedModelAvailability";

const envLocal = EnvironmentId.make("env-local");
const envWorkstation = EnvironmentId.make("env-workstation");
const envRemoteGcp = EnvironmentId.make("env-gcp");
const antigravityId = ProviderInstanceId.make("antigravity");
const codexId = ProviderInstanceId.make("codex");

function makeProvider(
  instanceId: ProviderInstanceId,
  driver: string,
  models: ReadonlyArray<string>,
  patch: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2027-01-01T00:00:00.000Z",
    models: models.map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
    ...patch,
  };
}

function makeTarget(
  environmentId: EnvironmentId,
  label: string,
  settings = DEFAULT_SERVER_SETTINGS,
): ScopedSettingsTarget {
  return {
    environmentId,
    label,
    projectId: null,
    settings,
    sources: resolveProjectSettings(settings, null).sources,
  };
}

describe("targetsLackingModel", () => {
  it("allows saving defaultCoordinatorModelSelection and defaultDelegateModelSelection on Antigravity across multiple environments", () => {
    const antigravity = makeProvider(antigravityId, "antigravity", ["gemini-4-neon"], {
      supportsTextGeneration: false,
    });
    const codex = makeProvider(codexId, "codex", ["gpt-5.4"]);
    const providersByEnv = new Map<EnvironmentId, ReadonlyArray<ServerProvider>>([
      [envLocal, [antigravity, codex]],
      [envWorkstation, [antigravity, codex]],
    ]);
    const deps = {
      readProviders: (id: EnvironmentId) => providersByEnv.get(id),
      clientSettings: DEFAULT_CLIENT_SETTINGS,
    };

    const settingsWithAntigravity = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [antigravityId]: {
          driver: ProviderDriverKind.make("antigravity"),
          enabled: true,
          config: {},
        },
      },
    };
    const targets = [
      makeTarget(envLocal, "Local", settingsWithAntigravity),
      makeTarget(envWorkstation, "Workstation", settingsWithAntigravity),
    ];
    const selection = { instanceId: antigravityId, model: "gemini-4-neon" };

    expect(
      targetsLackingModel(
        targets,
        targets[0]!,
        { defaultCoordinatorModelSelection: selection },
        deps,
      ),
    ).toEqual([]);
    expect(
      targetsLackingModel(targets, targets[0]!, { defaultDelegateModelSelection: selection }, deps),
    ).toEqual([]);

    // Genuine text-generation keys still enforce supportsTextGeneration !== false.
    expect(
      targetsLackingModel(targets, targets[0]!, { textGenerationModelSelection: selection }, deps),
    ).toEqual(targets);
    expect(
      targetsLackingModel(
        targets,
        targets[0]!,
        { sourceControlWriterModelSelection: selection },
        deps,
      ),
    ).toEqual(targets);
  });

  it("skips local target model checks for defaultDelegateModelSelection when a remote defaultDelegateEnvironment is configured", () => {
    // Local machines only have Antigravity; the remote GCP environment has Codex gpt-5.4.
    const antigravity = makeProvider(antigravityId, "antigravity", ["gemini-4-neon"]);
    const remoteCodex = makeProvider(codexId, "codex", ["gpt-5.4"]);
    const providersByEnv = new Map<EnvironmentId, ReadonlyArray<ServerProvider>>([
      [envLocal, [antigravity]],
      [envWorkstation, [antigravity]],
      [envRemoteGcp, [remoteCodex]],
    ]);
    const deps = {
      readProviders: (id: EnvironmentId) => providersByEnv.get(id),
      clientSettings: DEFAULT_CLIENT_SETTINGS,
    };

    const remoteSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultDelegateEnvironment: { environmentId: envRemoteGcp },
    };
    const bothRemote = [
      makeTarget(envLocal, "Local", remoteSettings),
      makeTarget(envWorkstation, "Workstation", remoteSettings),
    ];

    expect(
      targetsLackingModel(
        bothRemote,
        bothRemote[0]!,
        { defaultDelegateModelSelection: { instanceId: codexId, model: "gpt-5.4" } },
        deps,
      ),
    ).toEqual([]);

    // When one target delegates remotely and another runs locally without Codex, only the local target lacks it.
    const mixed = [
      makeTarget(envLocal, "Local", remoteSettings),
      makeTarget(envWorkstation, "Workstation", DEFAULT_SERVER_SETTINGS),
    ];
    expect(
      targetsLackingModel(
        mixed,
        mixed[0]!,
        { defaultDelegateModelSelection: { instanceId: codexId, model: "gpt-5.4" } },
        deps,
      ),
    ).toEqual([mixed[1]]);

    // When the same patch sets a remote defaultDelegateEnvironment, local targets are skipped too.
    const bothLocal = [
      makeTarget(envLocal, "Local", DEFAULT_SERVER_SETTINGS),
      makeTarget(envWorkstation, "Workstation", DEFAULT_SERVER_SETTINGS),
    ];
    expect(
      targetsLackingModel(
        bothLocal,
        bothLocal[0]!,
        {
          defaultDelegateEnvironment: { environmentId: envRemoteGcp },
          defaultDelegateModelSelection: { instanceId: codexId, model: "gpt-5.4" },
        },
        deps,
      ),
    ).toEqual([]);
  });
});
