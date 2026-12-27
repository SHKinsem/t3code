import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { resolveWorkspaceDestination } from "./workspaceMode.ts";

const projectId = ProjectId.make("shared-id");
const threadRef = {
  environmentId: EnvironmentId.make("remote"),
  threadId: ThreadId.make("thread"),
};
const input = {
  mode: "coordinator",
  threadRef,
  projectId,
  coordinatorProjectKey: undefined,
  projectGroups: ["local", "remote"].map((projectKey) => ({
    projectKey,
    memberProjectRefs: [{ environmentId: EnvironmentId.make(projectKey), projectId }],
  })),
} as const;

it("routes a worker by both machine and project, falling back to home for missing projects", () => {
  expect(resolveWorkspaceDestination(input)).toEqual({
    kind: "worker",
    projectKey: "remote",
    threadRef,
  });
  expect(resolveWorkspaceDestination({ ...input, projectGroups: [] })).toEqual({ kind: "home" });
});

it("opens the project lead only in Coordinator mode", () => {
  const lead = { ...input, coordinatorProjectKey: "remote" };
  expect(resolveWorkspaceDestination(lead)).toEqual({
    kind: "coordinator",
    projectKey: "remote",
    threadRef,
  });
  expect(resolveWorkspaceDestination({ ...lead, mode: "classic" })).toEqual({
    kind: "classic",
    threadRef,
  });
});
