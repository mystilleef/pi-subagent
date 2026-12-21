import type { Message } from "@earendil-works/pi-ai";
import { makeToolPreview, renderToolActivity } from "../progress/progress.js";
import { SENSITIVE_PATTERN } from "../progress/progress-format.js";
import { isToolCallPart } from "../progress/progress-state.js";
import type {
  OnUpdateCallback,
  StreamingProgress,
  SubagentDetails,
  ToolActivity,
} from "../shared/types.js";
import { findLastAssistantTextMessage } from "../shared/utils.js";
import type { RuntimeResult } from "./result-builder.js";

function findRecentMessagesAnchor(messages: Message[]): number {
  return findLastAssistantTextMessage(messages);
}

function sanitizeProgressPreview(preview: string, toolName: string): string {
  return SENSITIVE_PATTERN.test(preview) ? toolName : preview;
}

function deriveStreamingProgress(messages: Message[]): StreamingProgress {
  const toolCalls: { id: string; preview: string }[] = [];
  let lastToolPreview: string | undefined;
  let activeToolActivity: ToolActivity | undefined;
  for (const msg of messages) {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (!isToolCallPart(part)) continue;
      const preview = sanitizeProgressPreview(
        makeToolPreview(part.name, part.arguments),
        part.name,
      );
      toolCalls.push({ id: part.id, preview });
      lastToolPreview = preview;
      activeToolActivity = { toolName: part.name, inputSummary: preview };
    }
  }
  const activityText = renderToolActivity(activeToolActivity);
  return {
    activeToolActivity,
    activityText,
    toolCalls,
    lastToolPreview,
  };
}

/** Activity parsed from one tool update, tied to the call it reports on. */
interface ToolCallUpdate {
  toolCallId: string;
  toolActivity: ToolActivity;
}

/**
 * Show the updated call as the active one. Many updates name just the tool, so
 * the call's own preview fills in. The id finds that call, since parallel calls
 * interleave their updates; the last match wins because some providers reuse
 * ids across turns.
 */
function applyToolCallUpdate(
  progress: StreamingProgress,
  { toolCallId, toolActivity }: ToolCallUpdate,
): void {
  const { toolName, inputSummary } = toolActivity;
  const callPreview = progress.toolCalls.findLast(
    (call) => call.id === toolCallId,
  )?.preview;
  const hasOwnSummary = inputSummary && inputSummary !== toolName;
  progress.activeToolActivity = {
    ...toolActivity,
    inputSummary: hasOwnSummary ? inputSummary : (callPreview ?? inputSummary),
  };
  const renderedActivity = renderToolActivity(progress.activeToolActivity);
  if (renderedActivity !== undefined) progress.activityText = renderedActivity;
  else delete progress.activityText;
}

export type EmitUpdateFn = (update?: ToolCallUpdate) => void;

export function makeEmitUpdate(
  result: RuntimeResult,
  onUpdate: OnUpdateCallback | undefined,
  makeDetails: (
    results: RuntimeResult[],
    options?: { includeMessages?: boolean; recentMessages?: Message[] },
  ) => SubagentDetails,
): EmitUpdateFn {
  return (update) => {
    const msgs = result.messages;
    const anchorIdx = findRecentMessagesAnchor(msgs);
    const recentMessages =
      anchorIdx >= 0 ? msgs.slice(anchorIdx) : msgs.slice(-5);
    const progress = deriveStreamingProgress(msgs);
    if (update) applyToolCallUpdate(progress, update);
    result.progress = progress;
    onUpdate?.({
      content: [
        { type: "text", text: progress.activityText ?? "(running...)" },
      ],
      details: makeDetails([result], {
        includeMessages: true,
        recentMessages,
      }),
    });
  };
}
