import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { hasNonblankText } from "../shared/message-utils.js";
import { COMPLETE_STATUSES, type CompleteStatus } from "../shared/types.js";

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
    enum: COMPLETE_STATUSES,
    description:
      'Completion verdict: "favorable" when completed and meeting the task\'s criteria (delivering requested work qualifies when no judgment is asked); "unfavorable" when the evaluation finished with a negative verdict, such as a review returning gaps rather than a pass; "failed" when the task could not be finished or reported, or your own work remains partial or misses its requirements (finding defects does not qualify). Name the reason in outcome for unfavorable or failed.',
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
    'Call complete as your final action at the end of the attempt to report the outcome and status ("favorable", "unfavorable", or "failed").',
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
  'Your previous response stands as the result. Call `complete` now to report it. Judge `status` by the task alone: "favorable" if that response completes and meets the task\'s criteria, "unfavorable" if you finished evaluating and reached a negative verdict (such as gaps in a review), "failed" if you could not finish or report the work, or your own work remains partial or misses its requirements. Calling `complete` late never counts as a shortfall. Any other text gets discarded.';

const EMPTY_COMPLETE_REASON =
  "Your `complete` call had no result text. Write the full result as assistant text, then call `complete` again.";

/**
 * Reminds the model once when it ends with a text response but never calls
 * `complete`; a second omission fails the run in the parent. Cancels threshold
 * compaction after a successful `complete` call so `pi` sends no summary
 * request nobody reads.
 *
 * Uses `turn_end` because it continues the same agent run, while
 * `agent_before_settle` starts a separate one.
 */
function registerCompleteReminder(pi: ExtensionAPI): void {
  let hasResultText = false;
  let hasBlockedEmptyComplete = false;
  let isReminderSent = false;
  let isAwaitingReply = false;
  let hasCompleteSucceeded = false;

  pi.on("tool_call", ({ toolName }) => {
    if (toolName !== completeTool.name) return;
    if (hasResultText || hasBlockedEmptyComplete) return;
    hasBlockedEmptyComplete = true;
    return { block: true, reason: EMPTY_COMPLETE_REASON };
  });

  pi.on("turn_end", ({ entries, message, outcome, toolResults }) => {
    if (outcome !== "completed") return;
    isAwaitingReply = false;
    hasCompleteSucceeded ||= toolResults.some(
      (result) => result.toolName === completeTool.name && !result.isError,
    );
    if (hasCompleteSucceeded || isReminderSent || toolResults.length > 0)
      return;
    const hasText =
      message.role === "assistant" && hasNonblankText(message.content);
    if (!hasText) return;
    isReminderSent = true;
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

  // A threshold compaction after a successful `complete` would spend a
  // provider request on a summary nobody reads. Overflow recovery still needs
  // its compaction.
  pi.on("session_before_compact", ({ reason }) =>
    reason === "threshold" && hasCompleteSucceeded
      ? { cancel: true }
      : undefined,
  );

  // The parent reports the last assistant text as the result, so stray text in
  // the reply would replace the original response.
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return;
    hasResultText ||= hasNonblankText(message.content);
    if (!isAwaitingReply) return;
    const content = message.content.filter((part) => part.type !== "text");
    if (content.length === message.content.length) return;
    return { message: { ...message, content } };
  });
}

export default function (pi: ExtensionAPI) {
  pi.registerTool(completeTool);
  registerCompleteReminder(pi);
}
