import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as PeerFileTransfer from "../../../peer/PeerFileTransfer.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { FileTransferToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(
  FileTransferToolkit,
  Effect.gen(function* () {
    const transfers = yield* PeerFileTransfer.PeerFileTransfer;
    return {
      t3_file_transfer: McpToolAccess.writesEnvironment((input, check) =>
        // Recheck caller modes and liveness after wakeIfUnreachable/resolve returns.
        transfers.transfer(input, { afterResolve: check }).pipe(
          Effect.mapError((error) =>
            error._tag === "OrchestratorMcpFailure"
              ? error
              : new OrchestratorMcpFailure({
                  code:
                    error.reason === "access"
                      ? "capability_denied"
                      : error.reason === "path"
                        ? "invalid_request"
                        : "orchestration_error",
                  message: error.message,
                }),
          ),
        ),
      ),
    };
  }),
);
