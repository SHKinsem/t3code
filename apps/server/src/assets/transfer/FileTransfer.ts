// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no incremental SHA-256 digest.
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Headers from "effect/http/Headers";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as TransferArchive from "./TransferArchive.ts";
import { FileTransferError, fileBytes, type Location, makeResolver } from "./TransferPath.ts";

const RANGE_BYTES = 4 * 1024 ** 2;

interface Manifest {
  readonly bytes: number;
  readonly sha256: string;
  readonly archive?: TransferArchive.Format;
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
    ) => Effect.Effect<Manifest & { readonly path: string }, FileTransferError, Scope.Scope>;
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
      const stream = input.archive
        ? archives.pack(target, input.archive, input.isForbidden)
        : fileBytes(target);
      const measured = stream.pipe(
        Stream.map((chunk) => {
          bytes += chunk.byteLength;
          hash.update(chunk);
          return chunk;
        }),
      );
      if (!input.archive) {
        yield* Stream.runDrain(measured);
        return { path: target, bytes, sha256: hash.digest("hex") };
      }
      const staging = yield* fs.makeTempDirectoryScoped({ prefix: "t3-transfer-" });
      const file = path.join(staging, input.archive === "zip" ? "archive.zip" : "archive.tar.gz");
      yield* Stream.run(measured, fs.sink(file, { flag: "wx", mode: 0o600 }));
      return { path: file, archive: input.archive, bytes, sha256: hash.digest("hex") };
    },
    Effect.mapError(FileTransferError.at("write")),
  );

  const download = Effect.fn("FileTransfer.download")(
    function* <E, R>(input: ReceiveInput<E, R>, file: string) {
      const { bytes, sha256 } = input.source;
      if (!Number.isSafeInteger(bytes) || bytes < 0 || !/^[a-f0-9]{64}$/i.test(sha256)) {
        return yield* new FileTransferError({ reason: "integrity" });
      }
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

  return FileTransfer.of({ prepare, pack, receive });
});

export const layer = Layer.effect(FileTransfer, make);
