import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type {
  SidebarProjectGroupingMode,
  SidebarProjectSortOrder,
} from "@t3tools/contracts/settings";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import { mSource, type M } from "gt-i18n";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import {
  buildProjectGroups,
  derivePhysicalProjectKey,
  memberIconFallbacks,
  pickableProjectGroups,
  projectDisplayNamesByKey,
  resolveScratchProjectScopeKey,
} from "./projectGrouping.ts";
import {
  orderProjectGroupsManually,
  sidebarProjectLookupKeys,
  sidebarProjectStorageKey,
} from "./sidebarLayoutSync.ts";
import {
  resolveProjectSectionId,
  sidebarProjectSectionLookupKeys,
  sidebarProjectSectionStorageKey,
} from "./sidebarProjectSections.ts";
import type { SidebarProjectSectionsConfig } from "@t3tools/contracts/settings";
import { getThreadSortTimestamp, toSortableTimestamp } from "./threadSort.ts";

/** The project choices of a mobile thread list's filter: one per project group. */
export type HomeProjectSortOrder = SidebarProjectSortOrder;

export interface HomeProjectScope {
  readonly key: string;
  readonly title: string;
  readonly representative: EnvironmentProject;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly projectRefs: ReadonlyArray<ScopedProjectRef>;
  readonly pinned: boolean;
  readonly archived: boolean;
}

const projectKey = (environmentId: EnvironmentId, projectId: ProjectId) =>
  `${environmentId}:${projectId}`;

function getProjectSortTimestamp(
  project: EnvironmentProject,
  sortOrder: Exclude<HomeProjectSortOrder, "manual">,
): number {
  return sortOrder === "created_at"
    ? (toSortableTimestamp(project.createdAt) ?? Number.NEGATIVE_INFINITY)
    : (toSortableTimestamp(project.updatedAt) ??
        toSortableTimestamp(project.createdAt) ??
        Number.NEGATIVE_INFINITY);
}

export function homeProjectScopeStorageKey(scope: HomeProjectScope): string {
  return sidebarProjectStorageKey({
    key: scope.key,
    isScratch: scope.representative.isScratch,
  });
}

export function homeProjectScopeLookupKeys(
  scope: HomeProjectScope,
  otherStorageKeys?: ReadonlySet<string>,
): string[] {
  return sidebarProjectLookupKeys({
    key: scope.key,
    isScratch: scope.representative.isScratch,
    members: scope.projects.map((project) => ({
      environmentId: project.environmentId,
      id: project.id,
      workspaceRoot: project.workspaceRoot,
      physicalProjectKey: derivePhysicalProjectKey(project),
      repositoryIdentity: project.repositoryIdentity,
      isScratch: project.isScratch,
    })),
    otherStorageKeys,
  });
}

export function homeProjectScopeSectionLookupKeys(
  scope: HomeProjectScope,
  otherStorageKeys?: ReadonlySet<string>,
): string[] {
  return sidebarProjectSectionLookupKeys({
    isScratch: scope.representative.isScratch,
    projectKey: scope.key,
    settingsKey: scope.key,
    memberProjects: scope.projects.map((project) => ({
      environmentId: project.environmentId,
      id: project.id,
      workspaceRoot: project.workspaceRoot,
      physicalProjectKey: derivePhysicalProjectKey(project),
      repositoryIdentity: project.repositoryIdentity,
      ...(project.isScratch ? { isScratch: true as const } : {}),
    })),
    otherStorageKeys,
  });
}

export function homeProjectScopeSectionStorageKey(scope: HomeProjectScope): string {
  return sidebarProjectSectionStorageKey({
    isScratch: scope.representative.isScratch,
    projectKey: scope.key,
    settingsKey: scope.key,
  });
}

export function buildHomeProjectScopes(
  input: {
    readonly projects: ReadonlyArray<EnvironmentProject>;
    readonly environmentId: EnvironmentId | null;
    readonly projectGroupingMode: SidebarProjectGroupingMode;
    readonly projectGroupingOverrides?: Record<string, SidebarProjectGroupingMode> | undefined;
  },
  resolve: M = mSource,
): ReadonlyArray<HomeProjectScope> {
  const projects = input.projects.filter(
    (project) => input.environmentId === null || project.environmentId === input.environmentId,
  );
  return buildProjectGroups(
    {
      projects,
      groupScratchProjects: true,
      settings: {
        sidebarProjectGroupingMode: input.projectGroupingMode,
        sidebarProjectGroupingOverrides: input.projectGroupingOverrides ?? {},
      },
    },
    resolve,
  ).map((group) => {
    return {
      key: group.key,
      title: group.label,
      representative: group.representative,
      projects: group.members.map((member) => member.project),
      projectRefs: group.memberProjectRefs,
      pinned: group.pinned,
      archived: group.archived,
    };
  });
}

/** For each checkout, the projects in its group whose icons its rows try when it has none. */
export function homeProjectIconFallbacksByKey(scopes: ReadonlyArray<HomeProjectScope>) {
  return new Map(
    scopes.flatMap((scope) =>
      scope.projects.flatMap((project) => {
        const fallbacks = memberIconFallbacks(scope.projects, scope.representative, project);
        return fallbacks.length > 0
          ? [[projectKey(project.environmentId, project.id), fallbacks] as const]
          : [];
      }),
    ),
  );
}

export function homeProjectDisplayNamesByKey(
  projects: ReadonlyArray<EnvironmentProject>,
  scopes: ReadonlyArray<HomeProjectScope>,
) {
  return projectDisplayNamesByKey(
    projects,
    scopes.map((scope) => ({
      key: scope.key,
      label: scope.title,
      memberProjectRefs: scope.projectRefs,
    })),
  );
}

/** The scope the thread list's project filter shows; an archived or unknown key shows all projects. */
export function resolveHomeProjectFilterScope(
  scopes: ReadonlyArray<HomeProjectScope>,
  projects: ReadonlyArray<EnvironmentProject>,
  options: {
    readonly selectedProjectKey: string | null;
    readonly projectGroupingMode: SidebarProjectGroupingMode;
    readonly projectGroupingOverrides?: Record<string, SidebarProjectGroupingMode> | undefined;
  },
): HomeProjectScope | null {
  // A legacy per-environment scratch key resolves here; the stored value is only
  // rewritten when the user picks a filter.
  const key = resolveScratchProjectScopeKey(options.selectedProjectKey, projects, {
    sidebarProjectGroupingMode: options.projectGroupingMode,
    sidebarProjectGroupingOverrides: options.projectGroupingOverrides ?? {},
  });
  return pickableProjectGroups(scopes).find((scope) => scope.key === key) ?? null;
}

export function findHomeProjectScope(
  scopes: ReadonlyArray<HomeProjectScope>,
  key: string | null,
): HomeProjectScope | null {
  if (key === null) {
    return null;
  }
  return (
    scopes.find((scope) => scope.key === key) ??
    scopes.find((scope) =>
      scope.projectRefs.some(
        (projectRef) => projectKey(projectRef.environmentId, projectRef.projectId) === key,
      ),
    ) ??
    null
  );
}

export function sortHomeProjectScopes(input: {
  readonly scopes: ReadonlyArray<HomeProjectScope>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly pendingTasks: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly createdAt: string;
  }>;
  readonly projectSortOrder: HomeProjectSortOrder;
  readonly projectOrder?: ReadonlyArray<string> | undefined;
}): ReadonlyArray<HomeProjectScope> {
  if (input.projectSortOrder === "manual") {
    const allStorageKeys = new Set(input.scopes.map(homeProjectScopeStorageKey));
    return orderProjectGroupsManually({
      groups: input.scopes,
      preferredOrder: input.projectOrder ?? [],
      getLookupKeys: (scope) => {
        const ownStorageKey = homeProjectScopeStorageKey(scope);
        const otherStorageKeys = new Set(allStorageKeys);
        otherStorageKeys.delete(ownStorageKey);
        return homeProjectScopeLookupKeys(scope, otherStorageKeys);
      },
    });
  }
  const sortOrder = input.projectSortOrder;
  const scopeKeyByProjectRef = new Map(
    input.scopes.flatMap((scope) =>
      scope.projectRefs.map(
        (projectRef) =>
          [projectKey(projectRef.environmentId, projectRef.projectId), scope.key] as const,
      ),
    ),
  );
  const latestActivityByScope = new Map<string, number>();
  const recordActivity = (scopeKey: string | undefined, timestamp: number) => {
    if (!scopeKey || !Number.isFinite(timestamp)) return;
    latestActivityByScope.set(
      scopeKey,
      Math.max(latestActivityByScope.get(scopeKey) ?? Number.NEGATIVE_INFINITY, timestamp),
    );
  };

  for (const thread of input.threads) {
    if (thread.archivedAt !== null) continue;
    recordActivity(
      scopeKeyByProjectRef.get(projectKey(thread.environmentId, thread.projectId)),
      getThreadSortTimestamp(thread, sortOrder),
    );
  }
  for (const pendingTask of input.pendingTasks) {
    recordActivity(
      scopeKeyByProjectRef.get(projectKey(pendingTask.environmentId, pendingTask.projectId)),
      Date.parse(pendingTask.createdAt),
    );
  }

  return Arr.sort(
    input.scopes,
    Order.mapInput(
      Order.Struct({
        timestamp: Order.flip(Order.Number),
        title: Order.String,
        key: Order.String,
      }),
      (scope: HomeProjectScope) => ({
        timestamp:
          latestActivityByScope.get(scope.key) ??
          Math.max(...scope.projects.map((project) => getProjectSortTimestamp(project, sortOrder))),
        title: scope.title,
        key: scope.key,
      }),
    ),
  );
}

/** Home's project order across every environment, in the shape `sortProjectsByGroupOrder` takes. */
export function homeProjectGroupOrder(
  input: {
    readonly projects: ReadonlyArray<EnvironmentProject>;
    readonly threads: ReadonlyArray<EnvironmentThreadShell>;
    readonly projectGroupingMode: SidebarProjectGroupingMode;
    readonly projectGroupingOverrides?: Record<string, SidebarProjectGroupingMode> | undefined;
    readonly projectSortOrder?: HomeProjectSortOrder | undefined;
    readonly projectOrder?: ReadonlyArray<string> | undefined;
  },
  resolve: M = mSource,
) {
  return sortHomeProjectScopes({
    scopes: buildHomeProjectScopes(
      {
        projects: input.projects,
        environmentId: null,
        projectGroupingMode: input.projectGroupingMode,
        projectGroupingOverrides: input.projectGroupingOverrides,
      },
      resolve,
    ),
    threads: input.threads,
    pendingTasks: [],
    projectSortOrder: input.projectSortOrder ?? "updated_at",
    projectOrder: input.projectOrder,
  }).map((scope) => ({
    memberProjectRefs: scope.projectRefs,
    pinned: scope.pinned,
    archived: scope.archived,
  }));
}

/** Boring-mode folder scopes in configured sort order with pinned first and archived projects last. */
export function buildBoringProjectFolderScopes(input: {
  readonly projectScopes: ReadonlyArray<HomeProjectScope>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly filterScope: HomeProjectScope | null;
  readonly projectSortOrder?: HomeProjectSortOrder | undefined;
  readonly projectOrder?: ReadonlyArray<string> | undefined;
}): ReadonlyArray<HomeProjectScope> {
  if (input.filterScope !== null) return [input.filterScope];
  const sorted = sortHomeProjectScopes({
    scopes: input.projectScopes,
    threads: input.threads,
    pendingTasks: [],
    projectSortOrder: input.projectSortOrder ?? "updated_at",
    projectOrder: input.projectOrder,
  });
  return [...pickableProjectGroups(sorted), ...sorted.filter((scope) => scope.archived)];
}

/** Convert boring-mode folder scopes into `buildThreadListItems` folder groups. */
export function toProjectFolderGroups(
  scopes: ReadonlyArray<HomeProjectScope>,
  filterActive: boolean,
  sectionsConfig?: SidebarProjectSectionsConfig | null,
) {
  const hasSections = (sectionsConfig?.sections.length ?? 0) > 0;
  const allStorageKeys = hasSections
    ? new Set(scopes.map(homeProjectScopeSectionStorageKey))
    : null;
  return scopes.map((scope) => {
    let assignedToSection = false;
    if (hasSections && sectionsConfig && allStorageKeys) {
      const ownStorageKey = homeProjectScopeSectionStorageKey(scope);
      const otherStorageKeys = new Set(allStorageKeys);
      otherStorageKeys.delete(ownStorageKey);
      assignedToSection =
        resolveProjectSectionId(
          sectionsConfig,
          homeProjectScopeSectionLookupKeys(scope, otherStorageKeys),
        ) !== null;
    }
    return {
      key: scope.key,
      memberProjectRefs: scope.projectRefs,
      keepEmpty: filterActive || (scope.pinned && !scope.archived) || assignedToSection,
    };
  });
}

/** Target project for a folder's `+` button, preferring the open thread's checkout when eligible. */
export function resolveProjectFolderNewThreadProject(input: {
  readonly scope: HomeProjectScope;
  readonly preferredProjectRef?: ScopedProjectRef | null | undefined;
  readonly canOperate: (environmentId: EnvironmentId) => boolean;
}): EnvironmentProject | undefined {
  if (input.scope.archived) return undefined;
  const eligible = (project: EnvironmentProject) =>
    !project.isScratch && project.archivedAt == null && input.canOperate(project.environmentId);
  const preferred = input.preferredProjectRef;
  return (
    (preferred
      ? input.scope.projects.find(
          (project) =>
            project.environmentId === preferred.environmentId &&
            project.id === preferred.projectId &&
            eligible(project),
        )
      : undefined) ?? [input.scope.representative, ...input.scope.projects].find(eligible)
  );
}
