import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorContextStatus,
  CoordinatorRolloverTriggerResult,
} from "@t3tools/contracts/coordinatorRollover";
import {
  clampedPositiveInt,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import {
  PROJECT_CONTEXT_READ_MAX_IDS,
  PROJECT_LIBRARY_PATH_MAX_CHARS,
  PROJECT_LIBRARY_SUMMARY_MAX_CHARS,
  PROJECT_LIBRARY_TITLE_MAX_CHARS,
  PROJECT_LIBRARY_URL_MAX_CHARS,
  PROJECT_MEMORY_CONTENT_MAX_CHARS,
  PROJECT_MEMORY_TITLE_MAX_CHARS,
  ProjectHistorySearchResult,
  ProjectHistorySearchScope,
  ProjectLibraryItem,
  ProjectLibraryItemId,
  ProjectLibraryItemKind,
  ProjectMemoryCategory,
  ProjectMemoryEntry,
  ProjectMemoryId,
} from "@t3tools/contracts/projectContext";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ProjectHistorySearch from "../../../orchestration-v2/ProjectHistorySearch.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectContextService from "../../../project/ProjectContextService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const sharedDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProjectContextService.ProjectContextService,
];

const ProjectMemoryListTool = Tool.make("t3_project_memory_list", {
  description:
    "List shared project memories (decisions, conventions, context). Defaults to the caller's project.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    category: Schema.optional(ProjectMemoryCategory),
    includeArchived: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    memories: Schema.Array(ProjectMemoryEntry),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDependencies,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ProjectMemoryUpsertTool = Tool.make("t3_project_memory_upsert", {
  description:
    "Create (omit memoryId) or update (pass memoryId) a durable project memory (principles, architecture decisions, hard constraints; track todos/ideas in issues). Set pinned=true only for short L0 invariants.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    memoryId: Schema.optional(ProjectMemoryId),
    category: ProjectMemoryCategory,
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_TITLE_MAX_CHARS)),
    content: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_CONTENT_MAX_CHARS)),
    pinned: Schema.optional(Schema.Boolean),
  }),
  success: ProjectMemoryEntry,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDependencies,
}).annotate(Tool.Destructive, false);

const ProjectContextReadTool = Tool.make("t3_project_context_read", {
  description:
    "Read L2 project details by `memoryIds`, `libraryItemIds`, mixed `ids` (`m_`/`pmem_`/`lib_`/`plib_`), or `includeInstructions: true`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    memoryIds: Schema.optional(
      Schema.Array(ProjectMemoryId).check(Schema.isMaxLength(PROJECT_CONTEXT_READ_MAX_IDS)),
    ),
    libraryItemIds: Schema.optional(
      Schema.Array(ProjectLibraryItemId).check(Schema.isMaxLength(PROJECT_CONTEXT_READ_MAX_IDS)),
    ),
    ids: Schema.optional(
      Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(PROJECT_CONTEXT_READ_MAX_IDS)),
    ).annotate({
      description: "Mixed prefixed memory or library IDs.",
    }),
    includeInstructions: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    instructions: Schema.optional(Schema.String),
    memories: Schema.Array(ProjectMemoryEntry),
    libraryItems: Schema.Array(ProjectLibraryItem),
    missingIds: Schema.Array(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDependencies,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ProjectLibraryListTool = Tool.make("t3_project_library_list", {
  description:
    "List pinned references and registered deliverables in a project's Library. Defaults to the caller's project.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    kind: Schema.optional(ProjectLibraryItemKind),
    includeArchived: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    items: Schema.Array(ProjectLibraryItem),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDependencies,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ProjectLibraryRegisterTool = Tool.make("t3_project_library_register", {
  description:
    "Register a deliverable or reference (report, plan, file, link) in the project Library. Records artifactEnvironmentId and threadId so users can open it across linked environments.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    kind: ProjectLibraryItemKind,
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_LIBRARY_TITLE_MAX_CHARS)),
    summary: Schema.optional(
      Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_SUMMARY_MAX_CHARS)),
    ),
    filePath: Schema.optional(
      Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_PATH_MAX_CHARS)),
    ),
    url: Schema.optional(Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_URL_MAX_CHARS))),
    artifactEnvironmentId: Schema.optional(EnvironmentId),
    threadId: Schema.optional(ThreadId),
  }),
  success: ProjectLibraryItem,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDependencies,
}).annotate(Tool.Destructive, false);

const CoordinatorContextStatusTool = Tool.make("t3_coordinator_context_status", {
  description:
    "Inspect a Coordinator thread's context window size, prompt cache warmth/hit ratio, rolling summary status, and whether a fresh-session rollover is recommended. Defaults to the caller's thread.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
  }),
  success: CoordinatorContextStatus,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDependencies,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const CoordinatorRolloverTool = Tool.make("t3_coordinator_rollover", {
  description:
    "Refresh a Coordinator thread's rolling handoff summary and arm (or disarm with armed=false) switching to a fresh underlying provider session on the next user message, preserving full T3 thread history and delegated child wakeups.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    armed: Schema.optional(Schema.Boolean),
    refreshSummary: Schema.optional(Schema.Boolean),
  }),
  success: CoordinatorRolloverTriggerResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: sharedDependencies,
}).annotate(Tool.Destructive, false);

const ProjectHistorySearchTool = Tool.make("t3_project_history_search", {
  description:
    "Search full project history (Coordinator history across rollovers, delegated subagents, archived threads, memories, library). Message hits return threadId, messageId and link for direct jumping or `references` forwarding.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    query: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
    scope: Schema.optional(ProjectHistorySearchScope),
    limit: Schema.optional(clampedPositiveInt(50)),
  }),
  success: ProjectHistorySearchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...sharedDependencies, ProjectHistorySearch.ProjectHistorySearch],
})
  .annotate(Tool.Title, "Search project history")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const ProjectContextToolkit = Toolkit.make(
  ProjectMemoryListTool,
  ProjectMemoryUpsertTool,
  ProjectContextReadTool,
  ProjectHistorySearchTool,
  ProjectLibraryListTool,
  ProjectLibraryRegisterTool,
  CoordinatorContextStatusTool,
  CoordinatorRolloverTool,
);
