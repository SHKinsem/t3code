import * as Schema from "effect/Schema";

import { EnvironmentId, NonNegativeInt } from "./baseSchemas.ts";

const FilePath = Schema.NonEmptyString.check(Schema.isMaxLength(4096));
export const TransferArchive = Schema.Literals(["tar.gz", "zip"]);
export type TransferArchive = typeof TransferArchive.Type;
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
