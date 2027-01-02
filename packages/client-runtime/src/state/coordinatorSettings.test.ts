import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  formatAdvancedRulesSummary,
  listConfiguredWakeCommands,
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
});
