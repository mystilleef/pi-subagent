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

// Judging the task alone matters: blaming the model for the missing call makes
// it report finished work as a failure.
const COMPLETE_REMINDER =
  'Your previous response stands as the result. Call `complete` now to report it. Judge `status` by the task alone: "success" if that response accomplishes the task, "failure" if it falls short. Calling `complete` late never counts as a shortfall. Any other text gets discarded.';

/**
 * Reminds the model once when it ends with a text response but never calls
 * `complete`; a second omission fails the run in the parent.
 *
 * Uses `turn_end` because it continues the same agent run. Continuing from
 * `agent_before_settle` starts a new run after `agent_end`, which triggers the
 * parent's graceful termination and drops the original response.
 */
function registerCompleteReminder(pi: ExtensionAPI): void {
  let isSettled = false;
  let isAwaitingReply = false;

  pi.on("turn_end", ({ entries, message, outcome, toolResults }) => {
    if (outcome !== "completed") return;
    isAwaitingReply = false;
    isSettled ||= toolResults.some(
      (result) => result.toolName === completeTool.name && !result.isError,
    );
    if (isSettled || toolResults.length > 0) return;
    const hasText =
      message.role === "assistant" &&
      message.content.some((part) => part.type === "text" && part.text.trim());
    if (!hasText) return;
    isSettled = true;
    isAwaitingReply = true;
    return {
      entries: [
        ...entries,
        {
          type: "custom_message",
          customType: "complete-reminder",
          content: COMPLETE_REMINDER,
          display: false,
        },
      ],
      continue: true,
    };
  });

  // The parent reports the last assistant text as the result, so stray text in
  // the reply would replace the original response.
  pi.on("message_end", ({ message }) => {
    if (!isAwaitingReply || message.role !== "assistant") return;
    const content = message.content.filter((part) => part.type !== "text");
    if (content.length === message.content.length) return;
    return { message: { ...message, content } };
  });
}

export default function (pi: ExtensionAPI) {
  pi.registerTool(completeTool);
  registerCompleteReminder(pi);
}
