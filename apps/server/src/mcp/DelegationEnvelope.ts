import { AgentAttachmentCreateUploadUrlInput } from "@t3tools/contracts/assets";
import type { EnvironmentId, ProjectId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  ChatAttachmentId,
  getProviderAttachmentLimitError,
} from "@t3tools/contracts/chatAttachment";
import {
  type ComposerContextRecord,
  type DelegationReferenceKind,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import {
  isDelegatedAppThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  ORCHESTRATOR_MCP_MAX_REFERENCE_DEPTH,
  ORCHESTRATOR_MCP_MAX_REFERENCES,
  ORCHESTRATOR_MCP_MAX_REFERENCES_CHARS,
  OrchestratorMcpPeerEnvelope,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpThreadSendInput,
} from "@t3tools/contracts/orchestratorMcp";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { delegationSections, type DelegationReference } from "@t3tools/shared/delegation";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { ATTACHMENT_UPLOAD_ROUTE_PREFIX } from "../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../assets/PendingUploadOwners.ts";
import {
  attachmentFileExtension,
  createAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as Claims from "../orchestration-v2/AttachmentClaims.ts";
import { isCoordinatorThread } from "../orchestration-v2/CoordinatorRollover.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProjectContext from "../project/ProjectContextService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import { assembleEnvelope } from "./delegatedTaskModes.ts";
import { type McpInvocationScope, pendingUploadOwner } from "./McpInvocationContext.ts";
import { peerProjectDenied } from "./threadAccess.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import {
  containsSensitiveToolOutput,
  isSensitiveToolName,
  redactSensitiveToolOutput,
} from "./ToolOutputGuard.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const transferFailed = () =>
  invalid("Could not transfer a referenced attachment. Check the file, size and peer access.");
const wire = Schema.fromJsonString(OrchestratorMcpPeerEnvelope);
const encode = Schema.encodeSync(wire);
const decode = Schema.decodeUnknownEffect(wire);
const isUpload = Schema.is(AgentAttachmentCreateUploadUrlInput);
const decodeUpload = Schema.decodeEffect(AgentAttachmentCreateUploadUrlInput);
const decodeContext = Schema.decodeEffect(OrchestrationMessageContext);
const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const serialize = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const withoutWebhookSigningSecret = (toolInput: unknown): unknown => {
  const input = asRecord(toolInput);
  const schedule = asRecord(input?.schedule);
  const signature = asRecord(schedule?.signature);
  if (typeof signature?.secret !== "string") return toolInput;
  return { ...input, schedule: { ...schedule, signature: { ...signature, secret: "[withheld]" } } };
};

const formatReferencedTurnItem = (item: OrchestrationV2TurnItem): string => {
  let raw: string | null;
  switch (item.type) {
    case "notification":
      raw = [item.summary, item.detail].filter((part) => part !== undefined).join("\n");
      break;
    case "user_message":
      raw = expandAssistantCitationsForProvider(item.text);
      break;
    case "assistant_message":
    case "reasoning":
      raw = item.text;
      break;
    case "proposed_plan":
      raw = item.markdown;
      break;
    case "todo_list":
      raw = [item.explanation, ...item.steps.map((step) => `[${step.status}] ${step.text}`)]
        .filter((line): line is string => line !== undefined)
        .join("\n");
      break;
    case "user_input_request":
      raw = serialize(
        item.questionAnswer === undefined
          ? item.questions
          : { answers: item.questionAnswer.answers, questions: item.questions },
      );
      break;
    case "file_change":
      raw = [
        item.fileName,
        item.additions === undefined && item.deletions === undefined
          ? undefined
          : `+${item.additions ?? 0} -${item.deletions ?? 0}`,
        item.diffStr ?? item.newStr,
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n");
      break;
    case "command_execution":
      raw = [`$ ${item.input}`, item.output]
        .filter((line): line is string => line !== undefined)
        .join("\n");
      break;
    case "file_search":
      raw = serialize({ pattern: item.pattern, results: item.results });
      break;
    case "web_search":
      raw = serialize({ patterns: item.patterns, results: item.results });
      break;
    case "approval_request":
      raw = [item.prompt ?? item.requestKind, item.reason]
        .filter((line): line is string => line !== undefined)
        .join("\n");
      break;
    case "checkpoint":
      raw = serialize(item.files);
      break;
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
      raw = item.message;
      break;
    case "error":
      raw = item.failure.message;
      break;
    case "compaction":
      raw = item.summary ?? null;
      break;
    case "handoff":
      raw = item.summary ?? `${item.strategy} handoff to ${item.toProviderInstanceId}`;
      break;
    case "fork":
      raw = `Forked to thread ${item.targetThreadId}.`;
      break;
    case "thread_created":
      raw = `Created thread ${item.targetThreadId} with ${item.targetProviderInstanceId} (${item.targetModel}).`;
      break;
    case "secret_request":
      raw = null;
      break;
    case "feedback_request":
      raw = `Asked the user to approve a ${item.preview.kind} report about ${item.preview.subject} for the T3 team: ${item.feedbackStatus}.`;
      break;
    case "handoff_request":
      raw = `Asked the user to move this thread${item.label === undefined ? "" : ` to ${item.label}`}: ${item.handoffStatus}.`;
      break;
    case "link_request":
      raw = `Link request (${item.linkStatus}).`;
      break;
    case "subagent":
      raw = item.result ?? item.progress ?? item.prompt;
      break;
    case "dynamic_tool":
      raw = serialize({
        toolName: item.toolName,
        input: withoutWebhookSigningSecret(item.input),
        output: item.output,
        outputExpired: item.outputExpired,
      });
      break;
  }
  return raw === null ? "" : redactSensitiveToolOutput(withoutWebhookUrlToken(raw));
};

const classifyRemoteAssistantKind = (thread: {
  readonly title: string;
  readonly providerInstanceId?: string | undefined;
  readonly relationshipToParent?: "fork" | "subagent" | null | undefined;
  readonly delegatedFrom?: unknown;
}): DelegationReferenceKind => {
  if (thread.delegatedFrom !== undefined || thread.relationshipToParent === "subagent") {
    return "subagent_result";
  }
  if (
    thread.title.trim().toLowerCase().startsWith("[coordinator]") ||
    (thread.providerInstanceId !== undefined && /coordinator/i.test(thread.providerInstanceId))
  ) {
    return "coordinator_reply";
  }
  return "assistant_reply";
};

/** Use only the signed relative path on the already resolved peer, never a supplied absolute URL. */
export const postPeerUpload = Effect.fn("DelegationEnvelope.postPeerUpload")(function* (
  http: HttpClient.HttpClient,
  peer: string,
  relativeUrl: string,
  bytes: Uint8Array,
  mimeType: string,
) {
  if (!relativeUrl.startsWith(ATTACHMENT_UPLOAD_ROUTE_PREFIX + "/")) return yield* transferFailed();
  const response = yield* http
    .execute(
      HttpClientRequest.post(peer + relativeUrl).pipe(
        HttpClientRequest.setBody(HttpBody.uint8Array(bytes, mimeType)),
      ),
    )
    .pipe(Effect.timeout("120 seconds"), Effect.mapError(transferFailed));
  if (response.status !== 204) return yield* transferFailed();
});

export const receive = Effect.fn("DelegationEnvelope.receive")(function* (
  scope: McpInvocationScope,
  value: string,
) {
  if (!scope.client?.linked || !scope.client.senderThread)
    return yield* invalid("Only a linked sender may relay a delegation envelope.");
  const data = yield* decode(value).pipe(
    Effect.mapError(() => invalid("Invalid delegation envelope.")),
  );
  if (!data.context.delegation || data.context.guest)
    return yield* invalid("Invalid delegation metadata.");
  if (data.attachments.length) {
    const owners = yield* Effect.serviceOption(PendingUploadOwners.PendingUploadOwners);
    if (
      Option.isNone(owners) ||
      data.attachments.some(
        (file) =>
          !Claims.attachmentIsPendingUpload(file) ||
          !owners.value.owns(file.id, pendingUploadOwner(scope)),
      )
    )
      return yield* invalid("Only the original uploader can forward a pending file.");
  }
  return data;
});

type Destination = { threadId: ThreadId; messageId?: MessageId } | { environmentId: EnvironmentId };
type Input = OrchestratorMcpDelegateTaskInput | OrchestratorMcpThreadSendInput;
export interface PrepareEnvelopeOptions {
  readonly checkRemoteProject?: (
    scope: McpInvocationScope,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Effect.Effect<boolean, OrchestratorMcpFailure>;
}

export const make = Effect.gen(function* () {
  const threads = yield* Threads.ThreadManagementService;
  const project = Option.getOrUndefined(
    yield* Effect.serviceOption(ProjectContext.ProjectContextService),
  );
  const forwarding = Option.getOrUndefined(
    yield* Effect.serviceOption(PeerForwarding.PeerForwarding),
  );
  const links = Option.getOrUndefined(yield* Effect.serviceOption(PeerLinks.PeerLinks));
  const http = Option.getOrUndefined(yield* Effect.serviceOption(HttpClient.HttpClient));
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig.ServerConfig));
  const documents = Option.getOrUndefined(yield* Effect.serviceOption(DocumentText.DocumentText));
  const owners = Option.getOrUndefined(
    yield* Effect.serviceOption(PendingUploadOwners.PendingUploadOwners),
  );

  const transfer = Effect.fn("DelegationEnvelope.transfer")(function* (
    scope: McpInvocationScope,
    target: Destination,
    file: ChatAttachment,
  ) {
    if (!fs || !config) return yield* transferFailed();
    const attachmentsDir = config.attachmentsDir;
    const source = resolveAttachmentPath({ attachmentsDir, attachment: file });
    if (
      !source ||
      !isUpload(file) ||
      /(?:^|\.)env(?:\.|$)|\.(?:pem|key|p12|pfx)$|^id_(?:rsa|ed25519)$/iu.test(file.name)
    )
      return yield* invalid("Unsupported or sensitive attachment.");
    const bytes = yield* fs.readFile(source).pipe(Effect.mapError(transferFailed));
    if (bytes.length !== file.sizeBytes) return yield* transferFailed();
    if (file.type === "file" && containsSensitiveToolOutput(new TextDecoder().decode(bytes)))
      return yield* invalid("Remove secrets before forwarding a file.");
    if ("threadId" in target) {
      const id = createAttachmentId(
        target.threadId,
        file.type === "file" ? attachmentFileExtension(file.name) : undefined,
      );
      if (!id) return yield* transferFailed();
      const copied = { ...file, id: ChatAttachmentId.make(id) };
      const path = resolveAttachmentPath({ attachmentsDir, attachment: copied });
      if (!path) return yield* transferFailed();
      yield* fs.writeFile(path, bytes).pipe(Effect.mapError(transferFailed));
      if (documents) yield* documents.ensure(path);
      return copied;
    }
    if (!forwarding || !links || !http) return yield* transferFailed();
    const upload = yield* decodeUpload(file).pipe(Effect.mapError(transferFailed));
    const prepared = yield* forwarding.call(
      scope,
      AttachmentToolkit.tools.t3_attachment_prepare_upload,
      target.environmentId,
      { upload },
    );
    const resolved = yield* links
      .resolve(target.environmentId)
      .pipe(Effect.mapError(transferFailed));
    yield* postPeerUpload(http, resolved.url, prepared.relativeUrl, bytes, file.mimeType);
    return { ...file, id: ChatAttachmentId.make(prepared.attachmentId) };
  });

  const priorProtocol = Effect.fn("DelegationEnvelope.priorProtocol")(function* (
    target: Extract<Destination, { threadId: ThreadId }>,
  ) {
    const { messages } = yield* threads
      .getThreadRecords(target.threadId, ["messages"], {
        messageRoles: ["user"],
        delegationProtocol: { before: target.messageId },
        recentMessageLimit: 1,
      })
      .pipe(Effect.mapError(() => invalid("Could not read the prior delegation protocol.")));
    return messages.at(-1)?.context?.delegation;
  });

  const resolveReferences = Effect.fn("DelegationEnvelope.resolveReferences")(function* (
    scope: McpInvocationScope,
    rawReferences: NonNullable<Input["references"]>,
    target: Destination,
    projectId: ProjectId | undefined,
    existingMessageIds: ReadonlySet<string>,
    options?: PrepareEnvelopeOptions,
  ) {
    if (scope.client?.linked) {
      return yield* invalid(
        "Linked callers must assemble references in a peer envelope on the source environment.",
      );
    }
    if (existingMessageIds.size + rawReferences.length > ORCHESTRATOR_MCP_MAX_REFERENCES) {
      return yield* invalid(`Too many referenced items (max ${ORCHESTRATOR_MCP_MAX_REFERENCES}).`);
    }
    const callerShell =
      scope.thread === undefined
        ? null
        : yield* threads
            .getThreadShell(scope.thread.threadId)
            .pipe(Effect.mapError(() => invalid("Could not verify the calling thread.")));
    if (scope.thread !== undefined && (callerShell === null || callerShell.deletedAt !== null)) {
      return yield* invalid("Could not verify the calling thread.");
    }
    const allowedProjectId = callerShell?.projectId ?? projectId;
    const seen = new Set<string>(existingMessageIds);
    const resolved: Array<DelegationReference> = [];
    const referencedRecords: Array<ComposerContextRecord> = [];
    const referencedAttachments: Array<ChatAttachment> = [];
    let totalChars = 0;
    let maxSourceDepth = 0;

    for (const ref of rawReferences) {
      if (ref.note !== undefined && containsSensitiveToolOutput(ref.note)) {
        return yield* invalid("Remove secrets before forwarding.");
      }
      const remoteEnvId =
        ref.environmentId !== undefined && ref.environmentId !== scope.environmentId
          ? ref.environmentId
          : undefined;
      if (remoteEnvId === undefined) {
        const sourceThreadId = ref.threadId ?? scope.thread?.threadId;
        if (sourceThreadId === undefined) {
          return yield* invalid("Message references require threadId or a calling thread.");
        }
        const dedupeKey = `${scope.environmentId}\0${sourceThreadId}\0${
          ref.messageId !== undefined ? `m:${ref.messageId}` : `i:${ref.itemId}`
        }`;
        if (seen.has(dedupeKey)) {
          return yield* invalid("Duplicate message or item reference.");
        }
        seen.add(dedupeKey);
        if (
          "threadId" in target &&
          target.threadId === sourceThreadId &&
          target.messageId !== undefined &&
          ref.messageId === target.messageId
        ) {
          return yield* invalid("Cannot reference the message currently being sent.");
        }
        const sourceShell = yield* threads
          .getThreadShell(sourceThreadId)
          .pipe(Effect.mapError(() => invalid("Could not read the referenced thread.")));
        if (sourceShell === null || sourceShell.deletedAt !== null) {
          return yield* invalid("Referenced thread was not found.");
        }
        if (allowedProjectId === undefined || sourceShell.projectId !== allowedProjectId) {
          return yield* peerProjectDenied;
        }
        const page = yield* threads
          .getTimelinePage(sourceThreadId, {
            ...(ref.messageId !== undefined
              ? { messageId: ref.messageId }
              : ref.itemId !== undefined
                ? { itemId: ref.itemId }
                : {}),
            view: ref.itemId !== undefined ? "activity" : "messages",
            limit: 1,
          })
          .pipe(Effect.mapError(() => invalid("Could not read the referenced item.")));
        const row = page.items[0];
        if (row === undefined) {
          return yield* invalid("Referenced message or item was not found.");
        }
        const canonicalItemKey = `${scope.environmentId}\0${sourceThreadId}\0i:${row.sourceItemId}`;
        if (canonicalItemKey !== dedupeKey && seen.has(canonicalItemKey)) {
          return yield* invalid("Duplicate message or item reference.");
        }
        seen.add(canonicalItemKey);
        if (row.item.type === "secret_request") {
          return yield* invalid("Cannot reference a secret request.");
        }
        if (
          row.item.type === "dynamic_tool" &&
          isSensitiveToolName(row.item.toolName ?? undefined)
        ) {
          return yield* invalid("Cannot reference sensitive tool output.");
        }
        if (row.item.type === "user_message" || row.item.type === "assistant_message") {
          const targetMessageId = row.item.messageId;
          const canonicalMessageKey = `${scope.environmentId}\0${sourceThreadId}\0m:${targetMessageId}`;
          if (canonicalMessageKey !== dedupeKey && seen.has(canonicalMessageKey)) {
            return yield* invalid("Duplicate message or item reference.");
          }
          seen.add(canonicalMessageKey);
          if (
            "threadId" in target &&
            target.threadId === sourceThreadId &&
            target.messageId !== undefined &&
            targetMessageId === target.messageId
          ) {
            return yield* invalid("Cannot reference the message currently being sent.");
          }
          const { messages: loadedMessages } = yield* threads
            .getThreadRecords(row.sourceThreadId, ["messages"], { messageIds: [targetMessageId] })
            .pipe(Effect.mapError(() => invalid("Could not read the referenced message.")));
          const message = loadedMessages.find((candidate) => candidate.id === targetMessageId);
          if (message === undefined) {
            return yield* invalid("Referenced message was not found.");
          }
          const sourceDepth =
            message.context?.delegation?.referenceDepth ??
            (message.context?.delegation?.references?.length ? 1 : 0);
          if (sourceDepth >= ORCHESTRATOR_MCP_MAX_REFERENCE_DEPTH) {
            return yield* invalid("Referenced message exceeds maximum reference nesting depth.");
          }
          maxSourceDepth = Math.max(maxSourceDepth, sourceDepth);
          let kind: DelegationReferenceKind;
          let rawText: string;
          if (message.role === "user") {
            if (message.context?.guest !== undefined) {
              kind = "guest_message";
              rawText = message.context.guest.text;
            } else if (
              message.createdBy === "user" &&
              !message.scheduledTaskId &&
              !message.notification
            ) {
              kind = "user_request";
              rawText = message.text;
              referencedRecords.push(...(message.context?.records ?? []));
              referencedAttachments.push(...message.attachments);
            } else {
              kind = "agent_message";
              // Strip nested protocol/memory/reference envelopes to prevent recursive re-expansion.
              rawText =
                message.context?.delegation !== undefined
                  ? (delegationSections(message.text, message.context.delegation)?.task ??
                    message.text)
                  : message.text;
            }
          } else {
            kind = isDelegatedAppThread(sourceShell)
              ? "subagent_result"
              : isCoordinatorThread(sourceShell)
                ? "coordinator_reply"
                : "assistant_reply";
            rawText = message.text;
          }
          const cleanText = withoutWebhookUrlToken(rawText);
          if (containsSensitiveToolOutput(cleanText)) {
            return yield* invalid("Remove secrets before forwarding.");
          }
          totalChars += cleanText.length;
          if (totalChars > ORCHESTRATOR_MCP_MAX_REFERENCES_CHARS) {
            return yield* invalid(
              `Referenced content exceeds ${ORCHESTRATOR_MCP_MAX_REFERENCES_CHARS} characters. Reduce references.`,
            );
          }
          resolved.push({
            kind,
            threadId: sourceThreadId,
            ...(sourceShell.title.trim()
              ? { threadTitle: sourceShell.title.trim().slice(0, 256) }
              : {}),
            messageId: message.id,
            ...(ref.note === undefined ? {} : { note: ref.note }),
            text: cleanText,
          });
          continue;
        }
        const cleanText = formatReferencedTurnItem(row.item);
        if (containsSensitiveToolOutput(cleanText)) {
          return yield* invalid("Remove secrets before forwarding.");
        }
        totalChars += cleanText.length;
        if (totalChars > ORCHESTRATOR_MCP_MAX_REFERENCES_CHARS) {
          return yield* invalid(
            `Referenced content exceeds ${ORCHESTRATOR_MCP_MAX_REFERENCES_CHARS} characters. Reduce references.`,
          );
        }
        resolved.push({
          kind: "tool_activity",
          threadId: sourceThreadId,
          ...(sourceShell.title.trim()
            ? { threadTitle: sourceShell.title.trim().slice(0, 256) }
            : {}),
          itemId: row.sourceItemId,
          ...(ref.note === undefined ? {} : { note: ref.note }),
          text: cleanText,
        });
        continue;
      }

      // Cross-environment reference: source environment authenticates the read and verifies project membership.
      if (scope.linkedEnvironments === false) {
        return yield* PeerForwarding.linkedEnvironmentsOff;
      }
      if (ref.threadId === undefined) {
        return yield* invalid("Cross-environment references require threadId.");
      }
      const dedupeKey = `${remoteEnvId}\0${ref.threadId}\0${
        ref.messageId !== undefined ? `m:${ref.messageId}` : `i:${ref.itemId}`
      }`;
      if (seen.has(dedupeKey)) {
        return yield* invalid("Duplicate message or item reference.");
      }
      seen.add(dedupeKey);
      if (!forwarding || !options?.checkRemoteProject || !scope.thread) {
        return yield* peerProjectDenied;
      }
      yield* options.checkRemoteProject(scope, remoteEnvId, ref.threadId);
      const read = yield* forwarding.readThread(scope, remoteEnvId, {
        threadId: ref.threadId,
        ...(ref.messageId !== undefined ? { messageId: ref.messageId } : { itemId: ref.itemId }),
        view: ref.itemId !== undefined ? "activity" : "messages",
        limit: 1,
        maxCharsPerItem: 20_000,
      });
      const item = read.items[0];
      if (item === undefined) {
        return yield* invalid(
          "Referenced message or item was not found on the linked environment.",
        );
      }
      if (item.messageId !== null) {
        const canonicalMessageKey = `${remoteEnvId}\0${ref.threadId}\0m:${item.messageId}`;
        if (canonicalMessageKey !== dedupeKey && seen.has(canonicalMessageKey)) {
          return yield* invalid("Duplicate message or item reference.");
        }
        seen.add(canonicalMessageKey);
      }
      const canonicalItemKey = `${remoteEnvId}\0${ref.threadId}\0i:${item.itemId}`;
      if (canonicalItemKey !== dedupeKey && seen.has(canonicalItemKey)) {
        return yield* invalid("Duplicate message or item reference.");
      }
      seen.add(canonicalItemKey);
      if (item.type === "secret_request") {
        return yield* invalid("Cannot reference a secret request.");
      }
      let fullText = item.text ?? "";
      let nextOffset = item.textTruncated ? (item.nextTextOffset ?? null) : null;
      while (
        nextOffset !== null &&
        totalChars + fullText.length <= ORCHESTRATOR_MCP_MAX_REFERENCES_CHARS
      ) {
        const rest = yield* forwarding.readThread(scope, remoteEnvId, {
          threadId: ref.threadId,
          itemId: item.itemId,
          view: ref.itemId !== undefined ? "activity" : "messages",
          textOffset: nextOffset,
          limit: 1,
          maxCharsPerItem: 20_000,
        });
        const part = rest.items[0];
        if (part === undefined) break;
        fullText += part.text ?? "";
        nextOffset = part.textTruncated ? (part.nextTextOffset ?? null) : null;
      }
      if (nextOffset !== null) {
        return yield* invalid(
          `Referenced content exceeds ${ORCHESTRATOR_MCP_MAX_REFERENCES_CHARS} characters. Reduce references.`,
        );
      }
      if (item.type === "dynamic_tool") {
        const parsed = yield* decodeJsonUnknown(fullText).pipe(
          Effect.mapError(() => invalid("Cannot reference sensitive tool output.")),
        );
        const record = asRecord(parsed);
        if (
          record === undefined ||
          !("toolName" in record) ||
          (record.toolName !== null && typeof record.toolName !== "string")
        ) {
          return yield* invalid("Cannot reference sensitive tool output.");
        }
        const toolName = typeof record.toolName === "string" ? record.toolName : undefined;
        if (isSensitiveToolName(toolName) || isSensitiveToolName(item.title ?? undefined)) {
          return yield* invalid("Cannot reference sensitive tool output.");
        }
      }
      let kind: DelegationReferenceKind;
      let cleanText: string;
      if (item.type === "user_message") {
        const isHumanRequest =
          item.createdBy === "user" &&
          item.creationSource !== "server" &&
          item.senderThreadId === undefined &&
          item.linkedSender === undefined &&
          !fullText.startsWith("Message from guest ");
        const isGuestMessage = fullText.startsWith("Message from guest ");
        const nested = !isHumanRequest && !isGuestMessage ? delegationSections(fullText) : null;
        const sourceDepth = Math.max(
          item.referenceDepth ?? 0,
          nested?.referenceDepth ?? (nested?.references.length ? 1 : 0),
        );
        if (sourceDepth >= ORCHESTRATOR_MCP_MAX_REFERENCE_DEPTH) {
          return yield* invalid("Referenced message exceeds maximum reference nesting depth.");
        }
        maxSourceDepth = Math.max(maxSourceDepth, sourceDepth);
        if (isHumanRequest) {
          kind = "user_request";
          cleanText = withoutWebhookUrlToken(fullText);
        } else if (isGuestMessage) {
          kind = "guest_message";
          cleanText = withoutWebhookUrlToken(fullText);
        } else {
          kind = "agent_message";
          cleanText = withoutWebhookUrlToken(nested?.task ?? fullText);
        }
      } else if (item.type === "assistant_message") {
        kind = classifyRemoteAssistantKind(read.thread);
        cleanText = withoutWebhookUrlToken(fullText);
      } else {
        kind = "tool_activity";
        cleanText = redactSensitiveToolOutput(withoutWebhookUrlToken(fullText));
      }
      if (containsSensitiveToolOutput(cleanText)) {
        return yield* invalid("Remove secrets before forwarding.");
      }
      totalChars += cleanText.length;
      if (totalChars > ORCHESTRATOR_MCP_MAX_REFERENCES_CHARS) {
        return yield* invalid(
          `Referenced content exceeds ${ORCHESTRATOR_MCP_MAX_REFERENCES_CHARS} characters. Reduce references.`,
        );
      }
      resolved.push({
        kind,
        environmentId: remoteEnvId,
        threadId: ref.threadId,
        ...(read.thread.title.trim()
          ? { threadTitle: read.thread.title.trim().slice(0, 256) }
          : {}),
        ...(ref.messageId !== undefined
          ? { messageId: ref.messageId }
          : item.messageId !== null
            ? { messageId: item.messageId }
            : {}),
        ...(ref.itemId !== undefined ? { itemId: ref.itemId } : {}),
        ...(ref.note === undefined ? {} : { note: ref.note }),
        text: cleanText,
      });
    }

    return {
      references: resolved,
      referenceDepth: resolved.length > 0 ? maxSourceDepth + 1 : undefined,
      records: referencedRecords,
      attachments: referencedAttachments,
    };
  });

  const prepare = Effect.fn("DelegationEnvelope.prepare")(function* (
    scope: McpInvocationScope,
    input: Input,
    target: Destination,
    projectId?: ProjectId,
    injected?: string,
    options?: PrepareEnvelopeOptions,
  ): Effect.fn.Return<
    {
      text: string;
      context?: OrchestrationMessageContext | undefined;
      attachments: readonly ChatAttachment[];
      outputSchema?: OrchestratorMcpThreadSendInput["outputSchema"];
      peerEnvelope?: string;
      release?: Effect.Effect<void>;
    },
    OrchestratorMcpFailure
  > {
    const first = "task" in input;
    const forward = input.forwardUserRequest;
    const reference = forward !== undefined && forward !== "none";
    const hasReferences = !!input.references?.length;
    if (scope.client?.linked && hasReferences) {
      return yield* invalid(
        "Linked callers must assemble references in a peer envelope on the source environment.",
      );
    }
    const active =
      first ||
      reference ||
      hasReferences ||
      !!input.userRequest ||
      !!input.contextIds?.length ||
      !!input.role ||
      !!input.includeProtocol ||
      !!input.freshContext ||
      !!input.reportMode;
    if (!first && input.peerEnvelope !== undefined) {
      const received = yield* owners
        ? receive(scope, input.peerEnvelope).pipe(
            Effect.provideService(PendingUploadOwners.PendingUploadOwners, owners),
          )
        : receive(scope, input.peerEnvelope);
      if (!("threadId" in target)) return yield* invalid("Cannot relay a peer envelope twice.");
      let text = input.message;
      let context = received.context;
      let outputSchema = input.outputSchema;
      const delegation = context.delegation;
      if (received.followUp && delegation) {
        const previous = yield* priorProtocol(target);
        if (previous) {
          const parts = delegationSections(text, delegation);
          if (!parts) return yield* invalid("Missing delegation task.");
          const body = assembleEnvelope(
            {
              ...input,
              message: parts.task,
              userRequest: parts.userRequest,
              role: received.followUp.role,
              reportMode: received.followUp.reportMode,
              includeProtocol: received.followUp.includeProtocol,
            },
            parts.context,
            delegation.messageIds,
            previous,
            parts.references,
            delegation.referenceDepth,
          );
          text = body.text;
          context = { ...context, delegation: body.delegation };
          if (!received.followUp.customOutputSchema) outputSchema = body.outputSchema;
        }
      }
      if (!received.attachments.length)
        return { text, context, attachments: received.attachments, outputSchema };
      if (!fs || !config || !documents) return yield* transferFailed();
      const claimed = yield* Claims.claimPendingAttachments({
        threadId: target.threadId,
        attachments: received.attachments,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(ServerConfig.ServerConfig, config),
        Effect.provideService(DocumentText.DocumentText, documents),
        Effect.mapError(transferFailed),
      );
      return {
        text,
        attachments: claimed.attachments,
        release: Claims.releaseClaimedAttachments(claimed.claimedPaths).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        ),
        context: remapComposerContextAttachments(
          context,
          received.attachments,
          claimed.attachments,
        ),
        outputSchema,
      };
    }
    if (!active && !first)
      return { text: input.message, attachments: [], outputSchema: input.outputSchema };
    if (reference && !scope.thread)
      return yield* invalid("Message references require the calling thread.");
    const selected =
      reference && scope.thread
        ? (yield* threads
            .getThreadRecords(scope.thread.threadId, ["messages"], {
              humanMessagesOnly: true,
              messageRoles: ["user"],
              ...(forward === "latest" ? { recentMessageLimit: 1 } : { messageIds: forward }),
            })
            .pipe(
              Effect.mapError(() => invalid("Could not read the referenced user request.")),
            )).messages.filter(
            (m) =>
              m.threadId === scope.thread?.threadId &&
              m.role === "user" &&
              m.createdBy === "user" &&
              !m.scheduledTaskId &&
              !m.notification &&
              !m.context?.guest,
          )
        : [];
    const messages =
      forward === "latest"
        ? selected.slice(-1)
        : typeof forward === "object"
          ? forward.flatMap((id) => selected.filter((m) => m.id === id))
          : [];
    if (
      reference &&
      (!messages.length ||
        (typeof forward !== "string" &&
          (new Set(forward).size !== forward.length ||
            messages.length !== forward.length ||
            !forward.every((id) => messages.some((m) => m.id === id)))))
    )
      return yield* invalid("Reference an original user message from this thread only.");
    const forwardedKeys = new Set(
      scope.thread === undefined
        ? []
        : messages.map((m) => `${scope.environmentId}\0${scope.thread!.threadId}\0m:${m.id}`),
    );
    const resolvedRefs = hasReferences
      ? yield* resolveReferences(
          scope,
          input.references!,
          target,
          projectId,
          forwardedKeys,
          options,
        )
      : {
          references: [] as ReadonlyArray<DelegationReference>,
          referenceDepth: undefined,
          records: [] as ReadonlyArray<ComposerContextRecord>,
          attachments: [] as ReadonlyArray<ChatAttachment>,
        };
    const records = [
      ...new Map(
        [...messages.flatMap((m) => m.context?.records ?? []), ...resolvedRefs.records].map(
          (record) => [record.contextId, record],
        ),
      ).values(),
    ];
    const source = [
      ...new Map(
        [...messages.flatMap((m) => m.attachments), ...resolvedRefs.attachments].map((file) => [
          file.id,
          file,
        ]),
      ).values(),
    ];
    const originals = messages.map((m) => m.text);
    if (input.userRequest && !originals.includes(input.userRequest))
      originals.push(input.userRequest);
    const userRequest = originals.filter(Boolean).join("\n\n");
    if (source.length > 8 || getProviderAttachmentLimitError(source))
      return yield* invalid("Too many or oversized referenced attachments.");
    if (
      containsSensitiveToolOutput(userRequest) ||
      containsSensitiveToolOutput(serialize([records, source])) ||
      containsSensitiveToolOutput(first ? input.task : input.message)
    )
      return yield* invalid("Remove secrets before forwarding.");
    if (
      records.some(
        (rec) =>
          (rec.kind === "file" || rec.kind === "image") &&
          "attachmentId" in rec &&
          !source.some((file) => file.id === rec.attachmentId),
      )
    )
      return yield* invalid("Invalid attachment reference.");
    const contextBlock =
      injected ??
      (input.contextIds?.length && project && projectId
        ? yield* project
            .formatSelectedContextForPrompt({ projectId, ids: input.contextIds })
            .pipe(Effect.mapError(() => invalid("Could not expand project context.")))
        : "");
    const body = assembleEnvelope(
      { ...input, ...(userRequest ? { userRequest } : {}) },
      contextBlock,
      messages.map((m) => m.id),
      !first && "threadId" in target ? yield* priorProtocol(target) : undefined,
      resolvedRefs.references,
      resolvedRefs.referenceDepth,
    );
    if (body.text.length > 120_000 && first && "environmentId" in target)
      return yield* invalid("Remote launch exceeds 120000 characters. Reduce the brief.");
    if (body.text.length > 120_000 || containsSensitiveToolOutput(contextBlock))
      return yield* invalid("Reduce the request or remove sensitive project context.");
    const context = yield* decodeContext({
      version: 1,
      records,
      delegation: body.delegation,
    }).pipe(Effect.mapError(() => invalid("Invalid or oversized inline context.")));
    const copiedPaths: string[] = [];
    const attachments = yield* Effect.forEach(
      source,
      (file) =>
        transfer(scope, target, file).pipe(
          Effect.tap((copied) =>
            Effect.sync(() => {
              if ("threadId" in target && config) {
                const path = resolveAttachmentPath({
                  attachmentsDir: config.attachmentsDir,
                  attachment: copied,
                });
                if (path) copiedPaths.push(path);
              }
            }),
          ),
        ),
      { concurrency: 1 },
    ).pipe(
      Effect.onError(() =>
        fs
          ? Claims.releaseClaimedAttachments(copiedPaths).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
            )
          : Effect.void,
      ),
    );
    const mapped = remapComposerContextAttachments(context, source, attachments) ?? context;
    const outputSchema = (!first ? input.outputSchema : undefined) ?? body.outputSchema;
    return {
      text: body.text,
      context: mapped,
      attachments,
      ...(fs && copiedPaths.length
        ? {
            release: Claims.releaseClaimedAttachments(copiedPaths).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
            ),
          }
        : {}),
      outputSchema,
      ...("environmentId" in target
        ? {
            peerEnvelope: encode({
              context: mapped,
              attachments,
              ...(!first
                ? {
                    followUp: {
                      role: input.role,
                      reportMode: input.reportMode,
                      includeProtocol: input.includeProtocol,
                      customOutputSchema: input.outputSchema !== undefined,
                    },
                  }
                : {}),
            }),
          }
        : {}),
    };
  });
  return { prepare };
});
