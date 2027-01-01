import * as Schema from "effect/Schema";

import { EnvironmentId, NonNegativeInt } from "./baseSchemas.ts";

const FilePath = Schema.NonEmptyString.check(Schema.isMaxLength(4096));
export const TransferArchive = Schema.Literals(["tar.gz", "zip"]);
export type TransferArchive = typeof TransferArchive.Type;
export const FileTransferErrorReason = Schema.Literals([
  "access",
  "path",
  "read",
  "write",
  "transport",
  "range",
  "integrity",
  "archive",
  "limit",
  "version",
  "return_route",
]);
export type FileTransferErrorReason = typeof FileTransferErrorReason.Type;
export const FileTransferInput = Schema.Struct({
  direction: Schema.Literals(["pull", "push"]),
  environmentId: EnvironmentId,
  sourcePath: FilePath,
  destinationPath: FilePath,
  archive: Schema.optionalKey(TransferArchive),
});
export type FileTransferInput = typeof FileTransferInput.Type;

export const FileTransferSourceInput = Schema.Struct({
  path: FilePath,
  archive: Schema.optionalKey(TransferArchive),
});
export type FileTransferSourceInput = typeof FileTransferSourceInput.Type;

export const FileTransferManifest = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  relativeUrl: Schema.String.check(
    Schema.isPattern(/^\/api\/peer-link\/file-transfer\/download\/[\w-]+\?token=[\w-]+$/),
  ),
  bytes: NonNegativeInt,
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  archive: Schema.optionalKey(TransferArchive),
});
export type FileTransferManifest = typeof FileTransferManifest.Type;

export const FileTransferReceiveInput = Schema.Struct({
  destinationPath: FilePath,
  source: FileTransferManifest,
  origins: Schema.Array(Schema.String.check(Schema.isMaxLength(2048))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8),
  ),
  environmentId: EnvironmentId,
});
export type FileTransferReceiveInput = typeof FileTransferReceiveInput.Type;

export const FileTransferResult = Schema.Struct({
  destinationPath: FilePath,
  bytes: NonNegativeInt,
  sha256: Schema.String,
});
export type FileTransferResult = typeof FileTransferResult.Type;

export const FileTransferJobAccepted = Schema.Struct({
  transferId: Schema.String.check(Schema.isUUID()),
});
export type FileTransferJobAccepted = typeof FileTransferJobAccepted.Type;

export const FileTransferCancelInput = Schema.Struct({
  transferId: Schema.String.check(Schema.isUUID()),
});
export type FileTransferCancelInput = typeof FileTransferCancelInput.Type;

export const FileTransferJobStatus = Schema.Union([
  Schema.TaggedStruct("running", {
    transferId: Schema.String.check(Schema.isUUID()),
  }),
  Schema.TaggedStruct("prepared", {
    transferId: Schema.String.check(Schema.isUUID()),
    manifest: FileTransferManifest,
  }),
  Schema.TaggedStruct("received", {
    transferId: Schema.String.check(Schema.isUUID()),
    result: FileTransferResult,
  }),
  Schema.TaggedStruct("failed", {
    transferId: Schema.String.check(Schema.isUUID()),
    reason: FileTransferErrorReason,
    message: Schema.String,
  }),
]);
export type FileTransferJobStatus = typeof FileTransferJobStatus.Type;
