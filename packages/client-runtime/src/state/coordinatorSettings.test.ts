import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { resolveCoordinatorProfileLocks } from "./coordinatorProfiles.ts";
import {
  formatAdvancedRulesSummary,
  listConfiguredWakeCommands,
  selectDelegateEnvironment,
  updatePeerRoundsLimit,
  updatePeerRoundsWarn,
} from "./coordinatorSettings.ts";

describe("coordinatorSettings helpers", () => {
  it("keeps warn <= limit when adjusting peer rounds", () => {
    expect(updatePeerRoundsWarn({ warn: 4, limit: 6 }, 8)).toEqual({ warn: 8, limit: 8 });
    expect(updatePeerRoundsLimit({ warn: 6, limit: 8 }, 3)).toEqual({ warn: 3, limit: 3 });
    expect(updatePeerRoundsWarn({ warn: 4, limit: 6 }, 0)).toEqual({ warn: 1, limit: 6 });
    expect(updatePeerRoundsLimit({ warn: 4, limit: 6 }, 999)).toEqual({ warn: 4, limit: 100 });
  });

  it("sorts wake commands by resolved environment label and formats summary", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const items = listConfiguredWakeCommands(
      {
        [envA]: { command: "gcloud start vm-b" },
        [envB]: { command: "wakeonlan aa:bb", timeoutSeconds: 45 },
      },
      new Map([
        [envA, "GCP-DevBox"],
        [envB, "Desktop"],
      ]),
    );
    expect(items.map((item) => [item.label, item.timeoutSeconds])).toEqual([
      ["Desktop", 45],
      ["GCP-DevBox", 90],
    ]);
    expect(
      formatAdvancedRulesSummary({ peerRounds: { warn: 4, limit: 6 }, wakeCommandCount: 2 }),
    ).toBe("Peer rounds 4/6 · 2 wake commands · Triage 30s");
  });

  it("preserves remote projectId when re-selecting the same delegate environment and clears it on switch", () => {
    const gcp = EnvironmentId.make("env-gcp");
    const mac = EnvironmentId.make("env-mac");
    const projectId = ProjectId.make("proj-gcp");
    const current = { environmentId: gcp, projectId };

    expect(selectDelegateEnvironment(current, gcp)).toEqual({ environmentId: gcp, projectId });
    expect(selectDelegateEnvironment(current, mac)).toEqual({ environmentId: mac });
    expect(selectDelegateEnvironment(current, null)).toBeNull();
    expect(selectDelegateEnvironment(current, gcp, { mixed: true })).toEqual({
      environmentId: gcp,
    });
  });

  it("decouples coordinatorProfileId and quotaPacingActionMode managed locks", () => {
    const projectId = ProjectId.make("proj-1");

    // Locking coordinatorProfileId leaves quotaPacingActionMode unlocked.
    expect(
      resolveCoordinatorProfileLocks({
        canWrite: true,
        managedPolicy: { organization: "Acme", lockedSettings: ["coordinatorProfileId"] },
        selectionDisabled: true,
        actionModeDisabled: false,
        projectId,
      }),
    ).toEqual({ promptLocked: false, selectLocked: true, actionModeLocked: false });

    // Locking quotaPacingActionMode leaves coordinatorProfileId unlocked.
    expect(
      resolveCoordinatorProfileLocks({
        canWrite: true,
        managedPolicy: { organization: "Acme", lockedSettings: ["quotaPacingActionMode"] },
        selectionDisabled: false,
        actionModeDisabled: true,
        projectId,
      }),
    ).toEqual({ promptLocked: false, selectLocked: false, actionModeLocked: true });

    // Project-scoped managed lock on quotaPacingActionMode only locks actionMode.
    expect(
      resolveCoordinatorProfileLocks({
        canWrite: true,
        managedPolicy: {
          organization: "Acme",
          lockedSettings: [`projectSettingsOverrides.${projectId}.quotaPacingActionMode`],
        },
        projectId,
      }),
    ).toEqual({ promptLocked: false, selectLocked: false, actionModeLocked: true });
  });
});
