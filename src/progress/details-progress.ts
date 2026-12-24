/**
 * Reads tool calls and current activity from subagent details payloads,
 * without touching the progress store.
 */

import { normalizeAndTruncate } from "../output/normalize.js";
import { extractToolCallParts } from "../shared/message-utils.js";
import type {
  StreamingProgress,
  SubagentDetails,
  ToolActivity,
} from "../shared/types.js";
import { isPlainRecord } from "../shared/usage-validation.js";

export interface DetailsProgress {
  activityText?: string;
  activeToolActivity?: ToolActivity;
  newToolCallIds: string[];
}

function trackNewToolCall(
  id: string,
  seenToolCallIds: Set<string>,
  state: DetailsProgress,
): void {
  if (seenToolCallIds.has(id)) return;
  seenToolCallIds.add(id);
  state.newToolCallIds.push(id);
}

function extractProgressFromExistingProgress(
  progress: StreamingProgress,
  seenToolCallIds: Set<string>,
  state: DetailsProgress,
): void {
  if (
    typeof progress.activityText === "string" &&
    progress.activityText.trim()
  ) {
    state.activityText = normalizeAndTruncate(progress.activityText);
  }
  if (progress.activeToolActivity) {
    state.activeToolActivity = progress.activeToolActivity;
  }
  for (const toolCall of progress.toolCalls) {
    if (isDerivedToolCall(toolCall)) {
      trackNewToolCall(toolCall.id, seenToolCallIds, state);
    }
  }
}

export function extractProgressFromDetails(
  details: SubagentDetails,
  seenToolCallIds: Set<string>,
): DetailsProgress {
  const state: DetailsProgress = { newToolCallIds: [] };
  const results = Array.isArray(details.results) ? details.results : [];
  for (const result of results) {
    if (result.progress) {
      extractProgressFromExistingProgress(
        result.progress,
        seenToolCallIds,
        state,
      );
      continue;
    }
    const messages = Array.isArray(result.messages) ? result.messages : [];
    for (const { id } of extractToolCallParts(messages)) {
      trackNewToolCall(id, seenToolCallIds, state);
    }
  }
  return state;
}

function isDerivedToolCall(part: unknown): part is {
  id: string;
  preview: string;
} {
  if (!isPlainRecord(part)) return false;
  return typeof part["id"] === "string" && typeof part["preview"] === "string";
}
