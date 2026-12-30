import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";

export function resolveCoordinatorDestination(input: {
  threadRef: ScopedThreadRef;
  projectId: ScopedProjectRef["projectId"] | undefined;
  coordinatorProjectKey: string | undefined;
  projectGroups: readonly { projectKey: string; memberProjectRefs: readonly ScopedProjectRef[] }[];
}) {
  if (input.coordinatorProjectKey)
    return {
      kind: "coordinator",
      projectKey: input.coordinatorProjectKey,
      threadRef: input.threadRef,
    } as const;
  const project = input.projectGroups.find((group) =>
    group.memberProjectRefs.some(
      (ref) =>
        ref.environmentId === input.threadRef.environmentId && ref.projectId === input.projectId,
    ),
  );
  return project
    ? ({ kind: "worker", projectKey: project.projectKey, threadRef: input.threadRef } as const)
    : ({ kind: "home" } as const);
}
