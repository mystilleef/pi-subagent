import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export type CompleteStatus = "success" | "failure";

export const completeParams = Type.Object({
  outcome: Type.String({
    description:
      "A short, single-sentence summary of the task outcome. Keep it concise, brief, and under 100 characters.",
    minLength: 1,
    pattern: "^[\\s\\S]*\\S[\\s\\S]*$",
  }),
  // Plain `enum`, not `anyOf` of literals: some providers drop or reject
  // `const`, and a call without a valid status fails the whole run.
  status: Type.Unsafe<CompleteStatus>({
    type: "string",
    enum: ["success", "failure"],
    description:
      'Completion status: "success" only when the task was accomplished completely with the intended outcome; "failure" for any shortfall, with outcome naming the reason.',
  }),
});

export const completeTool = defineTool({
  name: "complete",
  label: "Complete",
  description:
    "Complete the task and report the structured outcome and status. Call this as your final action.",
  promptSnippet:
    "Complete the task and report the structured outcome and status.",
  promptGuidelines: [
    "Call complete as your final action at the end of the attempt to report the outcome and status, whether the task succeeded or failed.",
  ],
  parameters: completeParams,
  async execute(_toolCallId, params) {
    return {
      content: [{ type: "text", text: params.outcome }],
      details: {
        outcome: params.outcome,
      },
      terminate: true,
    };
  },
});

export default function (pi: ExtensionAPI) {
  pi.registerTool(completeTool);
}
