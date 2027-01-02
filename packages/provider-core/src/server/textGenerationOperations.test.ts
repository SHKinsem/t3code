import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  CoordinatorSummaryOutput,
  decodeJsonReply,
  fromRunner,
} from "./textGenerationOperations.ts";
import { toJsonSchemaObject } from "./textGenerationUtils.ts";

const cleanupPromptSentBy = (options?: { readonly enforcesOutputSchema?: boolean }) => {
  let prompt = "";
  const textGeneration = fromRunner(
    "test",
    (request) => {
      prompt = request.prompt;
      return decodeJsonReply(request, "test", '{"transcription":"Hello world."}');
    },
    options,
  );
  return textGeneration
    .generateTranscriptionPostProcessing({
      cwd: "/",
      prompt: "Clean up the transcript.",
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
    })
    .pipe(
      Effect.map(() => prompt),
      Effect.runPromise,
    );
};

describe("generateTranscriptionPostProcessing", () => {
  it("asks prompt-only runners for the JSON reply they decode", async () => {
    expect(await cleanupPromptSentBy()).toContain(
      'Return only a JSON object with a single "transcription"',
    );
  });

  it("does not ask for JSON when the runner enforces the output schema", async () => {
    expect(await cleanupPromptSentBy({ enforcesOutputSchema: true })).toBe(
      "Clean up the transcript.",
    );
  });
});

describe("CoordinatorSummaryOutput", () => {
  it.effect(
    "decodes activeQueue, defaults missing activeQueue to [], and keeps it in strict JSON schema",
    () =>
      Effect.gen(function* () {
        const withQueue = yield* decodeJsonReply(
          { operation: "generateCoordinatorSummary", outputSchema: CoordinatorSummaryOutput },
          "test",
          JSON.stringify({
            summaryText: "Wave 1 running",
            activeQueue: ["Wave 1: #84 harness + #83 env code", "Next: #82 after #84"],
            openItems: [],
            keyDecisions: [],
            userPreferences: [],
            memoryCandidates: [],
          }),
        );
        expect(withQueue.activeQueue).toEqual([
          "Wave 1: #84 harness + #83 env code",
          "Next: #82 after #84",
        ]);

        const legacyWithoutQueue = yield* decodeJsonReply(
          { operation: "generateCoordinatorSummary", outputSchema: CoordinatorSummaryOutput },
          "test",
          JSON.stringify({
            summaryText: "Legacy reply",
            openItems: ["Pending item"],
            keyDecisions: [],
            userPreferences: [],
            memoryCandidates: [],
          }),
        );
        expect(legacyWithoutQueue.activeQueue).toEqual([]);

        const jsonSchema = toJsonSchemaObject(CoordinatorSummaryOutput) as {
          readonly required?: ReadonlyArray<string>;
          readonly properties?: Record<string, unknown>;
        };
        expect(jsonSchema.required).toContain("activeQueue");
        expect(jsonSchema.properties).toHaveProperty("activeQueue");
      }),
  );
});
