import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  EnvironmentId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const PROJECT_INSTRUCTIONS_MAX_CHARS = 16_000;
export const PROJECT_INSTRUCTIONS_INJECT_MAX_CHARS = 6_000;
export const PROJECT_REANCHOR_INSTRUCTIONS_MAX_CHARS = 2_000;

export const PROJECT_MEMORY_TITLE_MAX_CHARS = 160;
export const PROJECT_MEMORY_CONTENT_MAX_CHARS = 2_000;
export const PROJECT_MEMORY_INJECT_MAX_CHARS = 4_000;
export const PROJECT_MEMORY_INJECT_MAX_ENTRIES = 20;
export const PROJECT_MEMORY_PINNED_INJECT_MAX_CHARS = 2_400;
export const PROJECT_MEMORY_PINNED_INJECT_MAX_ENTRIES = 10;
export const PROJECT_REANCHOR_PINNED_MAX_CHARS = 1_600;
export const PROJECT_CONTEXT_MANIFEST_MAX_CHARS = 2_400;
export const PROJECT_CONTEXT_MANIFEST_MAX_MEMORIES = 40;
export const PROJECT_CONTEXT_MANIFEST_MAX_LIBRARY_ITEMS = 20;
export const PROJECT_CONTEXT_EXPANDED_MAX_CHARS = 4_000;
export const PROJECT_CONTEXT_READ_MAX_IDS = 20;
export const PROJECT_CONTEXT_DELEGATE_MAX_IDS = 10;
export const PROJECT_CONTEXT_REANCHOR_TOKEN_DELTA = 64_000;
export const PROJECT_CONTEXT_REANCHOR_CONTEXT_RATIO = 0.5;
export const PROJECT_CONTEXT_REANCHOR_TURN_SPAN = 12;
export const PROJECT_CONTEXT_REANCHOR_MAX_TURN_SPAN = 24;

export const PROJECT_MEMORY_AUDIT_ACTIVE_THRESHOLD = 20;
export const PROJECT_MEMORY_AUDIT_INTERVAL_DAYS = 14;
export const PROJECT_MEMORY_COLD_DAYS = 30;
export const PROJECT_MEMORY_AUDIT_MAX_SUGGESTIONS = 30;
export const PROJECT_MEMORY_AUDIT_REASON_MAX_CHARS = 320;

export const PROJECT_LIBRARY_TITLE_MAX_CHARS = 200;
export const PROJECT_LIBRARY_SUMMARY_MAX_CHARS = 1_000;
export const PROJECT_LIBRARY_PATH_MAX_CHARS = 4_096;
export const PROJECT_LIBRARY_URL_MAX_CHARS = 2_048;

export const ProjectMemoryId = TrimmedNonEmptyString.pipe(Schema.brand("ProjectMemoryId"));
export type ProjectMemoryId = typeof ProjectMemoryId.Type;

export const PROJECT_MEMORY_SHORT_ID_PREFIX = "m_";
export const PROJECT_MEMORY_LEGACY_ID_PREFIX = "pmem_";
export const PROJECT_LIBRARY_SHORT_ID_PREFIX = "lib_";
export const PROJECT_LIBRARY_LEGACY_ID_PREFIX = "plib_";
export const PROJECT_CONTEXT_SHORT_CODE_LENGTH = 8;

const PROJECT_CONTEXT_SHORT_CODE_SPACE = 36n ** BigInt(PROJECT_CONTEXT_SHORT_CODE_LENGTH);
const LEGACY_PROJECT_MEMORY_UUID_PATTERN =
  /^pmem_([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEGACY_PROJECT_LIBRARY_UUID_PATTERN =
  /^plib_([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORTENED_LEGACY_PROJECT_MEMORY_ID_PATTERN = /^pmem_[0-9a-f]{8}$/i;
const SHORTENED_LEGACY_PROJECT_LIBRARY_ID_PATTERN = /^plib_[0-9a-f]{8}$/i;

export function formatProjectContextShortCodeFromUuid(uuid: string): string {
  const hex = uuid.replaceAll("-", "");
  const numeric = BigInt(`0x${hex}`);
  return (numeric % PROJECT_CONTEXT_SHORT_CODE_SPACE)
    .toString(36)
    .padStart(PROJECT_CONTEXT_SHORT_CODE_LENGTH, "0");
}

export function makeShortProjectMemoryId(uuid: string): ProjectMemoryId {
  return ProjectMemoryId.make(
    `${PROJECT_MEMORY_SHORT_ID_PREFIX}${formatProjectContextShortCodeFromUuid(uuid)}`,
  );
}

export function makeShortProjectLibraryItemId(uuid: string): ProjectLibraryItemId {
  return ProjectLibraryItemId.make(
    `${PROJECT_LIBRARY_SHORT_ID_PREFIX}${formatProjectContextShortCodeFromUuid(uuid)}`,
  );
}

export function isProjectMemoryIdPrefix(id: string): boolean {
  return (
    id.startsWith(PROJECT_MEMORY_SHORT_ID_PREFIX) || id.startsWith(PROJECT_MEMORY_LEGACY_ID_PREFIX)
  );
}

export function isProjectLibraryItemIdPrefix(id: string): boolean {
  return (
    id.startsWith(PROJECT_LIBRARY_SHORT_ID_PREFIX) ||
    id.startsWith(PROJECT_LIBRARY_LEGACY_ID_PREFIX)
  );
}

interface PartitionedProjectContextReadIds {
  readonly memoryIds: ReadonlyArray<ProjectMemoryId>;
  readonly libraryItemIds: ReadonlyArray<ProjectLibraryItemId>;
  readonly unknownIds: ReadonlyArray<string>;
}

/**
 * Splits optional mixed `ids` into typed `memoryIds` / `libraryItemIds` by unambiguous prefix
 * (`m_`/`pmem_` vs `lib_`/`plib_`), preserving explicit lists and surfacing unrecognized prefixes.
 */
export function partitionProjectContextReadIds(input: {
  readonly memoryIds?: ReadonlyArray<ProjectMemoryId> | undefined;
  readonly libraryItemIds?: ReadonlyArray<ProjectLibraryItemId> | undefined;
  readonly ids?: ReadonlyArray<string> | undefined;
}): PartitionedProjectContextReadIds {
  const memoryIds: Array<ProjectMemoryId> = [];
  const libraryItemIds: Array<ProjectLibraryItemId> = [];
  const unknownIds: Array<string> = [];
  const seenMemory = new Set<string>();
  const seenLibrary = new Set<string>();
  const seenUnknown = new Set<string>();

  for (const raw of input.memoryIds ?? []) {
    const id = raw.trim();
    if (id.length === 0 || seenMemory.has(id)) continue;
    seenMemory.add(id);
    memoryIds.push(ProjectMemoryId.make(id));
  }
  for (const raw of input.libraryItemIds ?? []) {
    const id = raw.trim();
    if (id.length === 0 || seenLibrary.has(id)) continue;
    seenLibrary.add(id);
    libraryItemIds.push(ProjectLibraryItemId.make(id));
  }
  for (const raw of input.ids ?? []) {
    const id = raw.trim();
    if (id.length === 0) continue;
    if (isProjectMemoryIdPrefix(id)) {
      if (!seenMemory.has(id)) {
        seenMemory.add(id);
        memoryIds.push(ProjectMemoryId.make(id));
      }
    } else if (isProjectLibraryItemIdPrefix(id)) {
      if (!seenLibrary.has(id)) {
        seenLibrary.add(id);
        libraryItemIds.push(ProjectLibraryItemId.make(id));
      }
    } else if (!seenUnknown.has(id)) {
      seenUnknown.add(id);
      unknownIds.push(id);
    }
  }
  return { memoryIds, libraryItemIds, unknownIds };
}

export function shortenLegacyProjectContextId(id: string): string {
  const memoryMatch = LEGACY_PROJECT_MEMORY_UUID_PATTERN.exec(id);
  if (memoryMatch?.[1] !== undefined) {
    return `${PROJECT_MEMORY_LEGACY_ID_PREFIX}${memoryMatch[1].toLowerCase()}`;
  }
  const libraryMatch = LEGACY_PROJECT_LIBRARY_UUID_PATTERN.exec(id);
  if (libraryMatch?.[1] !== undefined) {
    return `${PROJECT_LIBRARY_LEGACY_ID_PREFIX}${libraryMatch[1].toLowerCase()}`;
  }
  return id;
}

export function isShortenedLegacyProjectMemoryId(id: string): boolean {
  return SHORTENED_LEGACY_PROJECT_MEMORY_ID_PATTERN.test(id);
}

export function isShortenedLegacyProjectLibraryId(id: string): boolean {
  return SHORTENED_LEGACY_PROJECT_LIBRARY_ID_PATTERN.test(id);
}

export function findLegacyShortIdCollisions(ids: ReadonlyArray<string>): ReadonlySet<string> {
  const byShort = new Map<string, Array<string>>();
  for (const id of ids) {
    const short = shortenLegacyProjectContextId(id);
    if (short === id) continue;
    const bucket = byShort.get(short);
    if (bucket === undefined) {
      byShort.set(short, [id]);
    } else {
      bucket.push(id);
    }
  }
  const colliding = new Set<string>();
  for (const bucket of byShort.values()) {
    if (bucket.length > 1) {
      for (const id of bucket) colliding.add(id);
    }
  }
  return colliding;
}

export function resolveManifestDisplayIds(
  ids: ReadonlyArray<string>,
  fullDisplayIds?: ReadonlySet<string> | undefined,
): ReadonlyMap<string, string> {
  const localCollisions = findLegacyShortIdCollisions(ids);
  const display = new Map<string, string>();
  for (const id of ids) {
    if (localCollisions.has(id) || fullDisplayIds?.has(id)) {
      display.set(id, id);
    } else {
      display.set(id, shortenLegacyProjectContextId(id));
    }
  }
  return display;
}

export const ProjectMemoryCategory = Schema.Literals(["decision", "convention", "context"]);
export type ProjectMemoryCategory = typeof ProjectMemoryCategory.Type;

export const ProjectMemoryStatus = Schema.Literals(["active", "archived"]);
export type ProjectMemoryStatus = typeof ProjectMemoryStatus.Type;

export const ProjectMemorySourceKind = Schema.Literals(["user", "coordinator", "subagent", "mcp"]);
export type ProjectMemorySourceKind = typeof ProjectMemorySourceKind.Type;

export const ProjectMemorySource = Schema.Struct({
  kind: ProjectMemorySourceKind,
  label: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  threadId: Schema.optionalKey(ThreadId),
  environmentId: Schema.optionalKey(EnvironmentId),
});
export type ProjectMemorySource = typeof ProjectMemorySource.Type;

export const ProjectMemoryEntry = Schema.Struct({
  id: ProjectMemoryId,
  projectId: ProjectId,
  category: ProjectMemoryCategory,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_TITLE_MAX_CHARS)),
  content: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_CONTENT_MAX_CHARS)),
  status: ProjectMemoryStatus,
  pinned: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  revision: PositiveInt,
  source: ProjectMemorySource,
  updatedBy: ProjectMemorySource,
  archivedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  lastUsedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  hitCount: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(NonNegativeInt.make(0)))),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ProjectMemoryEntry = typeof ProjectMemoryEntry.Type;

export const ProjectLibraryItemId = TrimmedNonEmptyString.pipe(
  Schema.brand("ProjectLibraryItemId"),
);
export type ProjectLibraryItemId = typeof ProjectLibraryItemId.Type;

export const ProjectLibraryItemKind = Schema.Literals([
  "reference",
  "file",
  "report",
  "plan",
  "link",
]);
export type ProjectLibraryItemKind = typeof ProjectLibraryItemKind.Type;

export const ProjectLibraryItemOrigin = Schema.Literals(["user_pinned", "agent_registered"]);
export type ProjectLibraryItemOrigin = typeof ProjectLibraryItemOrigin.Type;

export const ProjectLibraryItem = Schema.Struct({
  id: ProjectLibraryItemId,
  projectId: ProjectId,
  kind: ProjectLibraryItemKind,
  origin: ProjectLibraryItemOrigin,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_LIBRARY_TITLE_MAX_CHARS)),
  summary: Schema.NullOr(
    Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_SUMMARY_MAX_CHARS)),
  ),
  filePath: Schema.NullOr(Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_PATH_MAX_CHARS))),
  url: Schema.NullOr(Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_URL_MAX_CHARS))),
  environmentId: Schema.NullOr(EnvironmentId),
  threadId: Schema.NullOr(ThreadId),
  archivedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ProjectLibraryItem = typeof ProjectLibraryItem.Type;

export const ProjectContextInstructions = Schema.Struct({
  projectId: ProjectId,
  instructions: Schema.String,
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectContextInstructions = typeof ProjectContextInstructions.Type;

export const ProjectContextGetInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectContextGetInput = typeof ProjectContextGetInput.Type;

export const ProjectContextSnapshot = Schema.Struct({
  projectId: ProjectId,
  instructions: Schema.String,
  instructionsUpdatedAt: Schema.NullOr(IsoDateTime),
  lastMemoryAuditAt: Schema.NullOr(IsoDateTime).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  memories: Schema.Array(ProjectMemoryEntry),
  libraryItems: Schema.Array(ProjectLibraryItem),
});
export type ProjectContextSnapshot = typeof ProjectContextSnapshot.Type;

export const ProjectContextSetInstructionsInput = Schema.Struct({
  projectId: ProjectId,
  instructions: Schema.String.check(Schema.isMaxLength(PROJECT_INSTRUCTIONS_MAX_CHARS)),
});
export type ProjectContextSetInstructionsInput = typeof ProjectContextSetInstructionsInput.Type;

export const ProjectContextUpsertMemoryInput = Schema.Struct({
  projectId: ProjectId,
  memoryId: Schema.optionalKey(ProjectMemoryId),
  category: ProjectMemoryCategory,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_TITLE_MAX_CHARS)),
  content: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_CONTENT_MAX_CHARS)),
  pinned: Schema.optionalKey(Schema.Boolean),
});
export type ProjectContextUpsertMemoryInput = typeof ProjectContextUpsertMemoryInput.Type;

export const ProjectContextSetMemoryStatusInput = Schema.Struct({
  projectId: ProjectId,
  memoryId: ProjectMemoryId,
  status: ProjectMemoryStatus,
});
export type ProjectContextSetMemoryStatusInput = typeof ProjectContextSetMemoryStatusInput.Type;

export const ProjectContextSetMemoryPinnedInput = Schema.Struct({
  projectId: ProjectId,
  memoryId: ProjectMemoryId,
  pinned: Schema.Boolean,
});
export type ProjectContextSetMemoryPinnedInput = typeof ProjectContextSetMemoryPinnedInput.Type;

export const ProjectContextRemoveMemoryInput = Schema.Struct({
  projectId: ProjectId,
  memoryId: ProjectMemoryId,
});
export type ProjectContextRemoveMemoryInput = typeof ProjectContextRemoveMemoryInput.Type;

export const ProjectContextRemoveMemoryResult = Schema.Struct({
  removed: Schema.Boolean,
});
export type ProjectContextRemoveMemoryResult = typeof ProjectContextRemoveMemoryResult.Type;

export const ProjectContextRunMemoryAuditInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectContextRunMemoryAuditInput = typeof ProjectContextRunMemoryAuditInput.Type;

const ProjectMemoryAuditMode = Schema.Literals(["llm", "rule_based"]);

export const ProjectMemoryAuditFallbackReason = Schema.Literals([
  "no_model_available",
  "model_failed",
]);
export type ProjectMemoryAuditFallbackReason = typeof ProjectMemoryAuditFallbackReason.Type;

const ProjectMemoryAuditArchiveSuggestion = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: Schema.Literal("archive"),
  memoryId: ProjectMemoryId,
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_AUDIT_REASON_MAX_CHARS)),
});

const ProjectMemoryAuditMergeSuggestion = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: Schema.Literal("merge"),
  sourceMemoryIds: Schema.Array(ProjectMemoryId).check(Schema.isMinLength(2)),
  mergedCategory: ProjectMemoryCategory,
  mergedTitle: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_TITLE_MAX_CHARS)),
  mergedContent: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_CONTENT_MAX_CHARS)),
  mergedPinned: Schema.Boolean,
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_AUDIT_REASON_MAX_CHARS)),
});

const ProjectMemoryAuditDeleteSuggestion = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: Schema.Literal("delete"),
  memoryId: ProjectMemoryId,
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_AUDIT_REASON_MAX_CHARS)),
});

export const ProjectMemoryAuditSuggestion = Schema.Union([
  ProjectMemoryAuditArchiveSuggestion,
  ProjectMemoryAuditMergeSuggestion,
  ProjectMemoryAuditDeleteSuggestion,
]);
export type ProjectMemoryAuditSuggestion = typeof ProjectMemoryAuditSuggestion.Type;

export const ProjectMemoryAuditReport = Schema.Struct({
  projectId: ProjectId,
  generatedAt: IsoDateTime,
  mode: ProjectMemoryAuditMode,
  modelLabel: Schema.NullOr(TrimmedNonEmptyString),
  fallbackReason: Schema.NullOr(ProjectMemoryAuditFallbackReason),
  analyzedActiveCount: NonNegativeInt,
  suggestions: Schema.Array(ProjectMemoryAuditSuggestion),
});
export type ProjectMemoryAuditReport = typeof ProjectMemoryAuditReport.Type;

export const ProjectMemoryAuditApplyAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("archive"),
    memoryId: ProjectMemoryId,
  }),
  Schema.Struct({
    kind: Schema.Literal("delete"),
    memoryId: ProjectMemoryId,
  }),
  Schema.Struct({
    kind: Schema.Literal("merge"),
    sourceMemoryIds: Schema.Array(ProjectMemoryId).check(Schema.isMinLength(2)),
    category: ProjectMemoryCategory,
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_TITLE_MAX_CHARS)),
    content: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_MEMORY_CONTENT_MAX_CHARS)),
    pinned: Schema.Boolean,
  }),
]);
export type ProjectMemoryAuditApplyAction = typeof ProjectMemoryAuditApplyAction.Type;

export const ProjectContextApplyMemoryAuditInput = Schema.Struct({
  projectId: ProjectId,
  actions: Schema.Array(ProjectMemoryAuditApplyAction),
});
export type ProjectContextApplyMemoryAuditInput = typeof ProjectContextApplyMemoryAuditInput.Type;

export const ProjectContextApplyMemoryAuditResult = Schema.Struct({
  projectId: ProjectId,
  archivedCount: NonNegativeInt,
  mergedCount: NonNegativeInt,
  deletedCount: NonNegativeInt,
  createdMemoryIds: Schema.Array(ProjectMemoryId),
  lastMemoryAuditAt: IsoDateTime,
});
export type ProjectContextApplyMemoryAuditResult = typeof ProjectContextApplyMemoryAuditResult.Type;

export const ProjectContextReanchorReason = Schema.Literals([
  "compaction",
  "token_span",
  "turn_span",
  "forced",
]);
export type ProjectContextReanchorReason = typeof ProjectContextReanchorReason.Type;

export const ProjectContextAddLibraryItemInput = Schema.Struct({
  projectId: ProjectId,
  kind: ProjectLibraryItemKind,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(PROJECT_LIBRARY_TITLE_MAX_CHARS)),
  summary: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_SUMMARY_MAX_CHARS))),
  ),
  filePath: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_PATH_MAX_CHARS))),
  ),
  url: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(PROJECT_LIBRARY_URL_MAX_CHARS))),
  ),
  environmentId: Schema.optionalKey(Schema.NullOr(EnvironmentId)),
  threadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
});
export type ProjectContextAddLibraryItemInput = typeof ProjectContextAddLibraryItemInput.Type;

export const ProjectContextSetLibraryItemArchivedInput = Schema.Struct({
  projectId: ProjectId,
  itemId: ProjectLibraryItemId,
  archived: Schema.Boolean,
});
export type ProjectContextSetLibraryItemArchivedInput =
  typeof ProjectContextSetLibraryItemArchivedInput.Type;

export const ProjectContextRemoveLibraryItemInput = Schema.Struct({
  projectId: ProjectId,
  itemId: ProjectLibraryItemId,
});
export type ProjectContextRemoveLibraryItemInput = typeof ProjectContextRemoveLibraryItemInput.Type;

export const ProjectContextRemoveLibraryItemResult = Schema.Struct({
  removed: Schema.Boolean,
});
export type ProjectContextRemoveLibraryItemResult =
  typeof ProjectContextRemoveLibraryItemResult.Type;

export class ProjectContextError extends Schema.TaggedError<ProjectContextError>()(
  "ProjectContextError",
  {
    operation: TrimmedNonEmptyString,
    projectId: Schema.optional(ProjectId),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ProjectContextPromptHome {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export interface FormattedProjectMemories {
  readonly text: string;
  readonly includedCount: number;
  readonly omittedCount: number;
  readonly totalActiveCount: number;
  readonly charCount: number;
}

export function formatProjectInstructionsForPrompt(
  instructions: string,
  maxChars: number = PROJECT_INSTRUCTIONS_INJECT_MAX_CHARS,
): string {
  const trimmed = instructions.trim();
  if (trimmed.length === 0) return "";
  const body =
    trimmed.length <= maxChars
      ? trimmed
      : `${safeUtf16Slice(trimmed, maxChars).trimEnd()}\n...(truncated to fit context budget)`;
  return `<project_instructions>\n${body}\n</project_instructions>`;
}

export function formatProjectMemoriesForPrompt(
  memories: ReadonlyArray<ProjectMemoryEntry>,
  options?: {
    readonly maxChars?: number | undefined;
    readonly maxEntries?: number | undefined;
  },
): FormattedProjectMemories {
  const maxChars = options?.maxChars ?? PROJECT_MEMORY_INJECT_MAX_CHARS;
  const maxEntries = options?.maxEntries ?? PROJECT_MEMORY_INJECT_MAX_ENTRIES;
  const active = memories
    .filter((entry) => entry.status === "active")
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  if (active.length === 0) {
    return { text: "", includedCount: 0, omittedCount: 0, totalActiveCount: 0, charCount: 0 };
  }

  // Pick the freshest memories that fit the budget, then render them in append-only
  // createdAt ASC order so adding new memories appends to the tail without mutating the prefix.
  const selected: Array<{ readonly entry: ProjectMemoryEntry; readonly line: string }> = [];
  let charCount = 0;
  for (const entry of active) {
    if (selected.length >= maxEntries) break;
    const dateStamp = entry.updatedAt.slice(0, 10);
    const singleLineContent = entry.content.replace(/\s+/g, " ").trim();
    const prefix = `- [${entry.category}] ${entry.title} (id=${entry.id}, source=${entry.updatedBy.kind}, updated=${dateStamp}): `;
    const candidate = `${prefix}${singleLineContent}`;
    const separatorLen = selected.length === 0 ? 0 : 1;
    if (charCount + separatorLen + candidate.length <= maxChars) {
      selected.push({ entry, line: candidate });
      charCount += separatorLen + candidate.length;
      continue;
    }
    if (selected.length === 0) {
      const available = Math.max(0, maxChars - prefix.length - 1);
      const clipped =
        available > 0
          ? `${prefix}${safeUtf16Slice(singleLineContent, available).trimEnd()}…`
          : prefix.trimEnd();
      selected.push({ entry, line: clipped });
      charCount = clipped.length;
    }
    break;
  }

  selected.sort(
    (left, right) =>
      left.entry.createdAt.localeCompare(right.entry.createdAt) ||
      left.entry.id.localeCompare(right.entry.id),
  );
  const lines = selected.map((item) => item.line);

  const omittedCount = active.length - lines.length;
  const omissionNote =
    omittedCount > 0
      ? `\n(+${omittedCount} older project memories omitted; call t3_project_memory_list to read all.)`
      : "";
  const body = `${lines.join("\n")}${omissionNote}`;
  return {
    text: `<project_memory>\n${body}\n</project_memory>`,
    includedCount: lines.length,
    omittedCount,
    totalActiveCount: active.length,
    charCount,
  };
}

export function formatProjectContextForPrompt(input: {
  readonly instructions: string;
  readonly instructionsCleared?: boolean | undefined;
  readonly memories?: ReadonlyArray<ProjectMemoryEntry> | undefined;
  readonly memoriesCleared?: boolean | undefined;
  readonly maxInstructionChars?: number | undefined;
  readonly maxMemoryChars?: number | undefined;
  readonly maxMemoryEntries?: number | undefined;
  readonly remoteHome?: ProjectContextPromptHome | undefined;
}): string {
  const sections: Array<string> = [];
  const instructionsBlock = formatProjectInstructionsForPrompt(
    input.instructions,
    input.maxInstructionChars,
  );
  if (instructionsBlock.length > 0) {
    sections.push(instructionsBlock);
  } else if (input.instructionsCleared === true) {
    sections.push(
      "<project_instructions>\nProject instructions were cleared. Disregard any previously delivered <project_instructions> from earlier in this session.\n</project_instructions>",
    );
  }
  const memoriesBlock =
    input.memories === undefined
      ? ""
      : formatProjectMemoriesForPrompt(input.memories, {
          maxChars: input.maxMemoryChars,
          maxEntries: input.maxMemoryEntries,
        }).text;
  if (memoriesBlock.length > 0) {
    sections.push(memoriesBlock);
  } else if (input.memoriesCleared === true) {
    sections.push(
      "<project_memory>\nAll active project memories were archived or cleared. Disregard any previously delivered <project_memory> entries from earlier in this session.\n</project_memory>",
    );
  }
  if (sections.length === 0) return "";
  const homeLine =
    input.remoteHome === undefined
      ? ""
      : `\nProject context home: environmentId="${input.remoteHome.environmentId}", projectId="${input.remoteHome.projectId}".`;
  return `<project_context>\n${sections.join("\n\n")}${homeLine}\n</project_context>`;
}

function compactSingleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function safeUtf16Slice(value: string, maxChars: number): string {
  const end = Math.max(0, Math.min(value.length, maxChars));
  if (end === 0 || end === value.length) return value.slice(0, end);
  const lastCodeUnit = value.charCodeAt(end - 1);
  return lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff
    ? value.slice(0, end - 1)
    : value.slice(0, end);
}

function clipText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= 1) return safeUtf16Slice(value, maxChars);
  return `${safeUtf16Slice(value, maxChars - 1).trimEnd()}…`;
}

function formatManifestMemoryLine(
  entry: ProjectMemoryEntry,
  note?: string,
  displayId: string = entry.id,
): string {
  const suffix = note === undefined ? "" : ` (${note})`;
  return `- ${displayId} [${entry.category}] ${compactSingleLine(entry.title)}${suffix}`;
}

function formatManifestLibraryLine(item: ProjectLibraryItem, displayId: string = item.id): string {
  const location =
    item.filePath !== null
      ? ` (path=${clipText(compactSingleLine(item.filePath), 64)})`
      : item.url !== null
        ? ` (url=${clipText(compactSingleLine(item.url), 64)})`
        : "";
  return `- ${displayId} [${item.kind}] ${compactSingleLine(item.title)}${location}`;
}

function expandedLibraryDetails(item: ProjectLibraryItem): string {
  const details: Array<string> = [];
  if (item.filePath !== null) details.push(`path=${compactSingleLine(item.filePath)}`);
  if (item.url !== null) details.push(`url=${compactSingleLine(item.url)}`);
  if (item.summary !== null) details.push(compactSingleLine(item.summary));
  return details.join(" | ");
}

export interface FormattedPinnedProjectMemories {
  readonly text: string;
  readonly includedIds: ReadonlyArray<ProjectMemoryId>;
  readonly overflowedMemories: ReadonlyArray<ProjectMemoryEntry>;
  readonly includedCount: number;
  readonly omittedCount: number;
  readonly totalPinnedCount: number;
  readonly charCount: number;
}

export function formatPinnedProjectMemoriesForPrompt(
  memories: ReadonlyArray<ProjectMemoryEntry>,
  options?: {
    readonly maxChars?: number | undefined;
    readonly maxEntries?: number | undefined;
  },
): FormattedPinnedProjectMemories {
  const maxChars = options?.maxChars ?? PROJECT_MEMORY_PINNED_INJECT_MAX_CHARS;
  const maxEntries = options?.maxEntries ?? PROJECT_MEMORY_PINNED_INJECT_MAX_ENTRIES;
  const pinned = memories
    .filter((entry) => entry.status === "active" && entry.pinned === true)
    .sort(
      (left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id),
    );
  if (pinned.length === 0) {
    return {
      text: "",
      includedIds: [],
      overflowedMemories: [],
      includedCount: 0,
      omittedCount: 0,
      totalPinnedCount: 0,
      charCount: 0,
    };
  }

  const selected: Array<{ readonly entry: ProjectMemoryEntry; readonly line: string }> = [];
  const selectedIds = new Set<ProjectMemoryId>();
  let charCount = 0;
  for (const entry of pinned) {
    if (selected.length >= maxEntries) break;
    const prefix = `- [${entry.category}] ${compactSingleLine(entry.title)} (id=${entry.id}, rev=${entry.revision}): `;
    const singleLineContent = compactSingleLine(entry.content);
    const candidate = `${prefix}${singleLineContent}`;
    const separatorLen = selected.length === 0 ? 0 : 1;
    if (charCount + separatorLen + candidate.length <= maxChars) {
      selected.push({ entry, line: candidate });
      selectedIds.add(entry.id);
      charCount += separatorLen + candidate.length;
      continue;
    }
    if (selected.length === 0) {
      const available = Math.max(0, maxChars - prefix.length - 1);
      const clipped =
        available > 0
          ? `${prefix}${safeUtf16Slice(singleLineContent, available).trimEnd()}…`
          : prefix.trimEnd();
      selected.push({ entry, line: clipped });
      selectedIds.add(entry.id);
      charCount = clipped.length;
    }
    break;
  }

  selected.sort(
    (left, right) =>
      left.entry.createdAt.localeCompare(right.entry.createdAt) ||
      left.entry.id.localeCompare(right.entry.id),
  );
  const overflowedMemories = pinned.filter((entry) => !selectedIds.has(entry.id));
  const lines = selected.map((item) => item.line);
  return {
    text: `<project_memory_pinned>\n${lines.join("\n")}\n</project_memory_pinned>`,
    includedIds: selected.map((item) => item.entry.id),
    overflowedMemories,
    includedCount: lines.length,
    omittedCount: overflowedMemories.length,
    totalPinnedCount: pinned.length,
    charCount,
  };
}

export interface FormattedProjectContextManifest {
  readonly text: string;
  readonly includedMemoryIds: ReadonlyArray<ProjectMemoryId>;
  readonly includedLibraryIds: ReadonlyArray<ProjectLibraryItemId>;
  readonly omittedMemoryCount: number;
  readonly omittedLibraryCount: number;
  readonly charCount: number;
}

export function formatProjectContextManifestForPrompt(input: {
  readonly memories: ReadonlyArray<ProjectMemoryEntry>;
  readonly libraryItems?: ReadonlyArray<ProjectLibraryItem> | undefined;
  readonly maxChars?: number | undefined;
  readonly maxMemories?: number | undefined;
  readonly maxLibraryItems?: number | undefined;
  readonly fullDisplayIds?: ReadonlySet<string> | undefined;
}): FormattedProjectContextManifest {
  const maxChars = input.maxChars ?? PROJECT_CONTEXT_MANIFEST_MAX_CHARS;
  const maxMemories = input.maxMemories ?? PROJECT_CONTEXT_MANIFEST_MAX_MEMORIES;
  const maxLibraryItems = input.maxLibraryItems ?? PROJECT_CONTEXT_MANIFEST_MAX_LIBRARY_ITEMS;
  const activeMemories = input.memories
    .filter((entry) => entry.status === "active")
    .sort(
      (left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id),
    );
  const activeLibrary = (input.libraryItems ?? [])
    .filter((item) => item.archivedAt === null)
    .sort(
      (left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id),
    );
  if (activeMemories.length === 0 && activeLibrary.length === 0) {
    return {
      text: "",
      includedMemoryIds: [],
      includedLibraryIds: [],
      omittedMemoryCount: 0,
      omittedLibraryCount: 0,
      charCount: 0,
    };
  }

  const displayIds = resolveManifestDisplayIds(
    [...activeMemories.map((entry) => entry.id), ...activeLibrary.map((item) => item.id)],
    input.fullDisplayIds,
  );

  let remainingChars = maxChars;
  const selectedMemories: Array<{ readonly entry: ProjectMemoryEntry; readonly line: string }> = [];
  for (const entry of activeMemories) {
    if (selectedMemories.length >= maxMemories) break;
    const line = formatManifestMemoryLine(entry, undefined, displayIds.get(entry.id) ?? entry.id);
    const cost = (selectedMemories.length === 0 ? 0 : 1) + line.length;
    if (cost <= remainingChars) {
      selectedMemories.push({ entry, line });
      remainingChars -= cost;
    } else if (selectedMemories.length === 0) {
      const clipped = clipText(line, Math.max(24, remainingChars));
      selectedMemories.push({ entry, line: clipped });
      remainingChars = Math.max(0, remainingChars - clipped.length);
      break;
    } else {
      break;
    }
  }

  const selectedLibrary: Array<{ readonly item: ProjectLibraryItem; readonly line: string }> = [];
  for (const item of activeLibrary) {
    if (selectedLibrary.length >= maxLibraryItems) break;
    const line = formatManifestLibraryLine(item, displayIds.get(item.id) ?? item.id);
    const cost = (selectedLibrary.length === 0 ? 0 : 1) + line.length;
    if (cost <= remainingChars) {
      selectedLibrary.push({ item, line });
      remainingChars -= cost;
    } else if (selectedLibrary.length === 0 && selectedMemories.length === 0) {
      const clipped = clipText(line, Math.max(24, remainingChars));
      selectedLibrary.push({ item, line: clipped });
      remainingChars = Math.max(0, remainingChars - clipped.length);
      break;
    } else {
      break;
    }
  }

  selectedMemories.sort(
    (left, right) =>
      left.entry.createdAt.localeCompare(right.entry.createdAt) ||
      left.entry.id.localeCompare(right.entry.id),
  );
  selectedLibrary.sort(
    (left, right) =>
      left.item.createdAt.localeCompare(right.item.createdAt) ||
      left.item.id.localeCompare(right.item.id),
  );

  const omittedMemoryCount = activeMemories.length - selectedMemories.length;
  const omittedLibraryCount = activeLibrary.length - selectedLibrary.length;

  const sections: Array<string> = [
    "On-demand index (read via t3_project_context_read({ memoryIds, libraryItemIds })):",
  ];
  if (selectedMemories.length > 0) {
    const note =
      omittedMemoryCount > 0
        ? `\n(+${omittedMemoryCount} more memories; call t3_project_memory_list to browse)`
        : "";
    sections.push(`Memories:\n${selectedMemories.map((item) => item.line).join("\n")}${note}`);
  } else if (omittedMemoryCount > 0) {
    sections.push(`Memories: (+${omittedMemoryCount} available via t3_project_memory_list)`);
  }
  if (selectedLibrary.length > 0) {
    const note =
      omittedLibraryCount > 0
        ? `\n(+${omittedLibraryCount} more library items; call t3_project_library_list to browse)`
        : "";
    sections.push(`Library:\n${selectedLibrary.map((item) => item.line).join("\n")}${note}`);
  } else if (omittedLibraryCount > 0) {
    sections.push(`Library: (+${omittedLibraryCount} available via t3_project_library_list)`);
  }

  const body = sections.join("\n");
  return {
    text: `<project_context_index>\n${body}\n</project_context_index>`,
    includedMemoryIds: selectedMemories.map((item) => item.entry.id),
    includedLibraryIds: selectedLibrary.map((item) => item.item.id),
    omittedMemoryCount,
    omittedLibraryCount,
    charCount: body.length,
  };
}

export function formatSelectedProjectContextForPrompt(input: {
  readonly memories: ReadonlyArray<ProjectMemoryEntry>;
  readonly libraryItems?: ReadonlyArray<ProjectLibraryItem> | undefined;
  readonly maxChars?: number | undefined;
  readonly fullDisplayIds?: ReadonlySet<string> | undefined;
}): {
  readonly text: string;
  readonly includedMemoryIds: ReadonlyArray<ProjectMemoryId>;
  readonly includedLibraryIds: ReadonlyArray<ProjectLibraryItemId>;
} {
  const maxChars = input.maxChars ?? PROJECT_CONTEXT_EXPANDED_MAX_CHARS;
  const displayIds = resolveManifestDisplayIds(
    [...input.memories, ...(input.libraryItems ?? [])].map((item) => item.id),
    input.fullDisplayIds,
  );
  const lines: Array<string> = [];
  const includedMemoryIds: Array<ProjectMemoryId> = [];
  const includedLibraryIds: Array<ProjectLibraryItemId> = [];
  let charCount = 0;

  const add = (id: string, title: string, content: string) => {
    const header = `### ${compactSingleLine(title)} [${displayIds.get(id) ?? id}]`;
    const line = content ? `${header}\n${content}` : header;
    const available = maxChars - charCount - (lines.length ? 1 : 0);
    if (lines.length && line.length > available) return false;
    // A clipped entry must keep its complete ID for the delivery watermark.
    const clipped = clipText(line, Math.max(header.length, available));
    lines.push(clipped);
    charCount += clipped.length + (lines.length > 1 ? 1 : 0);
    return true;
  };
  for (const entry of input.memories) {
    if (entry.status !== "active") continue;
    if (!add(entry.id, entry.title, compactSingleLine(entry.content))) break;
    includedMemoryIds.push(entry.id);
  }
  for (const item of input.libraryItems ?? []) {
    if (item.archivedAt !== null) continue;
    if (!add(item.id, item.title, expandedLibraryDetails(item))) break;
    includedLibraryIds.push(item.id);
  }

  if (lines.length === 0) {
    return { text: "", includedMemoryIds: [], includedLibraryIds: [] };
  }
  return {
    text: `<selected_memory>\n${lines.join("\n")}\n</selected_memory>`,
    includedMemoryIds,
    includedLibraryIds,
  };
}

export function extractPreExpandedProjectContextIds(text: string): ReadonlyArray<string> {
  const selected = /(?:^|\n)<selected_memory>\n([\s\S]*?)\n<\/selected_memory>/.exec(text)?.[1];
  if (selected !== undefined) {
    return Array.from(selected.matchAll(/^### .+ \[([^\]\s]+)\]$/gm), (match) => match[1]!);
  }
  const match = /<project_context_selected\s+ids="([^"]+)">/.exec(text);
  if (match?.[1] === undefined) return [];
  return match[1]
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

export interface FormattedProgressiveProjectContext {
  readonly text: string;
  readonly deliveredMemoryTiers: Readonly<Record<string, "l0" | "l1" | "l2" | "omitted">>;
  readonly deliveredLibraryTiers: Readonly<Record<string, "l1" | "l2" | "omitted">>;
}

export function formatProgressiveProjectContextForPrompt(input: {
  readonly instructions: string;
  readonly memories: ReadonlyArray<ProjectMemoryEntry>;
  readonly libraryItems?: ReadonlyArray<ProjectLibraryItem> | undefined;
  readonly preExpandIds?: ReadonlyArray<string> | undefined;
  readonly alreadyExpandedIds?: ReadonlyArray<string> | undefined;
  readonly maxInstructionChars?: number | undefined;
  readonly maxPinnedChars?: number | undefined;
  readonly maxPinnedEntries?: number | undefined;
  readonly maxManifestChars?: number | undefined;
  readonly fullDisplayIds?: ReadonlySet<string> | undefined;
  readonly remoteHome?: ProjectContextPromptHome | undefined;
}): FormattedProgressiveProjectContext {
  const sections: Array<string> = [];
  const deliveredMemoryTiers: Record<string, "l0" | "l1" | "l2" | "omitted"> = {};
  const deliveredLibraryTiers: Record<string, "l1" | "l2" | "omitted"> = {};

  const instructionsBlock = formatProjectInstructionsForPrompt(
    input.instructions,
    input.maxInstructionChars,
  );
  if (instructionsBlock.length > 0) {
    sections.push(instructionsBlock);
  }

  const activeMemories = input.memories.filter((entry) => entry.status === "active");
  const activeLibrary = (input.libraryItems ?? []).filter((item) => item.archivedAt === null);

  const pinnedResult = formatPinnedProjectMemoriesForPrompt(activeMemories, {
    maxChars: input.maxPinnedChars,
    maxEntries: input.maxPinnedEntries,
  });
  if (pinnedResult.text.length > 0) {
    sections.push(pinnedResult.text);
  }
  const pinnedIncludedSet = new Set<string>(pinnedResult.includedIds);
  for (const id of pinnedResult.includedIds) {
    deliveredMemoryTiers[id] = "l0";
  }

  const alreadyExpandedSet = new Set<string>(input.alreadyExpandedIds ?? []);
  for (const entry of activeMemories) {
    if (!pinnedIncludedSet.has(entry.id) && alreadyExpandedSet.has(entry.id)) {
      deliveredMemoryTiers[entry.id] = "l2";
    }
  }
  for (const item of activeLibrary) {
    if (alreadyExpandedSet.has(item.id)) {
      deliveredLibraryTiers[item.id] = "l2";
    }
  }

  const preExpandSet = new Set<string>(input.preExpandIds ?? []);
  const expandedIncludedMemorySet = new Set<string>(alreadyExpandedSet);
  const expandedIncludedLibrarySet = new Set<string>(alreadyExpandedSet);
  if (preExpandSet.size > 0) {
    const requestedMemories = activeMemories.filter(
      (entry) =>
        !pinnedIncludedSet.has(entry.id) &&
        !alreadyExpandedSet.has(entry.id) &&
        preExpandSet.has(entry.id),
    );
    const requestedLibrary = activeLibrary.filter(
      (item) => !alreadyExpandedSet.has(item.id) && preExpandSet.has(item.id),
    );
    const expanded = formatSelectedProjectContextForPrompt({
      memories: requestedMemories,
      libraryItems: requestedLibrary,
      fullDisplayIds: input.fullDisplayIds,
    });
    if (expanded.text.length > 0) {
      sections.push(expanded.text);
    }
    for (const id of expanded.includedMemoryIds) {
      deliveredMemoryTiers[id] = "l2";
      expandedIncludedMemorySet.add(id);
    }
    for (const id of expanded.includedLibraryIds) {
      deliveredLibraryTiers[id] = "l2";
      expandedIncludedLibrarySet.add(id);
    }
  }

  const manifestMemories = [
    ...pinnedResult.overflowedMemories.filter((entry) => !expandedIncludedMemorySet.has(entry.id)),
    ...activeMemories.filter((entry) => !entry.pinned && !expandedIncludedMemorySet.has(entry.id)),
  ];
  const manifestLibrary = activeLibrary.filter((item) => !expandedIncludedLibrarySet.has(item.id));
  const manifest = formatProjectContextManifestForPrompt({
    memories: manifestMemories,
    libraryItems: manifestLibrary,
    maxChars: input.maxManifestChars,
    fullDisplayIds: input.fullDisplayIds,
  });
  if (manifest.text.length > 0) {
    sections.push(manifest.text);
  }
  const includedManifestMemorySet = new Set<string>(manifest.includedMemoryIds);
  for (const entry of manifestMemories) {
    deliveredMemoryTiers[entry.id] = includedManifestMemorySet.has(entry.id) ? "l1" : "omitted";
  }
  const includedManifestLibrarySet = new Set<string>(manifest.includedLibraryIds);
  for (const item of manifestLibrary) {
    deliveredLibraryTiers[item.id] = includedManifestLibrarySet.has(item.id) ? "l1" : "omitted";
  }

  if (sections.length === 0) {
    return { text: "", deliveredMemoryTiers, deliveredLibraryTiers };
  }
  const homeLine =
    input.remoteHome === undefined
      ? ""
      : `\nProject context home: environmentId="${input.remoteHome.environmentId}", projectId="${input.remoteHome.projectId}".`;
  return {
    text: `<project_context>\n${sections.join("\n\n")}${homeLine}\n</project_context>`,
    deliveredMemoryTiers,
    deliveredLibraryTiers,
  };
}

export interface FormattedProjectContextDelta {
  readonly text: string;
  readonly includedPinnedIds: ReadonlyArray<ProjectMemoryId>;
  readonly omittedPinnedIds: ReadonlyArray<ProjectMemoryId>;
  readonly includedManifestMemoryIds: ReadonlyArray<ProjectMemoryId>;
  readonly omittedManifestMemoryIds: ReadonlyArray<ProjectMemoryId>;
  readonly includedManifestLibraryIds: ReadonlyArray<ProjectLibraryItemId>;
  readonly omittedManifestLibraryIds: ReadonlyArray<ProjectLibraryItemId>;
}

export function formatProjectContextDeltaResultForPrompt(input: {
  readonly instructions?: string | undefined;
  readonly instructionsCleared?: boolean | undefined;
  readonly pinnedMemories?: ReadonlyArray<ProjectMemoryEntry> | undefined;
  readonly manifestMemories?:
    | ReadonlyArray<{
        readonly entry: ProjectMemoryEntry;
        readonly note?: string | undefined;
      }>
    | undefined;
  readonly removedMemoryIds?: ReadonlyArray<string> | undefined;
  readonly allMemoriesCleared?: boolean | undefined;
  readonly manifestLibraryItems?: ReadonlyArray<ProjectLibraryItem> | undefined;
  readonly removedLibraryIds?: ReadonlyArray<string> | undefined;
  readonly maxInstructionChars?: number | undefined;
  readonly maxPinnedChars?: number | undefined;
  readonly maxPinnedEntries?: number | undefined;
  readonly maxManifestChars?: number | undefined;
  readonly maxManifestMemories?: number | undefined;
  readonly maxManifestLibraryItems?: number | undefined;
  readonly fullDisplayIds?: ReadonlySet<string> | undefined;
  readonly remoteHome?: ProjectContextPromptHome | undefined;
}): FormattedProjectContextDelta {
  const sections: Array<string> = [];
  const includedPinnedIds: Array<ProjectMemoryId> = [];
  const omittedPinnedIds: Array<ProjectMemoryId> = [];
  const includedManifestMemoryIds: Array<ProjectMemoryId> = [];
  const omittedManifestMemoryIds: Array<ProjectMemoryId> = [];
  const includedManifestLibraryIds: Array<ProjectLibraryItemId> = [];
  const omittedManifestLibraryIds: Array<ProjectLibraryItemId> = [];

  if (input.instructions !== undefined && input.instructions.trim().length > 0) {
    sections.push(
      formatProjectInstructionsForPrompt(input.instructions, input.maxInstructionChars),
    );
  } else if (input.instructionsCleared === true) {
    sections.push(
      "<project_instructions>\nProject instructions were cleared. Disregard any previously delivered <project_instructions> from earlier in this session.\n</project_instructions>",
    );
  }

  if (input.pinnedMemories !== undefined && input.pinnedMemories.length > 0) {
    const pinnedResult = formatPinnedProjectMemoriesForPrompt(input.pinnedMemories, {
      maxChars: input.maxPinnedChars,
      maxEntries: input.maxPinnedEntries,
    });
    if (pinnedResult.text.length > 0) {
      sections.push(pinnedResult.text);
    }
    includedPinnedIds.push(...pinnedResult.includedIds);
    omittedPinnedIds.push(...pinnedResult.overflowedMemories.map((entry) => entry.id));
  }

  const maxManifestChars = input.maxManifestChars ?? PROJECT_CONTEXT_MANIFEST_MAX_CHARS;
  const maxManifestMemories = input.maxManifestMemories ?? PROJECT_CONTEXT_MANIFEST_MAX_MEMORIES;
  const maxManifestLibraryItems =
    input.maxManifestLibraryItems ?? PROJECT_CONTEXT_MANIFEST_MAX_LIBRARY_ITEMS;
  let remainingManifestChars = maxManifestChars;

  const selectedManifestMemories: Array<{
    readonly entry: ProjectMemoryEntry;
    readonly line: string;
  }> = [];
  const candidateMemories = [...(input.manifestMemories ?? [])].sort(
    (left, right) =>
      right.entry.updatedAt.localeCompare(left.entry.updatedAt) ||
      left.entry.id.localeCompare(right.entry.id),
  );
  const candidateLibrary = [...(input.manifestLibraryItems ?? [])].sort(
    (left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id),
  );
  const displayIds = resolveManifestDisplayIds(
    [...candidateMemories.map((item) => item.entry.id), ...candidateLibrary.map((item) => item.id)],
    input.fullDisplayIds,
  );
  const selectedMemoryIdSet = new Set<ProjectMemoryId>();
  for (const item of candidateMemories) {
    if (selectedManifestMemories.length >= maxManifestMemories) break;
    const line = formatManifestMemoryLine(
      item.entry,
      item.note,
      displayIds.get(item.entry.id) ?? item.entry.id,
    );
    const cost = (selectedManifestMemories.length === 0 ? 0 : 1) + line.length;
    if (cost <= remainingManifestChars) {
      selectedManifestMemories.push({ entry: item.entry, line });
      selectedMemoryIdSet.add(item.entry.id);
      remainingManifestChars -= cost;
    } else if (selectedManifestMemories.length === 0) {
      const clipped = clipText(line, Math.max(24, remainingManifestChars));
      selectedManifestMemories.push({ entry: item.entry, line: clipped });
      selectedMemoryIdSet.add(item.entry.id);
      remainingManifestChars = Math.max(0, remainingManifestChars - clipped.length);
      break;
    } else {
      break;
    }
  }
  selectedManifestMemories.sort(
    (left, right) =>
      left.entry.createdAt.localeCompare(right.entry.createdAt) ||
      left.entry.id.localeCompare(right.entry.id),
  );
  for (const item of selectedManifestMemories) {
    includedManifestMemoryIds.push(item.entry.id);
  }
  for (const item of candidateMemories) {
    if (!selectedMemoryIdSet.has(item.entry.id)) {
      omittedManifestMemoryIds.push(item.entry.id);
    }
  }

  const selectedManifestLibrary: Array<{
    readonly item: ProjectLibraryItem;
    readonly line: string;
  }> = [];
  const selectedLibraryIdSet = new Set<ProjectLibraryItemId>();
  for (const item of candidateLibrary) {
    if (selectedManifestLibrary.length >= maxManifestLibraryItems) break;
    const line = formatManifestLibraryLine(item, displayIds.get(item.id) ?? item.id);
    const cost = (selectedManifestLibrary.length === 0 ? 0 : 1) + line.length;
    if (cost <= remainingManifestChars) {
      selectedManifestLibrary.push({ item, line });
      selectedLibraryIdSet.add(item.id);
      remainingManifestChars -= cost;
    } else if (selectedManifestLibrary.length === 0 && selectedManifestMemories.length === 0) {
      const clipped = clipText(line, Math.max(24, remainingManifestChars));
      selectedManifestLibrary.push({ item, line: clipped });
      selectedLibraryIdSet.add(item.id);
      remainingManifestChars = Math.max(0, remainingManifestChars - clipped.length);
      break;
    } else {
      break;
    }
  }
  selectedManifestLibrary.sort(
    (left, right) =>
      left.item.createdAt.localeCompare(right.item.createdAt) ||
      left.item.id.localeCompare(right.item.id),
  );
  for (const item of selectedManifestLibrary) {
    includedManifestLibraryIds.push(item.item.id);
  }
  for (const item of candidateLibrary) {
    if (!selectedLibraryIdSet.has(item.id)) {
      omittedManifestLibraryIds.push(item.id);
    }
  }

  const indexLines: Array<string> = [];
  if (selectedManifestMemories.length > 0) {
    indexLines.push(
      "Updated/added memories (read on demand via t3_project_context_read({ memoryIds })):",
    );
    for (const item of selectedManifestMemories) {
      indexLines.push(item.line);
    }
    if (omittedManifestMemoryIds.length > 0) {
      indexLines.push(
        `(+${omittedManifestMemoryIds.length} more updated/added memories; call t3_project_memory_list to browse)`,
      );
    }
  } else if (omittedManifestMemoryIds.length > 0) {
    indexLines.push(
      `Updated/added memories: (+${omittedManifestMemoryIds.length} available via t3_project_memory_list)`,
    );
  }
  if (selectedManifestLibrary.length > 0) {
    indexLines.push(
      "Updated/added library items (read on demand via t3_project_context_read({ libraryItemIds })):",
    );
    for (const item of selectedManifestLibrary) {
      indexLines.push(item.line);
    }
    if (omittedManifestLibraryIds.length > 0) {
      indexLines.push(
        `(+${omittedManifestLibraryIds.length} more updated/added library items; call t3_project_library_list to browse)`,
      );
    }
  } else if (omittedManifestLibraryIds.length > 0) {
    indexLines.push(
      `Updated/added library items: (+${omittedManifestLibraryIds.length} available via t3_project_library_list)`,
    );
  }
  if (indexLines.length > 0) {
    sections.push(`<project_context_index>\n${indexLines.join("\n")}\n</project_context_index>`);
  }

  if (input.allMemoriesCleared === true) {
    sections.push(
      "<project_memory>\nAll active project memories were archived or cleared. Disregard any previously delivered project memory entries from earlier in this session.\n</project_memory>",
    );
  } else if (input.removedMemoryIds !== undefined && input.removedMemoryIds.length > 0) {
    sections.push(
      `<project_memory_removed>\nArchived or removed memories (disregard earlier entries): ${input.removedMemoryIds.join(", ")}\n</project_memory_removed>`,
    );
  }

  if (input.removedLibraryIds !== undefined && input.removedLibraryIds.length > 0) {
    sections.push(
      `<project_library_removed>\nArchived or removed library items: ${input.removedLibraryIds.join(", ")}\n</project_library_removed>`,
    );
  }

  if (sections.length === 0) {
    return {
      text: "",
      includedPinnedIds,
      omittedPinnedIds,
      includedManifestMemoryIds,
      omittedManifestMemoryIds,
      includedManifestLibraryIds,
      omittedManifestLibraryIds,
    };
  }
  const homeLine =
    input.remoteHome === undefined
      ? ""
      : `\nProject context home: environmentId="${input.remoteHome.environmentId}", projectId="${input.remoteHome.projectId}".`;
  return {
    text: `<project_context_delta>\n${sections.join("\n\n")}${homeLine}\n</project_context_delta>`,
    includedPinnedIds,
    omittedPinnedIds,
    includedManifestMemoryIds,
    omittedManifestMemoryIds,
    includedManifestLibraryIds,
    omittedManifestLibraryIds,
  };
}

export function formatProjectContextDeltaForPrompt(
  input: Parameters<typeof formatProjectContextDeltaResultForPrompt>[0],
): string {
  return formatProjectContextDeltaResultForPrompt(input).text;
}

export interface FormattedProjectContextReanchor {
  readonly text: string;
  readonly includedPinnedIds: ReadonlyArray<ProjectMemoryId>;
  readonly overflowedPinnedIds: ReadonlyArray<ProjectMemoryId>;
}

export function formatProjectContextReanchorResultForPrompt(input: {
  readonly reason: ProjectContextReanchorReason;
  readonly instructions: string;
  readonly memories: ReadonlyArray<ProjectMemoryEntry>;
  readonly maxInstructionChars?: number | undefined;
  readonly maxPinnedChars?: number | undefined;
  readonly maxPinnedEntries?: number | undefined;
  readonly remoteHome?: ProjectContextPromptHome | undefined;
}): FormattedProjectContextReanchor {
  const sections: Array<string> = [];
  const instructionsBlock = formatProjectInstructionsForPrompt(
    input.instructions,
    input.maxInstructionChars ?? PROJECT_REANCHOR_INSTRUCTIONS_MAX_CHARS,
  );
  if (instructionsBlock.length > 0) {
    sections.push(instructionsBlock);
  }
  const pinnedResult = formatPinnedProjectMemoriesForPrompt(input.memories, {
    maxChars: input.maxPinnedChars ?? PROJECT_REANCHOR_PINNED_MAX_CHARS,
    maxEntries: input.maxPinnedEntries ?? PROJECT_MEMORY_PINNED_INJECT_MAX_ENTRIES,
  });
  if (pinnedResult.text.length > 0) {
    sections.push(pinnedResult.text);
  }
  if (sections.length === 0) {
    return { text: "", includedPinnedIds: [], overflowedPinnedIds: [] };
  }
  const homeLine =
    input.remoteHome === undefined
      ? ""
      : `\nProject context home: environmentId="${input.remoteHome.environmentId}", projectId="${input.remoteHome.projectId}".`;
  return {
    text: `<project_context_reanchor reason="${input.reason}">\nL0 project invariants re-anchored; use t3_project_context_read({ memoryIds, libraryItemIds }) for any L1/L2 details.\n${sections.join("\n\n")}${homeLine}\n</project_context_reanchor>`,
    includedPinnedIds: pinnedResult.includedIds,
    overflowedPinnedIds: pinnedResult.overflowedMemories.map((entry) => entry.id),
  };
}

export function formatProjectContextReanchorForPrompt(
  input: Parameters<typeof formatProjectContextReanchorResultForPrompt>[0],
): string {
  return formatProjectContextReanchorResultForPrompt(input).text;
}

export const ProjectHistorySearchScope = Schema.Literals([
  "project",
  "coordinator",
  "threads",
  "memories",
]);
export type ProjectHistorySearchScope = typeof ProjectHistorySearchScope.Type;

export const ProjectHistorySearchHit = Schema.Union([
  Schema.Struct({
    source: Schema.Literals(["user", "agent", "assistant"]),
    threadId: ThreadId,
    messageId: MessageId,
    link: Schema.String,
    title: Schema.String,
    archivedAt: Schema.optional(Schema.String),
    timestamp: Schema.String,
    snippet: Schema.String,
  }),
  Schema.Struct({
    source: Schema.Literal("title"),
    threadId: ThreadId,
    link: Schema.String,
    title: Schema.String,
    archivedAt: Schema.optional(Schema.String),
    timestamp: Schema.String,
    snippet: Schema.String,
  }),
  Schema.Struct({
    source: Schema.Literal("memory"),
    memoryId: ProjectMemoryId,
    title: Schema.String,
    timestamp: Schema.String,
    snippet: Schema.String,
  }),
  Schema.Struct({
    source: Schema.Literal("library"),
    itemId: ProjectLibraryItemId,
    title: Schema.String,
    timestamp: Schema.String,
    snippet: Schema.String,
  }),
]);
export type ProjectHistorySearchHit = typeof ProjectHistorySearchHit.Type;

export const ProjectHistorySearchResult = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  hits: Schema.Array(ProjectHistorySearchHit),
});
export type ProjectHistorySearchResult = typeof ProjectHistorySearchResult.Type;
