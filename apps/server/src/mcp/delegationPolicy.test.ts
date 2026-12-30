import { EnvironmentId, NodeId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DelegationAssignment,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  childAssignment,
  delegationDepth,
  guardDelegation,
  independentModels,
  topicDelivery,
  validAssignment,
  validPeerAssignment,
} from "./delegationPolicy.ts";

const decodeAssignment = Schema.decodeUnknownSync(DelegationAssignment);
const isAssignment = Schema.is(DelegationAssignment);
const here = EnvironmentId.make("here");
const there = EnvironmentId.make("there");
const rootId = ThreadId.make("root");
const implementer = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.3-astra" };
const reviewer = { instanceId: ProviderInstanceId.make("antigravity"), model: "neon" };
const root = {
  id: rootId,
  modelSelection: implementer,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: rootId },
};
const stamp = childAssignment(root, here, true);
const topic = {
  ...root,
  id: ThreadId.make("topic"),
  lineage: {
    ...root.lineage,
    assignment: stamp,
    parentThreadId: rootId,
    relationshipToParent: "subagent" as const,
  },
};
const sender = { threadId: rootId, environmentId: here, title: "main" };
const origin = {
  ...sender,
  projectId: ProjectId.make("project"),
  workerMcpServers: [],
  assignment: stamp,
};
const linkedTopic = { ...topic, lineage: root.lineage, delegatedFrom: origin };
const review = { implementer, reviewer, commitSha: "a".repeat(40) };
const local = childAssignment(topic, here, false, review);

describe("delegation policy", () => {
  it("restores only scoped topic grants and refuses legacy or mismatched parents", () => {
    const restored = decodeAssignment(JSON.parse(JSON.stringify(stamp)));
    expect(delegationDepth(root)).toBe(0);
    expect(delegationDepth({ ...topic, lineage: { ...topic.lineage, assignment: restored } })).toBe(
      1,
    );
    expect(
      delegationDepth({ ...topic, lineage: { ...topic.lineage, assignment: undefined } }),
    ).toBe(2);
    expect(
      delegationDepth({ ...topic, lineage: { ...topic.lineage, parentThreadId: topic.id } }),
    ).toBe(2);
    expect(validAssignment(root, here, stamp, undefined)).toBe(true);
    expect(validAssignment(root, there, stamp, undefined)).toBe(false);
    expect(validAssignment(topic, here, undefined, "review")).toBe(false);
    expect(validAssignment(topic, here, local, "review")).toBe(true);
    expect(validAssignment(topic, here, { ...local, topic: true }, "review")).toBe(false);
    expect(validAssignment(topic, here, { ...local, review: undefined }, "review")).toBe(false);
    expect(isAssignment({ ...local, review: { ...review, commitSha: "HEAD" } })).toBe(false);
  });
  it.effect(
    "checks both directions of mixed chains and rejects missing sender, depth or worker policy",
    () =>
      Effect.gen(function* () {
        expect(validPeerAssignment(origin, sender, 0)).toBe(true);
        expect(validPeerAssignment(origin, undefined, 0)).toBe(false);
        expect(validPeerAssignment(origin, sender, undefined)).toBe(false);
        expect(validPeerAssignment(origin, { ...sender, environmentId: there }, 0)).toBe(false);
        expect(delegationDepth(linkedTopic)).toBe(1);
        const second = childAssignment(linkedTopic, there, false);
        expect(validAssignment(linkedTopic, there, second, undefined)).toBe(true);
        const remote = {
          ...origin,
          threadId: topic.id,
          role: "review" as const,
          assignment: local,
        };
        expect(validPeerAssignment(remote, remote, 1)).toBe(true);
        expect(validPeerAssignment({ ...remote, workerMcpServers: undefined }, remote, 1)).toBe(
          false,
        );
        expect(validPeerAssignment(remote, remote, 0)).toBe(false);
        for (const leaf of [
          { ...root, id: ThreadId.make("leaf"), delegatedFrom: remote },
          {
            ...topic,
            id: ThreadId.make("leaf"),
            lineage: { ...topic.lineage, parentThreadId: topic.id, assignment: second },
          },
        ]) {
          expect(delegationDepth(leaf)).toBe(2);
          expect(validAssignment(leaf, there, undefined, undefined)).toBe(false);
          expect(
            (yield* Effect.flip(guardDelegation(leaf, true, { task: "again" }))).message,
          ).toContain("L3");
        }
      }),
  );
  it.effect("requires a Coordinator, explicit review target and heterogeneous families", () =>
    Effect.gen(function* () {
      expect(
        (yield* Effect.flip(guardDelegation(root, false, { topic: true, task: "launch" }))).code,
      ).toBe("capability_denied");
      expect(
        (yield* Effect.flip(guardDelegation(topic, false, { role: "review", task: "review" })))
          .code,
      ).toBe("model_unavailable");
      expect(independentModels(implementer, reviewer)).toBe(true);
      for (const model of ["carbon", "helium", "hydrogen", "argon", "gemini-4-neon"]) {
        expect(independentModels(reviewer, { ...implementer, model })).toBe(false);
      }
      expect(independentModels(implementer, { ...reviewer, model: "codex-mini" })).toBe(false);
      expect(independentModels(implementer, { ...implementer, model: "neon" })).toBe(false);
    }),
  );
  it("withholds delivery until a fresh review clears both P0 and P1", () => {
    const now = DateTime.makeUnsafe("2026-12-21T12:00:00.000Z");
    const task: OrchestrationV2Subagent = {
      assignment: local,
      id: NodeId.make("review"),
      threadId: topic.id,
      runId: null,
      parentNodeId: NodeId.make("origin"),
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("antigravity"),
      providerInstanceId: reviewer.instanceId,
      providerThreadId: null,
      childThreadId: ThreadId.make("audit"),
      nativeTaskRef: null,
      prompt: "Review",
      title: "Audit",
      model: "neon",
      executedModel: "neon",
      status: "completed",
      result: null,
      report: { verdict: "pass", p0: 0, p1: 0 },
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    const delivery = (...subagents: OrchestrationV2Subagent[]) =>
      topicDelivery(topic, { subagents, runs: [] }, review.commitSha);
    expect(delivery()).toBe("unknown");
    expect(topicDelivery(topic, { runs: [], subagents: [task] }, null)).toBe("stale");
    expect(topicDelivery(topic, { runs: [], subagents: [task] }, undefined)).toBe("unknown");
    for (const executedModel of ["gemini", "neon-latest", "neon-high-low", undefined]) {
      expect(delivery({ ...task, executedModel })).toBe("unknown");
    }
    expect(delivery({ ...task, executedModel: "neon-high" })).toBe("passed");
    const findings = { ...task, report: { verdict: "pass", p0: 0, p1: 1 } };
    expect(delivery(task, findings)).toBe("blocked");
    expect(delivery(findings, task)).toBe("passed");
    expect(topicDelivery(topic, { runs: [], subagents: [task] }, "b".repeat(40))).toBe("stale");
  });
});
