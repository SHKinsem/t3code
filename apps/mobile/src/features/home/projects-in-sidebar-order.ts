import { useAtomValue } from "@effect/atom-react";
import { homeProjectGroupOrder } from "@t3tools/client-runtime/state/home-project-scopes";
import {
  sameProjectGroupOrder,
  sortProjectsByGroupOrder,
} from "@t3tools/client-runtime/state/project-grouping";
import * as Atom from "effect/reactivity/Atom";

import { useMobileSidebarLayout } from "../../state/sidebar-layout-sync";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells } from "../../state/threads";

// Thread shells change on every agent tick, but the sidebar order they decide rarely does. The
// equality check keeps screens that list projects from re-rendering on each tick.
const sidebarProjectOrderFamily = Atom.family((key: string) => {
  const { mode, overrides, sortOrder, projectOrder } = JSON.parse(key) as {
    mode: "repository" | "repository_path" | "separate";
    overrides: Record<string, "repository" | "repository_path" | "separate">;
    sortOrder: "updated_at" | "created_at" | "manual";
    projectOrder: string[];
  };
  return Atom.make((get) =>
    homeProjectGroupOrder({
      projects: get(environmentProjects.projectsAtom),
      threads: get(environmentThreadShells.threadShellsAtom),
      projectGroupingMode: mode,
      projectGroupingOverrides: overrides,
      projectSortOrder: sortOrder,
      projectOrder,
    }),
  ).pipe(Atom.withEquality(sameProjectGroupOrder));
});

export function useProjectsInSidebarOrder<Project extends { id: string; environmentId: string }>(
  projects: readonly Project[],
) {
  const layout = useMobileSidebarLayout();
  const familyKey = JSON.stringify({
    mode: layout.projectGroupingMode,
    overrides: layout.projectGroupingOverrides,
    sortOrder: layout.projectSortOrder,
    projectOrder: layout.projectOrder,
  });
  const scopes = useAtomValue(sidebarProjectOrderFamily(familyKey));
  return sortProjectsByGroupOrder(projects, scopes);
}
