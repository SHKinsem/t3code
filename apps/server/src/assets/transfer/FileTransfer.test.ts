import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Tar from "effect/encoding/Tar";
import * as Zip from "effect/encoding/Zip";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Check the fixture incrementally without buffering 51 MiB.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";
import { Pax } from "tar";

import { assetFileResponse } from "../../http.ts";
import { openMediaFile } from "../MediaFile.ts";
import * as FileTransfer from "./FileTransfer.ts";
import * as TransferArchive from "./TransferArchive.ts";
import { FileTransferError } from "./TransferPath.ts";

const testLayer = FileTransfer.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      NodeServices.layer,
      EffectNodeCrypto.layer,
      NodeHttpPlatform.layer,
      Layer.succeed(FileTransfer.RangeRetrySchedule, Schedule.spaced(Duration.zero)),
    ),
  ),
);

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const transfer = yield* FileTransfer.FileTransfer;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-transfer-test-" });
  const location = (relativePath: string) => ({
    root,
    relativePath,
    access: "full-access" as const,
  });
  return { fs, path, transfer, root, location };
});

const assetRange = Effect.fn("test.assetRange")(function* (filePath: string, range: string) {
  const file = yield* openMediaFile(filePath);
  if (!file) throw new Error("Expected a regular file");
  const response = yield* assetFileResponse({ path: filePath, file, download: true }, range);
  if (response.body._tag !== "Stream") throw new Error("Expected a streaming response");
  return { status: response.status, headers: response.headers, stream: response.body.stream };
});

const manifest = (bytes: Uint8Array) => ({
  bytes: bytes.byteLength,
  sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
});

const response = (bytes: Uint8Array) => ({
  status: 206,
  headers: { "content-range": `bytes 0-${bytes.byteLength - 1}/${bytes.byteLength}` },
  stream: Stream.make(bytes),
});

it.layer(testLayer)("FileTransfer", (it) => {
  it.effect("resumes a 51 MiB download inside a range and verifies the published bytes", () =>
    Effect.gen(function* () {
      const { fs, path, root, transfer, location } = yield* setup;
      const hash = NodeCrypto.createHash("sha256");
      const block = Buffer.alloc(1024 ** 2, 0xab);
      yield* Effect.gen(function* () {
        const file = yield* fs.open(path.join(root, "source.bin"), { flag: "wx" });
        for (let i = 0; i < 51; i++) {
          block.writeUInt32LE(i);
          hash.update(block);
          yield* file.writeAll(block);
        }
      }).pipe(Effect.scoped);
      const source = yield* transfer.prepare(location("source.bin"));
      expect(source.bytes).toBe(51 * block.byteLength);
      expect(source.sha256).toBe(hash.digest("hex"));

      const requests: string[] = [];
      let received = 0;
      yield* transfer.receive({
        ...location("copy.bin"),
        source,
        readRange: (range) =>
          Effect.gen(function* () {
            requests.push(range);
            const part = yield* assetRange(source.path, range);
            if (requests.length !== 1) return part;
            return {
              ...part,
              stream: part.stream.pipe(
                Stream.take(1),
                Stream.tap((chunk) =>
                  Effect.sync(() => {
                    received = chunk.byteLength;
                  }),
                ),
                Stream.concat(Stream.fail(new Error("Connection lost"))),
              ),
            };
          }),
      });
      expect(received).toBeGreaterThan(0);
      expect(received).toBeLessThan(4 * 1024 ** 2);
      expect(requests[1]).toBe(`bytes=${received}-4194303`);
      expect(requests.length).toBeGreaterThan(2);
      const copy = yield* transfer.prepare(location("copy.bin"));
      expect(copy).toMatchObject({ bytes: source.bytes, sha256: source.sha256 });
    }),
  );

  it.effect("recognizes mixed-case range headers without skipping length or encoding checks", () =>
    Effect.gen(function* () {
      const { fs, path, root, transfer, location } = yield* setup;
      const bytes = Buffer.from("new");
      const headers = {
        "Content-Range": "bytes 0-2/3",
        "CONTENT-LENGTH": "3",
        "Content-Encoding": "identity",
      };
      const receive = (values: typeof headers) =>
        transfer.receive({
          ...location("copy"),
          source: manifest(bytes),
          readRange: () => Effect.succeed({ ...response(bytes), headers: values }),
        });
      for (const invalid of [
        { ...headers, "CONTENT-LENGTH": "4" },
        { ...headers, "Content-Encoding": "gzip" },
        { "content-length": "4", ...headers },
      ]) {
        expect((yield* receive(invalid).pipe(Effect.flip)).reason).toBe("range");
      }
      yield* receive(headers);
      expect(yield* fs.readFileString(path.join(root, "copy"))).toBe("new");
    }),
  );

  it.effect("keeps the original on bad hashes, broken ranges and exhausted retries", () =>
    Effect.gen(function* () {
      const { fs, path, root, location, transfer } = yield* setup;
      const bytes = Buffer.from("new");
      const source = manifest(bytes);
      const target = path.join(root, "existing");
      yield* fs.writeFileString(target, "old");
      for (const [part, reason] of [
        [response(Buffer.from("bad")), "integrity"],
        [{ ...response(bytes), status: 200 }, "range"],
        [{ ...response(bytes), headers: { "content-range": "bytes 0-2/4" } }, "range"],
        [{ ...response(bytes), stream: Stream.make(Buffer.from("extra")) }, "range"],
        [{ ...response(bytes), stream: Stream.empty }, "transport"],
      ] as const) {
        const error = yield* transfer
          .receive({
            ...location("existing"),
            source,
            readRange: () => Effect.succeed(part),
          })
          .pipe(Effect.flip);
        expect(error.reason).toBe(reason);
        expect(yield* fs.readFileString(target)).toBe("old");
        expect(yield* fs.readDirectory(root)).toEqual(["existing"]);
      }
      yield* transfer.receive({
        ...location("existing"),
        source: manifest(Buffer.alloc(0)),
        readRange: () => Effect.die("Empty files need no range"),
      });
      expect(yield* fs.readFileString(target)).toBe("");
    }),
  );

  it.effect(
    "isolates two writers to one file and removes only the interrupted writer's staging",
    () =>
      Effect.gen(function* () {
        const { fs, path, root, location, transfer } = yield* setup;
        const target = path.join(root, "same");
        yield* fs.writeFileString(target, "old");
        const start = Effect.fn("test.start")(function* (text: string) {
          const ready = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const bytes = Buffer.from(text);
          const fiber = yield* transfer
            .receive({
              ...location("same"),
              source: manifest(bytes),
              readRange: () =>
                Effect.succeed({
                  ...response(bytes),
                  stream: Stream.make(bytes.subarray(0, 1)).pipe(
                    Stream.concat(
                      Stream.fromEffect(
                        Effect.gen(function* () {
                          yield* Deferred.succeed(ready, undefined);
                          yield* Deferred.await(release);
                          return bytes.subarray(1);
                        }),
                      ),
                    ),
                  ),
                }),
            })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(ready);
          return { fiber, release };
        });
        const first = yield* start("first");
        const second = yield* start("second");
        expect(yield* fs.readFileString(target)).toBe("old");
        expect(yield* fs.readDirectory(root)).toHaveLength(3);
        yield* Fiber.interrupt(first.fiber);
        expect(yield* fs.readDirectory(root)).toHaveLength(2);
        yield* Deferred.succeed(second.release, undefined);
        yield* Fiber.join(second.fiber);
        expect(yield* fs.readDirectory(root)).toEqual(["same"]);
        expect(yield* fs.readFileString(target)).toBe("second");
      }),
  );

  it.effect("denies narrow grants and unsafe names before fetching any bytes", () =>
    Effect.gen(function* () {
      const { fs, root, transfer, location } = yield* setup;
      const input = {
        ...location("file"),
        source: manifest(Buffer.from("data")),
        readRange: () => Effect.die("Must refuse before reading"),
      };
      for (const access of [
        "read-only",
        "auto",
        "auto-accept-edits",
        "approval-required",
      ] as const) {
        expect((yield* transfer.prepare({ ...input, access }).pipe(Effect.flip)).reason).toBe(
          "access",
        );
        expect((yield* transfer.receive({ ...input, access }).pipe(Effect.flip)).reason).toBe(
          "access",
        );
      }
      for (const relativePath of [
        "../x",
        "a/../x",
        "/x",
        "C:/x",
        "\\\\host\\x",
        "dir\\..\\x",
        "f:stream",
        "a./x",
        "NUL.txt",
        "CONIN$",
        "folder/ConOut$.txt",
        "git~2/config",
        "folder/GIT~123/hooks",
        ".git/config",
      ]) {
        expect((yield* transfer.receive({ ...input, relativePath }).pipe(Effect.flip)).reason).toBe(
          "path",
        );
      }
      expect(yield* fs.readDirectory(root)).toEqual([]);
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "rejects links in sources, destination ancestors and at publication",
    () =>
      Effect.gen(function* () {
        const { fs, path, root, transfer, location } = yield* setup;
        const outside = yield* fs.makeTempDirectoryScoped();
        const victim = path.join(outside, "victim");
        yield* fs.writeFileString(victim, "old");
        yield* fs.makeDirectory(path.join(root, "folder"));
        yield* fs.symlink(victim, path.join(root, "folder", "alias"));
        yield* fs.symlink(outside, path.join(root, "escape"));
        const bytes = Buffer.from("new");
        for (const archive of ["zip", "tar.gz"] as const) {
          const stream = yield* transfer.pack({ ...location("folder"), archive });
          expect((yield* Stream.runDrain(stream).pipe(Effect.flip)).reason).toBe("path");
        }
        for (const name of ["folder/alias", "escape/victim"]) {
          const error = yield* transfer
            .receive({
              ...location(name),
              source: manifest(bytes),
              readRange: () => Effect.die("Must reject links"),
            })
            .pipe(Effect.flip);
          expect(error.reason).toBe("path");
        }
        const replaced = yield* transfer
          .receive({
            ...location("changed"),
            source: manifest(bytes),
            readRange: () =>
              fs.symlink(victim, path.join(root, "changed")).pipe(Effect.as(response(bytes))),
          })
          .pipe(Effect.flip);
        expect(replaced.reason).toBe("path");
        expect(yield* fs.readFileString(victim)).toBe("old");
      }),
  );

  it.effect("fails an in-flight directory stream if a source changes while packing", () =>
    Effect.gen(function* () {
      const { fs, path, root, transfer, location } = yield* setup;
      const file = path.join(root, "folder", "changing.bin");
      yield* fs.makeDirectory(path.dirname(file));
      yield* fs.writeFile(file, NodeCrypto.randomBytes(1024 ** 2));
      const stream = yield* transfer.pack({ ...location("folder"), archive: "tar.gz" });
      let sent = 0;
      const error = yield* stream.pipe(
        Stream.tap((chunk) => {
          const before = sent;
          sent += chunk.byteLength;
          return before < 65536 && sent >= 65536 ? fs.truncate(file) : Effect.void;
        }),
        Stream.runDrain,
        Effect.flip,
      );
      expect(sent).toBeGreaterThanOrEqual(65536);
      expect(error.reason).toBe("integrity");
    }),
  );

  it.effect.each(["tar.gz", "zip"] as const)(
    "streams a %s directory with nested UTF-8 names, spaces and empty entries",
    (archive) =>
      Effect.gen(function* () {
        const { fs, path, root, transfer, location } = yield* setup;
        const folder = path.join(root, "源 文件");
        yield* fs.makeDirectory(path.join(folder, "子 目录", "空"), { recursive: true });
        const bytes = NodeCrypto.randomBytes(192 * 1024 + 1);
        yield* fs.writeFile(path.join(folder, "子 目录", "图 片.bin"), bytes);
        yield* fs.writeFileString(path.join(folder, "empty.txt"), "");
        const archivePath = yield* Effect.gen(function* () {
          const source = yield* transfer.prepare({ ...location("源 文件"), archive });
          yield* transfer.receive({
            ...location("新建/目标"),
            source,
            readRange: (range) => assetRange(source.path, range),
          });
          return source.path;
        }).pipe(Effect.scoped);
        expect(yield* fs.exists(archivePath)).toBe(false);
        const copy = path.join(root, "新建", "目标");
        expect(yield* fs.readDirectory(path.join(copy, "子 目录", "空"))).toEqual([]);
        expect(yield* fs.readFileString(path.join(copy, "empty.txt"))).toBe("");
        expect(
          Buffer.from(yield* fs.readFile(path.join(copy, "子 目录", "图 片.bin"))).equals(bytes),
        ).toBe(true);
        const conflict = yield* transfer
          .receive({
            ...location("新建/目标"),
            source: { ...manifest(bytes), archive },
            readRange: () => Effect.die("Must preserve an existing directory"),
          })
          .pipe(Effect.flip);
        expect(conflict.reason).toBe("path");
        expect((yield* fs.readDirectory(root)).toSorted()).toEqual(["新建", "源 文件"]);
      }),
  );

  it.effect.each(["post-EOF padding", "global PAX headers"] as const)(
    "counts %s against the entire inflated TAR budget and rolls back on overflow",
    (kind) =>
      Effect.gen(function* () {
        const { fs, path, root, transfer, location } = yield* setup;
        const tar = yield* Stream.make(Tar.file("file", "ok")).pipe(
          Stream.pipeThroughChannel(Tar.encode()),
          Stream.mkUint8Array,
        );
        const globalHeader = new Pax({ comment: "fixture" }, true).encode();
        const inflated =
          kind === "post-EOF padding"
            ? Buffer.concat([tar, Buffer.alloc(256 * 1024)])
            : Buffer.concat([...Array.from({ length: 256 }, () => globalHeader), tar]);
        const bytes = NodeZlib.gzipSync(inflated);
        const receive = transfer.receive({
          ...location("tree"),
          source: { ...manifest(bytes), archive: "tar.gz" },
          readRange: () => Effect.succeed(response(bytes)),
        });
        const error = yield* receive.pipe(
          Effect.provideService(TransferArchive.MaxTarBytes, 128 * 1024),
          Effect.flip,
        );
        expect(error.reason).toBe("limit");
        expect(yield* fs.readDirectory(root)).toEqual([]);
        yield* receive.pipe(
          Effect.provideService(TransferArchive.MaxTarBytes, inflated.byteLength),
        );
        expect(yield* fs.readFileString(path.join(root, "tree", "file"))).toBe("ok");
      }),
  );

  it.effect(
    "discards the whole tree for traversal, links or duplicates in a verified archive",
    () =>
      Effect.gen(function* () {
        const { fs, root, transfer, location } = yield* setup;
        const refuse = Effect.fn("test.refuse")(function* (
          archive: "zip" | "tar.gz",
          bytes: Uint8Array,
        ) {
          const error = yield* transfer
            .receive({
              ...location("tree"),
              source: { ...manifest(bytes), archive },
              readRange: () => Effect.succeed(response(bytes)),
            })
            .pipe(Effect.flip);
          expect(["path", "archive", "integrity"]).toContain(error.reason);
          expect(yield* fs.readDirectory(root)).toEqual([]);
        });
        for (const entry of [
          Tar.file("../../escaped", "bad"),
          Tar.file("safe", "duplicate"),
          Tar.symlink("link", "../../outside"),
          Tar.hardlink("link", "safe"),
        ]) {
          const tar = yield* Stream.make(Tar.file("safe", "ok"), entry).pipe(
            Stream.pipeThroughChannel(Tar.encode()),
            Stream.mkUint8Array,
          );
          yield* refuse("tar.gz", NodeZlib.gzipSync(tar));
        }
        const zip = yield* Stream.make(
          Zip.file("safe", "ok"),
          Zip.file("../../escaped", "bad"),
        ).pipe(Stream.pipeThroughChannel(Zip.encode()), Stream.mkUint8Array);
        yield* refuse("zip", zip);
        const link = Buffer.from(
          yield* Stream.make(Zip.file("link", "../outside")).pipe(
            Stream.pipeThroughChannel(Zip.encode()),
            Stream.mkUint8Array,
          ),
        );
        const central = link.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
        expect(central).toBeGreaterThan(0);
        const corrupt = Buffer.from(link);
        corrupt.writeUInt32LE(0, central + 16);
        yield* refuse("zip", corrupt);
        link.writeUInt16LE(0o120777, central + 40);
        yield* refuse("zip", link);
      }),
  );

  it.effect("backs off exponentially between transient range retries", () =>
    Effect.gen(function* () {
      const { fs, path, root, location, transfer } = yield* setup;
      const bytes = Buffer.from("backoff");
      const attempted = yield* Queue.unbounded<number>();
      let attempts = 0;
      const fiber = yield* transfer
        .receive({
          ...location("retried.txt"),
          source: manifest(bytes),
          readRange: () =>
            Effect.gen(function* () {
              attempts += 1;
              yield* Queue.offer(attempted, attempts);
              return attempts < 3
                ? yield* new FileTransferError({ reason: "transport" })
                : response(bytes);
            }),
        })
        .pipe(
          Effect.provideService(
            FileTransfer.RangeRetrySchedule,
            FileTransfer.RangeRetrySchedule.defaultValue(),
          ),
          Effect.forkScoped,
        );
      expect(yield* Queue.take(attempted)).toBe(1);
      yield* TestClock.adjust("400 millis");
      expect(attempts).toBe(1);
      yield* TestClock.adjust("100 millis");
      expect(yield* Queue.take(attempted)).toBe(2);
      yield* TestClock.adjust("900 millis");
      expect(attempts).toBe(2);
      yield* TestClock.adjust("100 millis");
      expect(yield* Queue.take(attempted)).toBe(3);
      yield* Fiber.join(fiber);
      expect(attempts).toBe(3);
      expect(yield* fs.readFileString(path.join(root, "retried.txt"))).toBe("backoff");
    }),
  );

  it.effect("returns device and inode identity from prepare for files and archives", () =>
    Effect.gen(function* () {
      const { fs, path, root, location, transfer } = yield* setup;
      yield* fs.writeFileString(path.join(root, "single.txt"), "hello");
      const preparedFile = yield* transfer.prepare(location("single.txt"));
      expect(preparedFile.device).toMatch(/^\d+$/);
      expect(preparedFile.inode).toMatch(/^[1-9]\d*$/);

      yield* fs.makeDirectory(path.join(root, "dir"));
      yield* fs.writeFileString(path.join(root, "dir", "a.txt"), "inside");
      const preparedArchive = yield* transfer.prepare({ ...location("dir"), archive: "zip" });
      expect(preparedArchive.device).toMatch(/^\d+$/);
      expect(preparedArchive.inode).toMatch(/^[1-9]\d*$/);
    }),
  );

  it.effect("tolerates Windows realPath casing differences while packing directories", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-win-case-" });
      const folder = path.join(root, "folder");
      yield* fs.makeDirectory(path.join(folder, "sub"), { recursive: true });
      yield* fs.writeFileString(path.join(folder, "sub", "note.txt"), "ok");

      // Simulate Windows realpath.native returning different letter casing for directories.
      const caseDifferingFs = FileSystem.FileSystem.of({
        ...fs,
        realPath: (target) =>
          fs
            .realPath(target)
            .pipe(Effect.map((resolved) => resolved.replace(/\/folder(\/|$)/, "/Folder$1"))),
      });
      const archives = yield* TransferArchive.make.pipe(
        Effect.provideService(FileSystem.FileSystem, caseDifferingFs),
      );
      // On win32, casing differences are accepted when lstat confirms a real directory.
      yield* archives.inspect(folder).pipe(Effect.provideService(HostProcess.Platform, "win32"));
      // On POSIX, a realPath mismatch still fails as a symlink/redirection.
      const posixError = yield* archives
        .inspect(folder)
        .pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.flip);
      expect(posixError.reason).toBe("path");
    }),
  );
});
