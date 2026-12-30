import { AgentAttachmentCreateUploadUrlInput } from "@t3tools/contracts/assets";
import type { EnvironmentId, ProjectId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  ChatAttachmentId,
  getProviderAttachmentLimitError,
} from "@t3tools/contracts/chatAttachment";
import { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import {
  OrchestratorMcpPeerEnvelope,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpThreadSendInput,
} from "@t3tools/contracts/orchestratorMcp";
import { delegationSections } from "@t3tools/shared/delegation";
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
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProjectContext from "../project/ProjectContextService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { assembleEnvelope } from "./delegatedTaskModes.ts";
import { type McpInvocationScope, pendingUploadOwner } from "./McpInvocationContext.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import { containsSensitiveToolOutput } from "./ToolOutputGuard.ts";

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
const serialize = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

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

  const prepare = Effect.fn("DelegationEnvelope.prepare")(function* (
    scope: McpInvocationScope,
    input: Input,
    target: Destination,
    projectId?: ProjectId,
    injected?: string,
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
    const active =
      first ||
      reference ||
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
    const records = messages.flatMap((m) => m.context?.records ?? []);
    const source = [
      ...new Map(messages.flatMap((m) => m.attachments).map((file) => [file.id, file])).values(),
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
