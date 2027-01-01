import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { FileTransferErrorReason } from "@t3tools/contracts/fileTransfer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  mediaFileRevision,
  openMediaFile,
  readFileRevision,
  streamMediaFile,
} from "../MediaFile.ts";

export class FileTransferError extends Schema.TaggedError<FileTransferError>()(
  "FileTransferError",
  {
    reason: FileTransferErrorReason,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message() {
    switch (this.reason) {
      case "access":
        return "File transfer requires full-access on both environments and the calling thread.";
      case "path":
        return "File transfer path is unsafe, outside a registered workspace, or the directory destination already exists.";
      case "integrity":
        return "File transfer SHA-256 verification failed. The destination was not replaced.";
      case "version":
        return "This environment does not support native file transfer. Update T3 Code on both machines.";
      case "return_route":
        return "The source environment has no reachable, identity-verified return address. Enable T3 Connect or a direct endpoint on the source.";
      case "transport":
        return "File transfer connection failed. Check the destination before retrying: a remote transfer may already have completed.";
      default:
        return `File transfer failed (${this.reason}).`;
    }
  }

  static at(reason: FileTransferError["reason"]) {
    return (cause: unknown) =>
      isFileTransferError(cause) ? cause : new FileTransferError({ reason, cause });
  }
}

const isFileTransferError = Schema.is(FileTransferError);

/** The host supplies the authorized root and effective grant. Only relativePath comes from the peer. */
export interface Location {
  readonly access: AuthMcpClientAccess;
  readonly root: string;
  readonly relativePath: string;
  /** Host policy only; never accepted from the wire. */
  readonly isForbidden?: (absolutePath: string) => Effect.Effect<boolean>;
}

/** Case-insensitive path comparison on Windows so realpath.native casing differences do not read as symlinks. */
export const sameTransferPath = (left: string, right: string, platform: NodeJS.Platform) =>
  platform === "win32"
    ? left.replaceAll("/", "\\").toLowerCase() === right.replaceAll("/", "\\").toLowerCase()
    : left === right;

// Use the same wire names on both hosts, including on NTFS with its device names and stream syntax.
export const safeRelativePath = (name: string) =>
  name.length <= 4096 &&
  name
    .split("/")
    .every(
      (part) =>
        part.length > 0 &&
        !/[. ]$|[\\:*?"<>|\x00-\x1f]/.test(part) &&
        !/^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)|^(?:\.git|git~[0-9]+)$/i.test(
          part,
        ),
    );

export const makeResolver = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return Effect.fn("FileTransfer.resolve")(
    function* (
      input: Location,
      operation: "file" | "directory" | "receiveFile" | "receiveDirectory",
    ) {
      if (input.access !== "full-access") return yield* new FileTransferError({ reason: "access" });
      if (
        !path.isAbsolute(input.root) ||
        isNetworkPath(input.root) ||
        !safeRelativePath(input.relativePath)
      ) {
        return yield* new FileTransferError({ reason: "path" });
      }
      if ((yield* fs.lstat(input.root)).type !== "Directory") {
        return yield* new FileTransferError({ reason: "path" });
      }
      const platform = yield* HostProcess.Platform;
      const root = yield* fs.realPath(input.root);
      const parts = input.relativePath.split("/");
      const target = path.join(root, ...parts);
      const receiving = operation === "receiveDirectory" || operation === "receiveFile";
      let parent = root;
      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index]!;
        const candidate = path.join(parent, part);
        const stat = yield* fs.lstat(candidate).pipe(
          Effect.catchIf(
            (error) => receiving && error.reason._tag === "NotFound",
            () => Effect.succeed(null),
          ),
        );
        // A missing subtree can be built in staging and published with a single rename.
        if (stat === null) {
          const canonicalParent = yield* fs.realPath(parent);
          if (!sameTransferPath(canonicalParent, parent, platform)) {
            return yield* new FileTransferError({ reason: "path" });
          }
          const remaining = parts.slice(index);
          return {
            target: path.join(canonicalParent, ...remaining),
            parent: canonicalParent,
            publish: path.join(canonicalParent, part),
          };
        }
        const last = index === parts.length - 1;
        const expected = last && operation !== "directory" ? "File" : "Directory";
        if (stat.type !== expected || (last && operation === "receiveDirectory")) {
          return yield* new FileTransferError({ reason: "path" });
        }
        if (last) {
          if (receiving) yield* fs.access(target, { writable: true });
          const canonicalTarget = yield* fs.realPath(target);
          if (!sameTransferPath(canonicalTarget, target, platform)) {
            return yield* new FileTransferError({ reason: "path" });
          }
          return {
            target: canonicalTarget,
            parent: path.dirname(canonicalTarget),
            publish: canonicalTarget,
          };
        }
        parent = candidate;
      }
      return yield* new FileTransferError({ reason: "path" });
    },
    Effect.mapError(FileTransferError.at("path")),
  );
});

export const fileBytes = (absolute: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const file = yield* openMediaFile(absolute);
      if (!file) return yield* new FileTransferError({ reason: "path" });
      const body = file.info.size === 0n ? Stream.empty : streamMediaFile(file, 0n, file.info.size);
      if (!body) return yield* new FileTransferError({ reason: "limit" });
      // A successful EOF can also mean the source was truncated during this read.
      return Stream.concat(
        body,
        Stream.fromEffectDrain(
          Effect.gen(function* () {
            if ((yield* readFileRevision(absolute)) !== mediaFileRevision(file.info)) {
              return yield* new FileTransferError({ reason: "integrity" });
            }
          }),
        ),
      );
    }),
  ).pipe(Stream.mapError(FileTransferError.at("read")));
