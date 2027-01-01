import { FileTransferInput, FileTransferResult } from "@t3tools/contracts/fileTransfer";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const FileTransferToolkit = Toolkit.make(
  Tool.make("t3_file_transfer", {
    description:
      "Transfer a file through a linked environment: pull from it or push to it. Use absolute sourcePath and destinationPath on their respective machines. Both caller and link need full-access. Destination must be inside a registered workspace. For a directory, set archive to tar.gz or zip and use a new destination directory. Streams ranges and verifies SHA-256 before atomic replacement. Both machines need current T3 Code; push needs a reachable T3 Connect or direct return address. An interrupted call may have completed: check the destination before repeating a push.",
    parameters: FileTransferInput,
    success: FileTransferResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService.ThreadManagementService,
    ],
  })
    .annotate(Tool.Destructive, true)
    .annotate(Tool.OpenWorld, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLinksOff),
);
