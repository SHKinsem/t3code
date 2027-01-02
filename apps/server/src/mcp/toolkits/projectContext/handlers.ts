import { isDelegatedAppThread } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PROJECT_CONTEXT_READ_MAX_IDS,
  partitionProjectContextReadIds,
  type ProjectHistorySearchHit,
  type ProjectLibraryItemId,
  type ProjectMemoryId,
  type ProjectMemorySource,
} from "@t3tools/contracts/projectContext";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { isCoordinatorThread } from "../../../orchestration-v2/CoordinatorRollover.ts";
import * as CoordinatorRolloverService from "../../../orchestration-v2/CoordinatorRolloverService.ts";
import * as ProjectHistorySearch from "../../../orchestration-v2/ProjectHistorySearch.ts";
import * as ProjectContextService from "../../../project/ProjectContextService.ts";
import { assertNotLinked } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { redactSensitiveToolOutput } from "../../ToolOutputGuard.ts";
import {
  type Caller,
  peerProjectDenied,
  readCaller,
  resolveProjectId,
  threadNotFound,
  unavailable,
} from "../../threadAccess.ts";
import { ProjectContextToolkit } from "./tools.ts";

function deriveMemoryActor(caller: Caller): ProjectMemorySource {
  if (caller.caller !== undefined) {
    const thread = caller.caller;
    const kind: ProjectMemorySource["kind"] = isCoordinatorThread(thread)
      ? "coordinator"
      : isDelegatedAppThread(thread)
        ? "subagent"
        : "mcp";
    const label = thread.title.trim().slice(0, 160);
    return {
      kind,
      ...(label.length > 0 ? { label } : {}),
      threadId: thread.id,
      environmentId: caller.scope.environmentId,
    };
  }
  const client = caller.scope.client;
  const senderThread = client?.senderThread;
  const clientLabel = (senderThread?.title ?? client?.label)?.trim().slice(0, 160);
  return {
    kind: client?.linked === true ? "subagent" : "mcp",
    ...(clientLabel && clientLabel.length > 0 ? { label: clientLabel } : {}),
    ...(senderThread === undefined ? {} : { threadId: senderThread.threadId }),
    environmentId: senderThread?.environmentId ?? caller.scope.environmentId,
  };
}

function mapContextError(error: ProjectContextService.ProjectContextServiceError) {
  if (
    error._tag === "ProjectContextNotFoundError" ||
    error._tag === "ProjectContextValidationError"
  ) {
    return new OrchestratorMcpFailure({
      code: "invalid_request",
      message: error.message,
    });
  }
  return unavailable();
}

const prepareProjectContextReadIds = Effect.fn("ProjectContext.prepareProjectContextReadIds")(
  function* (input: {
    readonly memoryIds?: ReadonlyArray<ProjectMemoryId> | undefined;
    readonly libraryItemIds?: ReadonlyArray<ProjectLibraryItemId> | undefined;
    readonly ids?: ReadonlyArray<string> | undefined;
    readonly includeInstructions?: boolean | undefined;
  }) {
    const partitioned = partitionProjectContextReadIds({
      memoryIds: input.memoryIds,
      libraryItemIds: input.libraryItemIds,
      ids: input.ids,
    });
    if (
      partitioned.memoryIds.length === 0 &&
      partitioned.libraryItemIds.length === 0 &&
      partitioned.unknownIds.length === 0 &&
      input.includeInstructions !== true
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          'Pass at least one of memoryIds, libraryItemIds, ids, or includeInstructions: true (e.g. { memoryIds: ["m_..."], libraryItemIds: ["lib_..."] }).',
      });
    }
    if (partitioned.memoryIds.length > PROJECT_CONTEXT_READ_MAX_IDS) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `At most ${PROJECT_CONTEXT_READ_MAX_IDS} memoryIds may be read per request (got ${partitioned.memoryIds.length}).`,
      });
    }
    if (partitioned.libraryItemIds.length > PROJECT_CONTEXT_READ_MAX_IDS) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `At most ${PROJECT_CONTEXT_READ_MAX_IDS} libraryItemIds may be read per request (got ${partitioned.libraryItemIds.length}).`,
      });
    }
    return partitioned;
  },
);

export const layer = McpToolAccess.toLayer(ProjectContextToolkit, {
  t3_project_memory_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const caller = yield* readCaller();
      const projectId = yield* resolveProjectId(caller, input.projectId);
      const projectContext = yield* ProjectContextService.ProjectContextService;
      const memories = yield* projectContext
        .listMemories({
          projectId,
          ...(input.category === undefined ? {} : { category: input.category }),
          ...(input.includeArchived === undefined
            ? {}
            : { includeArchived: input.includeArchived }),
        })
        .pipe(Effect.mapError(mapContextError));
      return { projectId, memories };
    }),
  ),
  t3_project_memory_upsert: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const caller = yield* readCaller();
        const projectId = yield* resolveProjectId(caller, input.projectId);
        const projectContext = yield* ProjectContextService.ProjectContextService;
        return yield* projectContext
          .upsertMemory({
            projectId,
            ...(input.memoryId === undefined ? {} : { memoryId: input.memoryId }),
            category: input.category,
            title: input.title,
            content: input.content,
            ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
            actor: deriveMemoryActor(caller),
          })
          .pipe(Effect.mapError(mapContextError));
      }),
    { linkedCallers: "allowed" },
  ),
  t3_project_context_read: McpToolAccess.aroundForwarding(
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { memoryIds, libraryItemIds, unknownIds } =
          yield* prepareProjectContextReadIds(input);
        const caller = yield* readCaller();
        const projectId = yield* resolveProjectId(caller, input.projectId);
        const projectContext = yield* ProjectContextService.ProjectContextService;
        return yield* projectContext
          .readContextItems({
            projectId,
            memoryIds,
            libraryItemIds,
            ...(unknownIds.length === 0 ? {} : { ids: unknownIds }),
            ...(input.includeInstructions === undefined
              ? {}
              : { includeInstructions: input.includeInstructions }),
          })
          .pipe(Effect.mapError(mapContextError));
      }),
    ),
    (input, _environmentId, forward) =>
      Effect.gen(function* () {
        const { memoryIds, libraryItemIds, unknownIds } =
          yield* prepareProjectContextReadIds(input);
        // Short-circuit unknown-prefix-only reads locally so legacy peers never reject `ids` or empty payloads.
        if (
          memoryIds.length === 0 &&
          libraryItemIds.length === 0 &&
          input.includeInstructions !== true
        ) {
          const caller = yield* readCaller();
          yield* assertNotLinked(caller, "use this environment's links");
          if (input.projectId === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "target_required",
              message: "Pass projectId explicitly for calls to a linked environment.",
            });
          }
          return {
            projectId: input.projectId,
            memories: [],
            libraryItems: [],
            missingIds: [...unknownIds],
          };
        }
        const {
          ids: _omittedIds,
          memoryIds: _rawMemoryIds,
          libraryItemIds: _rawLibraryItemIds,
          ...rest
        } = input;
        const result = yield* forward({
          ...rest,
          ...(memoryIds.length === 0 ? {} : { memoryIds: [...memoryIds] }),
          ...(libraryItemIds.length === 0 ? {} : { libraryItemIds: [...libraryItemIds] }),
        });
        if (unknownIds.length === 0) return result;
        const seenMissing = new Set<string>(result.missingIds);
        const mergedMissing = [...result.missingIds];
        for (const id of unknownIds) {
          if (!seenMissing.has(id)) {
            seenMissing.add(id);
            mergedMissing.push(id);
          }
        }
        return { ...result, missingIds: mergedMissing };
      }),
  ),
  t3_project_history_search: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const caller = yield* readCaller();
      const projectId = yield* resolveProjectId(caller, input.projectId);
      if (caller.caller && projectId !== caller.caller.projectId) return yield* peerProjectDenied;
      const historySearch = yield* ProjectHistorySearch.ProjectHistorySearch;
      const hits = yield* historySearch
        .search({
          projectId,
          query: input.query,
          ...(input.scope === undefined ? {} : { scope: input.scope }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        })
        .pipe(Effect.mapError(unavailable));
      return {
        environmentId: caller.scope.environmentId,
        projectId,
        hits: hits.map((hit): ProjectHistorySearchHit => {
          const title = redactSensitiveToolOutput(hit.title);
          const snippet = redactSensitiveToolOutput(hit.snippet);
          const { origin } = hit;
          if (origin.source === "memory") {
            return {
              source: "memory",
              memoryId: origin.memoryId,
              title,
              timestamp: hit.timestamp,
              snippet,
            };
          }
          if (origin.source === "library") {
            return {
              source: "library",
              itemId: origin.itemId,
              title,
              timestamp: hit.timestamp,
              snippet,
            };
          }
          const link = McpInvocationContext.threadLinkFor(caller.scope, origin.threadId, title);
          if (origin.source === "title") {
            return {
              source: "title",
              threadId: origin.threadId,
              link,
              title,
              ...(origin.archivedAt === null ? {} : { archivedAt: origin.archivedAt }),
              timestamp: hit.timestamp,
              snippet,
            };
          }
          return {
            source: origin.source,
            threadId: origin.threadId,
            messageId: origin.messageId,
            link,
            title,
            ...(origin.archivedAt === null ? {} : { archivedAt: origin.archivedAt }),
            timestamp: hit.timestamp,
            snippet,
          };
        }),
      };
    }),
  ),
  t3_project_library_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const caller = yield* readCaller();
      const projectId = yield* resolveProjectId(caller, input.projectId);
      const projectContext = yield* ProjectContextService.ProjectContextService;
      const items = yield* projectContext
        .listLibraryItems({
          projectId,
          ...(input.kind === undefined ? {} : { kind: input.kind }),
          ...(input.includeArchived === undefined
            ? {}
            : { includeArchived: input.includeArchived }),
        })
        .pipe(Effect.mapError(mapContextError));
      return { projectId, items };
    }),
  ),
  t3_project_library_register: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const caller = yield* readCaller();
        const projectId = yield* resolveProjectId(caller, input.projectId);
        const projectContext = yield* ProjectContextService.ProjectContextService;
        const senderThread = caller.scope.client?.senderThread;
        const artifactEnvironmentId =
          input.artifactEnvironmentId ?? senderThread?.environmentId ?? caller.scope.environmentId;
        const threadId = input.threadId ?? senderThread?.threadId ?? caller.caller?.id ?? null;
        return yield* projectContext
          .addLibraryItem({
            projectId,
            kind: input.kind,
            origin: "agent_registered",
            title: input.title,
            summary: input.summary ?? null,
            filePath: input.filePath ?? null,
            url: input.url ?? null,
            environmentId: artifactEnvironmentId,
            threadId,
          })
          .pipe(Effect.mapError(mapContextError));
      }),
    { linkedCallers: "allowed" },
  ),
  t3_coordinator_context_status: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const caller = yield* readCaller();
      const targetThreadId = input.threadId ?? caller.caller?.id;
      if (targetThreadId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "target_required",
          message: "Pass threadId: this MCP client is not running inside a T3 thread.",
        });
      }
      if (caller.caller && caller.caller.id !== targetThreadId) {
        const target = yield* caller.threads
          .getThreadShell(targetThreadId)
          .pipe(Effect.mapError(unavailable));
        if (target === null || target.deletedAt !== null) {
          return yield* threadNotFound(
            caller.threads,
            caller.scope,
            targetThreadId,
            "The thread was not found.",
          );
        }
        if (target.projectId !== caller.caller.projectId) return yield* peerProjectDenied;
      }
      const rollover = yield* Effect.serviceOption(
        CoordinatorRolloverService.CoordinatorRolloverService,
      );
      if (Option.isNone(rollover)) {
        return yield* unavailable();
      }
      return yield* rollover.value.getStatus(targetThreadId).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: error.message,
            }),
        ),
      );
    }),
  ),
  t3_coordinator_rollover: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const caller = yield* readCaller();
        const targetThreadId = input.threadId ?? caller.caller?.id;
        if (targetThreadId === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "target_required",
            message: "Pass threadId: this MCP client is not running inside a T3 thread.",
          });
        }
        if (targetThreadId !== caller.caller?.id) {
          const target = yield* caller.threads
            .getThreadShell(targetThreadId)
            .pipe(Effect.mapError(unavailable));
          if (target === null || target.deletedAt !== null) {
            return yield* threadNotFound(
              caller.threads,
              caller.scope,
              targetThreadId,
              "The thread was not found.",
            );
          }
        }
        const rollover = yield* Effect.serviceOption(
          CoordinatorRolloverService.CoordinatorRolloverService,
        );
        if (Option.isNone(rollover)) {
          return yield* unavailable();
        }
        return yield* rollover.value
          .triggerRollover({
            threadId: targetThreadId,
            ...(input.armed === undefined ? {} : { armed: input.armed }),
            ...(input.refreshSummary === undefined ? {} : { refreshSummary: input.refreshSummary }),
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: error.message,
                }),
            ),
          );
      }),
  ),
});
