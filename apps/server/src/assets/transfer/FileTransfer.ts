// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no incremental SHA-256 digest.
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Headers from "effect/http/Headers";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  mediaFileRevision,
  openMediaFile,
  readFileRevision,
  streamMediaFile,
} from "../MediaFile.ts";
import * as TransferArchive from "./TransferArchive.ts";
import { FileTransferError, type Location, makeResolver } from "./TransferPath.ts";

const RANGE_BYTES = 4 * 1024 ** 2;

/** Backoff between transient range retries; tests may shorten it. */
export const RangeRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/assets/transfer/FileTransfer/RangeRetrySchedule",
  { defaultValue: () => Schedule.exponential(Duration.millis(500)) },
);

interface Manifest {
  readonly bytes: number;
  readonly sha256: string;
  readonly archive?: TransferArchive.Format;
}

export interface PreparedFile extends Manifest {
  readonly path: string;
  readonly device: string;
  readonly inode: string;
}

interface ReceiveInput<E, R> extends Location {
  readonly source: Manifest;
  /** Fetch this Range from the authenticated peer. Each attempt owns a fresh scope. */
  readonly readRange: (range: string) => Effect.Effect<
    {
      readonly status: number;
      readonly headers: Readonly<Record<string, string | undefined>>;
      readonly stream: Stream.Stream<Uint8Array, unknown>;
    },
    E,
    R
  >;
}

export class FileTransfer extends Context.Service<
  FileTransfer,
  {
    /** Sign the returned local path and keep this scope open while the peer pulls ranges. */
    readonly prepare: (
      input: Location & { readonly archive?: TransferArchive.Format },
    ) => Effect.Effect<PreparedFile, FileTransferError, Scope.Scope>;
    /** Preflight directory tree metadata before emitting HTTP 200 for streamed archives. */
    readonly inspect: (input: Location) => Effect.Effect<void, FileTransferError>;
    /** Direct download without spooling an archive for random access. */
    readonly pack: (
      input: Location & { readonly archive: TransferArchive.Format },
    ) => Effect.Effect<Stream.Stream<Uint8Array, FileTransferError>, FileTransferError>;
    /** Files replace atomically. Directories must have a new destination. */
    readonly receive: <E, R>(
      input: ReceiveInput<E, R>,
    ) => Effect.Effect<void, FileTransferError, Exclude<R, Scope.Scope>>;
  }
>()("t3/assets/transfer/FileTransfer") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolve = yield* makeResolver;
  const archives = yield* TransferArchive.make;

  const inspect: FileTransfer["Service"]["inspect"] = Effect.fn("FileTransfer.inspect")(
    function* (input) {
      const { target } = yield* resolve(input, "directory");
      if (input.isForbidden && (yield* input.isForbidden(target)))
        return yield* new FileTransferError({ reason: "path" });
      yield* archives.inspect(target, input.isForbidden);
    },
  );

  const pack: FileTransfer["Service"]["pack"] = Effect.fn("FileTransfer.pack")(function* (input) {
    const { target } = yield* resolve(input, "directory");
    return archives.pack(target, input.archive, input.isForbidden);
  });

  const prepare: FileTransfer["Service"]["prepare"] = Effect.fn("FileTransfer.prepare")(
    function* (input) {
      const { target } = yield* resolve(input, input.archive ? "directory" : "file");
      if (input.isForbidden && (yield* input.isForbidden(target)))
        return yield* new FileTransferError({ reason: "path" });
      const hash = NodeCrypto.createHash("sha256");
      let bytes = 0;
      if (!input.archive) {
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* openMediaFile(target).pipe(
              Effect.mapError(FileTransferError.at("read")),
            );
            if (!opened) return yield* new FileTransferError({ reason: "path" });
            const body =
              opened.info.size === 0n
                ? Stream.empty
                : streamMediaFile(opened, 0n, opened.info.size);
            if (!body) return yield* new FileTransferError({ reason: "limit" });
            yield* body.pipe(
              Stream.mapError(FileTransferError.at("read")),
              Stream.runForEach((chunk) =>
                Effect.sync(() => {
                  bytes += chunk.byteLength;
                  hash.update(chunk);
                }),
              ),
            );
            if ((yield* readFileRevision(target)) !== mediaFileRevision(opened.info)) {
              return yield* new FileTransferError({ reason: "integrity" });
            }
            return {
              path: target,
              device: opened.info.dev.toString(),
              inode: opened.info.ino.toString(),
              bytes,
              sha256: hash.digest("hex"),
            };
          }),
        );
      }
      const measured = archives.pack(target, input.archive, input.isForbidden).pipe(
        Stream.map((chunk) => {
          bytes += chunk.byteLength;
          hash.update(chunk);
          return chunk;
        }),
      );
      const staging = yield* fs.makeTempDirectoryScoped({ prefix: "t3-transfer-" });
      // Canonicalize staging so openMediaFile's realpath equality holds on macOS (/var -> /private/var).
      const realStaging = yield* fs.realPath(staging);
      const file = path.join(
        realStaging,
        input.archive === "zip" ? "archive.zip" : "archive.tar.gz",
      );
      yield* Stream.run(measured, fs.sink(file, { flag: "wx", mode: 0o600 }));
      const identity = yield* openMediaFile(file).pipe(
        Effect.flatMap((opened) =>
          opened === null
            ? Effect.fail(new FileTransferError({ reason: "write" }))
            : Effect.succeed({
                device: opened.info.dev.toString(),
                inode: opened.info.ino.toString(),
              }),
        ),
        Effect.scoped,
      );
      return {
        path: file,
        ...identity,
        archive: input.archive,
        bytes,
        sha256: hash.digest("hex"),
      };
    },
    Effect.mapError(FileTransferError.at("write")),
  );

  const download = Effect.fn("FileTransfer.download")(
    function* <E, R>(input: ReceiveInput<E, R>, file: string) {
      const { bytes, sha256 } = input.source;
      if (!Number.isSafeInteger(bytes) || bytes < 0 || !/^[a-f0-9]{64}$/i.test(sha256)) {
        return yield* new FileTransferError({ reason: "integrity" });
      }
      const retrySchedule = yield* RangeRetrySchedule;
      const output = yield* fs.open(file, { flag: "wx", mode: 0o600 });
      const hash = NodeCrypto.createHash("sha256");
      let offset = 0;
      while (offset < bytes) {
        const end = Math.min(offset + RANGE_BYTES, bytes) - 1;
        yield* Effect.gen(function* () {
          const start = offset;
          const response = yield* input
            .readRange(`bytes=${start}-${end}`)
            .pipe(Effect.mapError(FileTransferError.at("transport")));
          // Iterable input combines duplicate names so conflicting casing cannot mask a bad value.
          const headers = Headers.fromInput(
            Object.entries(response.headers).filter(
              (pair): pair is [string, string] => pair[1] !== undefined,
            ),
          );
          const length = headers["content-length"];
          if (
            response.status !== 206 ||
            headers["content-range"] !== `bytes ${start}-${end}/${bytes}` ||
            (length !== undefined && length !== String(end - start + 1)) ||
            (headers["content-encoding"] ?? "identity").toLowerCase() !== "identity"
          ) {
            return yield* new FileTransferError({ reason: "range" });
          }
          yield* response.stream.pipe(
            Stream.mapError(FileTransferError.at("transport")),
            Stream.runForEach((chunk) =>
              Effect.gen(function* () {
                if (chunk.byteLength > end + 1 - offset) {
                  return yield* new FileTransferError({ reason: "range" });
                }
                yield* output.writeAll(chunk).pipe(Effect.mapError(FileTransferError.at("write")));
                hash.update(chunk);
                offset += chunk.byteLength;
              }),
            ),
          );
          if (offset !== end + 1) return yield* new FileTransferError({ reason: "transport" });
        }).pipe(
          Effect.scoped,
          Effect.retry({
            times: 2,
            schedule: retrySchedule,
            while: (error) => error.reason === "transport" && offset <= end,
          }),
        );
      }
      if (hash.digest("hex") !== sha256.toLowerCase()) {
        return yield* new FileTransferError({ reason: "integrity" });
      }
      yield* output.sync;
    },
    Effect.scoped,
    Effect.mapError(FileTransferError.at("write")),
  );

  const receive = Effect.fn("FileTransfer.receive")(
    function* <E, R>(input: ReceiveInput<E, R>) {
      const { archive } = input.source;
      const operation = archive ? "receiveDirectory" : "receiveFile";
      const { parent, target, publish } = yield* resolve(input, operation);
      const staging = yield* fs.makeTempDirectoryScoped({
        directory: parent,
        prefix: ".t3-transfer-",
      });
      const tree = path.join(staging, "item");
      const output = path.join(tree, path.relative(publish, target));
      yield* fs.makeDirectory(path.dirname(output), { recursive: true, mode: 0o700 });
      const file = archive ? path.join(staging, "payload") : output;
      yield* download(input, file);
      if (archive) yield* archives.unpack(file, archive, output);

      // A parent may have been replaced or redirected during the transfer.
      const current = yield* resolve(input, operation);
      if (current.publish !== publish || current.target !== target) {
        return yield* new FileTransferError({ reason: "path" });
      }
      yield* fs.rename(tree, publish).pipe(Effect.uninterruptible);
    },
    Effect.scoped,
    Effect.mapError(FileTransferError.at("write")),
  );

  return FileTransfer.of({ prepare, inspect, pack, receive });
});

export const layer = Layer.effect(FileTransfer, make);
