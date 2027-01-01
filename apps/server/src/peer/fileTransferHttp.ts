import { FileTransferReceiveInput, FileTransferSourceInput } from "@t3tools/contracts/fileTransfer";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { assetFileResponse } from "../http.ts";
import * as PeerFileTransfer from "./PeerFileTransfer.ts";

const PREFIX = "/api/peer-link/file-transfer";
const decodeSource = Schema.decodeUnknownEffect(FileTransferSourceInput);
const decodeReceive = Schema.decodeUnknownEffect(FileTransferReceiveInput);
const decodeRelease = Schema.decodeUnknownEffect(
  Schema.Struct({ id: Schema.String.check(Schema.isUUID()) }),
);
const noStore = { "cache-control": "no-store" };
const failure = (status: number, message: string, reason?: string) =>
  HttpServerResponse.jsonUnsafe(
    { message, ...(reason ? { reason } : {}) },
    { status, headers: noStore },
  );

export const layer = Layer.mergeAll(
  HttpRouter.add(
    "POST",
    `${PREFIX}/:operation`,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.headers.origin !== undefined)
        return failure(403, "File transfer does not accept browser requests.");
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const caller = yield* auth.authenticateMcpClient(request);
      if (
        !caller.peerLink ||
        caller.access !== "full-access" ||
        (request.headers["t3-mode-limit"] !== undefined &&
          request.headers["t3-mode-limit"] !== "full-access/default")
      ) {
        return failure(403, "File transfer requires a full-access peer link and caller.");
      }
      const transfers = yield* PeerFileTransfer.PeerFileTransfer;
      const grant = { access: caller.access, owner: caller.sessionId };
      const operation = request.url.split("?")[0]?.slice(`${PREFIX}/`.length);
      const body = yield* request.json;
      switch (operation) {
        case "prepare":
          return HttpServerResponse.jsonUnsafe(
            yield* transfers.prepare(yield* decodeSource(body), grant),
            { headers: noStore },
          );
        case "receive":
          return HttpServerResponse.jsonUnsafe(
            yield* transfers.receive(yield* decodeReceive(body), grant),
            { headers: noStore },
          );
        case "release": {
          const { id } = yield* decodeRelease(body);
          yield* transfers.release(id, caller.sessionId);
          return HttpServerResponse.jsonUnsafe({}, { headers: noStore });
        }
        default:
          return failure(404, "Unknown file transfer operation. Update both environments.");
      }
    }).pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(16)),
      Effect.catchTags({
        FileTransferError: (error) =>
          Effect.succeed(
            failure(error.reason === "access" ? 403 : 400, error.message, error.reason),
          ),
        SchemaError: () => Effect.succeed(failure(400, "Invalid file transfer request.")),
        HttpServerError: () =>
          Effect.succeed(failure(400, "Could not read file transfer request.")),
      }),
      Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, () =>
        Effect.succeed(failure(401, "A linked environment session is required.")),
      ),
      Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, () =>
        Effect.succeed(failure(500, "Could not check file transfer session.")),
      ),
    ),
  ),
  HttpRouter.add(
    "GET",
    `${PREFIX}/download/:id`,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const parts = request.url.split("?")[0]?.split("/") ?? [];
      const transfers = yield* PeerFileTransfer.PeerFileTransfer;
      const token = new URL(request.url, "http://local.invalid").searchParams.get("token") ?? "";
      const file = yield* transfers.download(parts[5] ?? "", token);
      return HttpServerResponse.setHeaders(
        yield* assetFileResponse({ path: file, download: true }, request.headers.range),
        { ...noStore, "referrer-policy": "no-referrer" },
      );
    }).pipe(
      Effect.catchTags({
        FileTransferError: () =>
          Effect.succeed(failure(404, "File transfer download expired or is invalid.")),
      }),
    ),
  ),
);
