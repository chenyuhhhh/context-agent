import { defineTool } from "@earendil-works/pi-coding-agent";
import type { RunSubmission } from "./results.js";
import { RunSubmissionSchema } from "./results.js";

export interface SubmissionCollector {
  readonly submission?: RunSubmission;
  readonly duplicateAttempts: number;
}

export function createRunSubmissionTool(onSubmitted?: (submission: RunSubmission) => void) {
  let submission: RunSubmission | undefined;
  let duplicateAttempts = 0;

  const tool = defineTool({
    name: "submit_run_result",
    label: "Submit Run Result",
    description:
      "Submit the final typed result for this run. Call exactly once, only when work is finished or blocked/failed. This ends the assignment.",
    parameters: RunSubmissionSchema,
    executionMode: "sequential",
    async execute(_toolCallId, params) {
      if (submission) {
        duplicateAttempts += 1;
        return {
          content: [{ type: "text" as const, text: "Run Result was already submitted; stop now." }],
          details: { accepted: false },
          isError: true,
        };
      }
      submission = structuredClone(params);
      onSubmitted?.(submission);
      return {
        content: [{ type: "text" as const, text: "Run Result accepted. Stop now without further text or tools." }],
        details: { accepted: true },
      };
    },
  });

  const collector: SubmissionCollector = {
    get submission() {
      return submission;
    },
    get duplicateAttempts() {
      return duplicateAttempts;
    },
  };
  return { tool, collector };
}
