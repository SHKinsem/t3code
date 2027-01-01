import {
  FileTransferCancelInput,
  FileTransferReceiveInput,
  FileTransferSourceInput,
} from "@t3tools/contracts/fileTransfer";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { openMediaFile } from "../assets/MediaFile.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { assetFileResponse } from "../http.ts";
import { PEER_FILE_TRANSFER_HTTP_PREFIX } from "../httpCors.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { requestUrl } from "../requestUrl.ts";
import * as PeerFileTransfer from "./PeerFileTransfer.ts";

const PREFIX = PEER_FILE_TRANSFER_HTTP_PREFIX;
const decodeSource = Schema.decodeUnknownEffect(FileTransferSourceInput);
const decodeReceive = Schema.decodeUnknownEffect(FileTransferReceiveInput);
const decodeRelease = Schema.decodeUnknownEffect(
  Schema.Struct({ id: Schema.String.check(Schema.isUUID()) }),
);
const decodeCancel = Schema.decodeUnknownEffect(FileTransferCancelInput);
const decodeTransferId = Schema.decodeUnknownEffect(Schema.String.check(Schema.isUUID()));
const noStore = { "cache-control": "no-store" };
const failure = (
  status: number,
  message: string,
  reason?: string,
  extraHeaders?: Record<string, string>,
) =>
  HttpServerResponse.jsonUnsafe(
    { message, ...(reason ? { reason } : {}) },
    { status, headers: { ...noStore, ...extraHeaders } },
  );

const linkExpiryHeaders = (linkExpiresAt: DateTime.Utc | undefined): Record<string, string> =>
  linkExpiresAt === undefined
    ? {}
    : { [McpInvocationContext.LINK_EXPIRES_AT_HEADER]: DateTime.formatIso(linkExpiresAt) };

const isNotFoundCause = (cause: unknown) =>
  Predicate.isObject(cause) && Predicate.hasProperty(cause, "code") && cause.code === "ENOENT";

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const transfers = yield* PeerFileTransfer.PeerFileTransfer;
    return Layer.mergeAll(
      HttpRouter.add(
        "POST",
        `${PREFIX}/:operation`,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.headers.origin !== undefined) {
            return failure(403, "File transfer does not accept browser requests.");
          }
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const caller = yield* auth.authenticateMcpClient(request);
          const expiryHeaders = linkExpiryHeaders(caller.linkExpiresAt);
          if (
            !caller.peerLink ||
            caller.access !== "full-access" ||
            (request.headers["t3-mode-limit"] !== undefined &&
              request.headers["t3-mode-limit"] !== "full-access/default")
          ) {
            return failure(
              403,
              "File transfer requires a full-access peer link and caller.",
              undefined,
              expiryHeaders,
            );
          }
          const requireHttps = Option.exists(
            requestUrl(request),
            (url) => url.protocol === "https:",
          );
          const grant: PeerFileTransfer.Grant = {
            access: caller.access,
            owner: caller.sessionId,
            requireHttps,
          };
          const operation = request.url.split("?")[0]?.slice(`${PREFIX}/`.length);
          const body = yield* request.json;
          const headers = { ...noStore, ...expiryHeaders };
          return yield* Effect.gen(function* () {
            switch (operation) {
              case "prepare":
                return HttpServerResponse.jsonUnsafe(
                  yield* transfers.startPrepare(yield* decodeSource(body), grant),
                  { status: 202, headers },
                );
              case "receive":
                return HttpServerResponse.jsonUnsafe(
                  yield* transfers.startReceive(yield* decodeReceive(body), grant),
                  { status: 202, headers },
                );
              case "release": {
                const { id } = yield* decodeRelease(body);
                yield* transfers.release(id, caller.sessionId);
                return HttpServerResponse.jsonUnsafe({}, { headers });
              }
              case "cancel": {
                const { transferId } = yield* decodeCancel(body);
                yield* transfers.cancelJob(transferId, caller.sessionId);
                return HttpServerResponse.jsonUnsafe({}, { headers });
              }
              default:
                return failure(
                  404,
                  "Unknown file transfer operation. Update both environments.",
                  undefined,
                  expiryHeaders,
                );
            }
          }).pipe(
            Effect.catchTags({
              FileTransferError: (error) =>
                Effect.succeed(
                  failure(
                    error.reason === "access" ? 403 : 400,
                    error.message,
                    error.reason,
                    expiryHeaders,
                  ),
                ),
              SchemaError: () =>
                Effect.succeed(
                  failure(400, "Invalid file transfer request.", undefined, expiryHeaders),
                ),
            }),
          );
        }).pipe(
          Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(16)),
          Effect.catchTags({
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
        `${PREFIX}/status/:transferId`,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.headers.origin !== undefined) {
            return failure(403, "File transfer does not accept browser requests.");
          }
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const caller = yield* auth.authenticateMcpClient(request);
          const expiryHeaders = linkExpiryHeaders(caller.linkExpiresAt);
          if (
            !caller.peerLink ||
            caller.access !== "full-access" ||
            (request.headers["t3-mode-limit"] !== undefined &&
              request.headers["t3-mode-limit"] !== "full-access/default")
          ) {
            return failure(
              403,
              "File transfer requires a full-access peer link and caller.",
              undefined,
              expiryHeaders,
            );
          }
          const rawId = request.url.split("?")[0]?.slice(`${PREFIX}/status/`.length) ?? "";
          return yield* Effect.gen(function* () {
            const transferId = yield* decodeTransferId(rawId);
            const status = yield* transfers.jobStatus(transferId, caller.sessionId);
            return HttpServerResponse.jsonUnsafe(status, {
              headers: { ...noStore, ...expiryHeaders },
            });
          }).pipe(
            Effect.catchTags({
              FileTransferError: (error) =>
                Effect.succeed(
                  failure(
                    error.reason === "access" ? 403 : 404,
                    error.message,
                    error.reason,
                    expiryHeaders,
                  ),
                ),
              SchemaError: () =>
                Effect.succeed(
                  failure(400, "Invalid file transfer status id.", undefined, expiryHeaders),
                ),
            }),
          );
        }).pipe(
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
          const token =
            new URL(request.url, "http://local.invalid").searchParams.get("token") ?? "";
          // Acquired before openMediaFile so LIFO closes the file descriptor before release removes temp dirs.
          const target = yield* transfers.download(parts[5] ?? "", token);
          const opened = yield* openMediaFile(target.path, {
            device: target.device,
            inode: target.inode,
          });
          if (opened === null) {
            return failure(410, "File transfer source changed or is no longer available.");
          }
          return HttpServerResponse.setHeaders(
            yield* assetFileResponse(
              { path: target.path, file: opened, download: true },
              request.headers.range,
            ),
            { ...noStore, "referrer-policy": "no-referrer" },
          );
        }).pipe(
          Effect.catchTags({
            FileTransferError: () =>
              Effect.succeed(failure(404, "File transfer download expired or is invalid.")),
            MediaFileOpenError: (error) =>
              Effect.succeed(
                failure(
                  isNotFoundCause(error.cause) ? 404 : 410,
                  "File transfer source changed or is no longer available.",
                ),
              ),
            MediaFileStatError: () =>
              Effect.succeed(
                failure(410, "File transfer source changed or is no longer available."),
              ),
            PlatformError: (error) =>
              Effect.succeed(
                failure(
                  error.reason._tag === "NotFound" ? 404 : 410,
                  "File transfer source changed or is no longer available.",
                ),
              ),
          }),
        ),
      ),
    );
  }),
);
