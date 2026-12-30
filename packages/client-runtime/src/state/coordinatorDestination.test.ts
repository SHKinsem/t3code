import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { resolveCoordinatorDestination } from "./coordinatorDestination.ts";

const projectId = ProjectId.make("shared-id");
const threadRef = {
  environmentId: EnvironmentId.make("remote"),
  threadId: ThreadId.make("thread"),
};
const input = {
  threadRef,
  projectId,
  coordinatorProjectKey: undefined,
  projectGroups: ["local", "remote"].map((projectKey) => ({
    projectKey,
    memberProjectRefs: [{ environmentId: EnvironmentId.make(projectKey), projectId }],
  })),
} as const;

it("routes a worker by both machine and project, falling back to home for missing projects", () => {
  expect(resolveCoordinatorDestination(input)).toEqual({
    kind: "worker",
    projectKey: "remote",
    threadRef,
  });
  expect(resolveCoordinatorDestination({ ...input, projectGroups: [] })).toEqual({ kind: "home" });
});

it("opens a project lead in its own Hub", () => {
  const lead = { ...input, coordinatorProjectKey: "remote" };
  expect(resolveCoordinatorDestination(lead)).toEqual({
    kind: "coordinator",
    projectKey: "remote",
    threadRef,
  });
});
