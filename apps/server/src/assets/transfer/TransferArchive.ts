import * as NodeZlib from "node:zlib";
import * as NodeStream from "@effect/platform-node/NodeStream";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Tar from "effect/encoding/Tar";
import * as Zip from "effect/encoding/Zip";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { openZipArchive } from "../../zipArchive.ts";
import {
  FileTransferError,
  fileBytes,
  safeRelativePath,
  sameTransferPath,
} from "./TransferPath.ts";

export type Format = "tar.gz" | "zip";

const MAX_ENTRIES = 100_000;
const MAX_EXPANDED_BYTES = 64 * 1024 ** 3;
export const MaxTarBytes = Context.Reference<number>(
  "t3/assets/transfer/TransferArchive/MaxTarBytes",
  {
    defaultValue: () => MAX_EXPANDED_BYTES + MAX_ENTRIES * 4096,
  },
);

export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const walk = (
    root: string,
    isForbidden: ((absolutePath: string) => Effect.Effect<boolean>) | undefined,
    includeBody: boolean,
  ) =>
    Stream.suspend(() => {
      const pending = [""];
      let count = 0;
      let bytes = 0;
      // Traverse one entry per pull. The archive encoder owns the span and opens each body lazily.
      const next = Effect.fnUntraced(function* () {
        const name = pending.pop();
        if (name === undefined) return yield* Cause.done();
        if (name && !safeRelativePath(name))
          return yield* new FileTransferError({ reason: "path" });
        const platform = yield* HostProcess.Platform;
        const absolute = path.join(root, name);
        if (isForbidden && (yield* isForbidden(absolute)))
          return yield* new FileTransferError({ reason: "path" });
        const info = yield* fs.lstat(absolute);
        if (
          info.type === "Directory" &&
          sameTransferPath(yield* fs.realPath(absolute), absolute, platform)
        ) {
          const children = yield* fs.readDirectory(absolute);
          count += children.length;
          if (count > MAX_ENTRIES) return yield* new FileTransferError({ reason: "limit" });
          for (const child of children) pending.push(name ? `${name}/${child}` : child);
          return { name, size: 0, body: null };
        }
        if (!name || info.type !== "File") return yield* new FileTransferError({ reason: "path" });
        const size = Number(info.size);
        bytes += size;
        if (bytes > MAX_EXPANDED_BYTES) return yield* new FileTransferError({ reason: "limit" });
        return { name, size, body: includeBody ? fileBytes(absolute) : null };
      });
      return Stream.fromEffectRepeat(next()).pipe(Stream.filter((entry) => entry.name !== ""));
    });

  /** Preflight tree metadata before sending HTTP 200 for streamed directory downloads. */
  const inspect = (
    root: string,
    isForbidden?: (absolutePath: string) => Effect.Effect<boolean>,
  ): Effect.Effect<void, FileTransferError> =>
    Stream.runDrain(walk(root, isForbidden, false)).pipe(
      Effect.mapError(FileTransferError.at("archive")),
    );

  const pack = (
    root: string,
    format: Format,
    isForbidden?: (absolutePath: string) => Effect.Effect<boolean>,
  ) => {
    const entries = walk(root, isForbidden, true);
    const archive =
      format === "zip"
        ? entries.pipe(
            Stream.map(({ name, size, body }) =>
              body ? Zip.fileStream(name, body, { size }) : Zip.directory(name),
            ),
            Stream.pipeThroughChannel(Zip.encode()),
          )
        : entries.pipe(
            Stream.map(({ name, size, body }) =>
              body ? Tar.fileStream(name, size, body) : Tar.directory(name),
            ),
            Stream.pipeThroughChannel(Tar.encode()),
            NodeStream.pipeThroughSimple(() => NodeZlib.createGzip()),
          );
    return archive.pipe(Stream.mapError(FileTransferError.at("archive")));
  };

  const unpack = Effect.fn("FileTransfer.unpack")(
    function* (file: string, format: Format, destination: string) {
      yield* fs.makeDirectory(destination, { mode: 0o700 });
      const names = new Set<string>();
      let total = 0;

      // Each entry runs to completion before the decoder advances to the next header.
      const writeEntry = Effect.fnUntraced(function* <E>(
        rawName: string,
        directory: boolean,
        size: number,
        body: Stream.Stream<Uint8Array, E>,
        crc?: number,
      ) {
        const name = directory ? rawName.replace(/\/$/, "") : rawName;
        if (!safeRelativePath(name) || names.has(name) || (directory && size !== 0)) {
          return yield* new FileTransferError({ reason: "path" });
        }
        total += size;
        if (
          !Number.isSafeInteger(size) ||
          size < 0 ||
          total > MAX_EXPANDED_BYTES ||
          names.size >= MAX_ENTRIES
        ) {
          return yield* new FileTransferError({ reason: "limit" });
        }
        names.add(name);
        const target = path.join(destination, name);
        yield* fs.makeDirectory(directory ? target : path.dirname(target), {
          recursive: true,
          mode: 0o700,
        });
        if (directory) return;
        let written = 0;
        let checksum = 0;
        yield* body.pipe(
          Stream.tap((chunk) => {
            written += chunk.byteLength;
            if (written > size) return Effect.fail(new FileTransferError({ reason: "archive" }));
            if (crc !== undefined) checksum = NodeZlib.crc32(chunk, checksum);
            return Effect.void;
          }),
          Stream.run(fs.sink(target, { flag: "wx", mode: 0o600 })),
        );
        if (written !== size || (crc !== undefined && checksum !== crc)) {
          return yield* new FileTransferError({ reason: "integrity" });
        }
      });

      if (format === "tar.gz") {
        // Tar.decode consumes global PAX headers and trailing bytes without emitting entries.
        let remaining = yield* MaxTarBytes;
        yield* fs.stream(file).pipe(
          NodeStream.pipeThroughDuplex({ evaluate: () => NodeZlib.createGunzip(), chunkSize: 1 }),
          Stream.tap((chunk) => {
            remaining -= chunk.byteLength;
            return remaining < 0
              ? Effect.fail(new FileTransferError({ reason: "limit" }))
              : Effect.void;
          }),
          Stream.pipeThroughChannel(Tar.decode()),
          Stream.runForEach(({ header, body }) => {
            if (header.type !== "File" && header.type !== "Directory") {
              return Effect.fail(new FileTransferError({ reason: "path" }));
            }
            return writeEntry(header.path, header.type === "Directory", header.size, body);
          }),
        );
        return;
      }

      // ZIP symlink bits live in the central directory, which a local-header decoder cannot check.
      const archive = yield* openZipArchive(file, (_, cause) =>
        FileTransferError.at("archive")(cause),
      );
      if (archive.entryCount > MAX_ENTRIES)
        return yield* new FileTransferError({ reason: "limit" });
      for (;;) {
        const entry = yield* archive.next;
        if (!entry) break;
        const directory = entry.fileName.endsWith("/");
        const type = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (
          (type !== 0 && type !== (directory ? 0o040000 : 0o100000)) ||
          (entry.generalPurposeBitFlag & 1) !== 0 ||
          ![0, 8].includes(entry.compressionMethod)
        ) {
          return yield* new FileTransferError({ reason: "archive" });
        }
        const body = Stream.unwrap(
          archive
            .streamEntry(entry)
            .pipe(
              Effect.map((readable) =>
                NodeStream.fromReadable<Uint8Array>({ evaluate: () => readable }),
              ),
            ),
        );
        yield* writeEntry(entry.fileName, directory, entry.uncompressedSize, body, entry.crc32);
      }
    },
    Effect.scoped,
    Effect.mapError(FileTransferError.at("archive")),
  );

  return { inspect, pack, unpack };
});
