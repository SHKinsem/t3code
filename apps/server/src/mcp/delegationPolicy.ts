import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  delegationAssignment,
  independentReviewState,
  topicReviewHead,
  type OrchestrationV2Subagent,
  type OrchestrationV2Run,
  isDelegatedAppThread,
  isTopicCoordinator,
  type DelegationAssignment,
  type IndependentReview,
  type OrchestrationV2AppThread,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  type OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { reportSchema } from "./delegatedTaskModes.ts";

type Parent = Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "delegatedFrom" | "linkOrigin">;
export const depthDenied = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "Delegation stops at L2. Only a project Coordinator can start an L1 topic, and only that topic can delegate L2 work. L3 and top-level launches by workers are disabled.",
});

export function delegationDepth(thread: Parent): 0 | 1 | 2 {
  if (isTopicCoordinator(thread)) return 1;
  return isDelegatedAppThread(thread) || thread.linkOrigin || delegationAssignment(thread) ? 2 : 0;
}

export function childAssignment(
  parent: Parent,
  environmentId: EnvironmentId,
  topic: boolean,
  review?: IndependentReview,
): DelegationAssignment {
  return {
    parent: { environmentId, threadId: parent.id },
    depth: delegationDepth(parent) === 0 ? 1 : 2,
    ...(topic ? { topic: true } : {}),
    ...(review ? { review } : {}),
  };
}

export const guardDelegation = (
  parent: Parent,
  coordinator: boolean,
  input: OrchestratorMcpDelegateTaskInput,
) => {
  const depth = delegationDepth(parent);
  if (depth === 2 || (input.topic && (depth !== 0 || !coordinator || input.role === "review")))
    return Effect.fail(depthDenied);
  if (
    depth === 1 &&
    input.role === "review" &&
    (!input.target?.model || !(input.target.providerInstanceId || input.target.driverKind))
  ) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "model_unavailable",
        message:
          "Select a different provider and model explicitly for an independent review. No default or fallback model will be used.",
      }),
    );
  }
  return Effect.void;
};

export const supportsDelegationLock = (driver: string) =>
  driver === "codex" || driver === "claudeAgent" || driver === "antigravity";

function modelFamily(model: string) {
  const name = model.toLowerCase();
  if (/claude|opus|sonnet|haiku/u.test(name)) return "claude";
  if (/gemini|neon|argon|carbon|helium|hydrogen/u.test(name)) return "gemini";
  if (/gpt|codex|astra|\bo[134]\b/u.test(name)) return "openai";
  return name.split(/[/:.\s_-]/u)[0];
}

export const independentModels = (implementer: ModelSelection, reviewer: ModelSelection) =>
  implementer.instanceId !== reviewer.instanceId &&
  modelFamily(implementer.model) !== modelFamily(reviewer.model);

export const independentReviewPrompt = (sha: string) =>
  `Independently review commit ${sha} in this clean checkout. Read only. Inspect the code and tests without contacting other threads. Report evidence, file locations, P0 and P1 counts and remaining issues. Pass only if neither P0 nor P1 remains. Submit the structured report with t3_submit_output.`;

export function independentReviewSchema() {
  const base = reportSchema("review");
  return {
    ...base,
    required: [...base.required, "p0", "p1", "verdict"],
    properties: {
      ...base.properties,
      p0: { type: "integer", minimum: 0 },
      p1: { type: "integer", minimum: 0 },
      verdict: { type: "string", enum: ["pass", "changes_requested"] },
    },
  };
}

export const readTopicHead = Effect.fn("delegationPolicy.readTopicHead")(function* (
  cwd: string | null,
) {
  if (!cwd) return undefined;
  const git = yield* GitVcsDriver.GitVcsDriver;
  return yield* git
    .statusDetailsLocal(cwd, {
      fullStatCheck: true,
      includeBranchChanges: false,
      includeDivergence: false,
      includeNumstat: false,
    })
    .pipe(
      Effect.map(topicReviewHead),
      Effect.orElseSucceed(() => undefined),
    );
});

// Only the newest review of this topic can release its branch. A rolled-back
// run, model fallback or unavailable checkout must never count as a pass.
export function topicDelivery(
  topic: Pick<OrchestrationV2AppThread, "id" | "modelSelection">,
  records: {
    readonly subagents: readonly OrchestrationV2Subagent[];
    readonly runs: readonly OrchestrationV2Run[];
  },
  head: string | null | undefined,
) {
  const rolledBack = new Set(
    records.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  let latest: OrchestrationV2Subagent | undefined;
  for (const task of records.subagents) {
    const stamp = task.assignment;
    if (
      stamp?.depth !== 2 ||
      !stamp.review ||
      stamp.parent.threadId !== topic.id ||
      task.threadId !== topic.id ||
      task.origin !== "app_owned" ||
      (task.runId && rolledBack.has(task.runId))
    )
      continue;
    if (
      !latest ||
      DateTime.isGreaterThanOrEqualTo(
        task.startedAt ?? task.updatedAt,
        latest.startedAt ?? latest.updatedAt,
      )
    )
      latest = task;
  }
  const review = latest?.assignment?.review;
  if (
    !latest ||
    !review ||
    !independentModels(topic.modelSelection, review.reviewer) ||
    latest.providerInstanceId !== review.reviewer.instanceId ||
    !(latest.childThreadId || latest.remoteChild)
  )
    return "unknown";
  return independentReviewState(latest, head);
}

export function validAssignment(
  parent: Parent & Pick<OrchestrationV2AppThread, "modelSelection">,
  environmentId: EnvironmentId | undefined,
  stamp: DelegationAssignment | undefined,
  role: OrchestrationV2DelegatedFrom["role"],
) {
  const depth = delegationDepth(parent);
  if (depth === 2 || (depth === 1 && !stamp)) return false;
  if (!stamp) return true;
  return (
    stamp.parent.threadId === parent.id &&
    (!environmentId || stamp.parent.environmentId === environmentId) &&
    stamp.depth === depth + 1 &&
    (!stamp.topic || depth === 0) &&
    !!stamp.review === (depth === 1 && role === "review") &&
    (!stamp.review ||
      (stamp.review.implementer.instanceId === parent.modelSelection.instanceId &&
        stamp.review.implementer.model === parent.modelSelection.model &&
        independentModels(stamp.review.implementer, stamp.review.reviewer)))
  );
}

export function validPeerAssignment(
  origin: OrchestrationV2DelegatedFrom | undefined,
  sender: OrchestrationV2LinkedSender | undefined,
  parentDepth: 0 | 1 | undefined,
) {
  const stamp = origin?.assignment;
  if (!stamp) {
    if (!origin) return !!sender && (parentDepth === undefined || parentDepth === 0);
    // The handler authenticates the link. Legacy peers may omit sender metadata.
    // With no assignment this can only become a leaf, even for a coordinator.
    return (
      parentDepth === undefined &&
      (!sender ||
        (origin.threadId === sender.threadId && origin.environmentId === sender.environmentId))
    );
  }
  return (
    !!origin?.projectId &&
    !!sender &&
    parentDepth !== undefined &&
    stamp.parent.threadId === sender.threadId &&
    origin.threadId === sender.threadId &&
    stamp.parent.environmentId === sender.environmentId &&
    origin.environmentId === sender.environmentId &&
    stamp.depth === parentDepth + 1 &&
    (parentDepth === 0 || origin.workerMcpServers !== undefined) &&
    (!stamp.topic ||
      (parentDepth === 0 && origin.workerMcpServers !== undefined && origin.role !== "review")) &&
    !!stamp.review === (parentDepth === 1 && origin.role === "review") &&
    (!stamp.review || independentModels(stamp.review.implementer, stamp.review.reviewer))
  );
}
