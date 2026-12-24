import type { Message } from "@earendil-works/pi-ai";
import { makeToolPreview, renderToolActivity } from "../progress/progress.js";
import { SENSITIVE_PATTERN } from "../progress/progress-format.js";
import { extractToolCallParts } from "../shared/message-utils.js";
import {
  type OnUpdateCallback,
  type StreamingProgress,
  SUBAGENT_TOOL_NAME,
  type SubagentDetails,
  type ToolActivity,
} from "../shared/types.js";
import { findLastAssistantTextMessage } from "../shared/utils.js";
import type { RuntimeResult } from "./result-builder.js";

/** Falls back to the bare tool name when the preview holds sensitive text. */
function makeSafeToolPreview(
  toolName: string,
  args: Record<string, unknown> | undefined,
): string {
  const preview = makeToolPreview(toolName, args);
  return SENSITIVE_PATTERN.test(preview) ? toolName : preview;
}

/** Assistant messages supply counts and historical previews, never call state. */
function deriveStreamingProgress(messages: Message[]): StreamingProgress {
  const toolCalls = extractToolCallParts(messages).map((part) => ({
    id: part.id,
    preview: makeSafeToolPreview(part.name, part.arguments),
  }));
  return { toolCalls, lastToolPreview: toolCalls.at(-1)?.preview };
}

/** One open direct-child call, including its original safe start preview. */
interface OpenToolCall {
  preview: string;
  activity: ToolActivity;
}

/** One reader's open calls, plus the ended tool shown while none runs. */
interface CallTimeline {
  readonly openCalls: Map<string, OpenToolCall>;
  lastEnded?: ToolActivity | undefined;
}

type ToolCallUpdate =
  | {
      kind: "start";
      toolCallId: string;
      toolName: string;
      args?: Record<string, unknown> | undefined;
    }
  | { kind: "update"; toolCallId: string; toolActivity: ToolActivity }
  | { kind: "end"; toolCallId: string };

function startToolCall(
  openCalls: Map<string, OpenToolCall>,
  update: Extract<ToolCallUpdate, { kind: "start" }>,
): void {
  const preview = makeSafeToolPreview(update.toolName, update.args);
  // Reused ids represent a new start, so they take the newest insertion slot.
  openCalls.delete(update.toolCallId);
  openCalls.set(update.toolCallId, {
    preview,
    activity: { toolName: update.toolName, inputSummary: preview },
  });
}

/** Refresh only an open call; updates for unknown or closed ids do not open it. */
function updateToolCall(
  openCalls: Map<string, OpenToolCall>,
  update: Extract<ToolCallUpdate, { kind: "update" }>,
): void {
  const call = openCalls.get(update.toolCallId);
  if (!call) return;
  const { toolName, inputSummary } = update.toolActivity;
  call.activity = {
    ...update.toolActivity,
    inputSummary:
      inputSummary && inputSummary !== toolName ? inputSummary : call.preview,
  };
}

/**
 * Most tools end too fast to read, so the ended call's start preview stays
 * shown until another call opens. A delegation leaves nothing behind, keeping
 * a finished agent from looking active.
 */
function endToolCall(
  timeline: CallTimeline,
  { toolCallId }: Extract<ToolCallUpdate, { kind: "end" }>,
): void {
  const call = timeline.openCalls.get(toolCallId);
  if (!call) return;
  timeline.openCalls.delete(toolCallId);
  const { toolName } = call.activity;
  timeline.lastEnded =
    toolName === SUBAGENT_TOOL_NAME
      ? undefined
      : { toolName, inputSummary: call.preview };
}

function applyToolCallUpdate(
  timeline: CallTimeline,
  update: ToolCallUpdate,
): void {
  if (update.kind === "start") startToolCall(timeline.openCalls, update);
  else if (update.kind === "update") updateToolCall(timeline.openCalls, update);
  else endToolCall(timeline, update);
}

/** Oldest delegated call, then oldest other call, then the last ended tool. */
function selectActivity({
  openCalls,
  lastEnded,
}: CallTimeline): ToolActivity | undefined {
  let earliestOther: ToolActivity | undefined;
  for (const { activity } of openCalls.values()) {
    if (activity.toolName === SUBAGENT_TOOL_NAME) return activity;
    earliestOther ??= activity;
  }
  return earliestOther ?? lastEnded;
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
  // Each reader owns its call timeline; parallel readers never share focus.
  const timeline: CallTimeline = { openCalls: new Map() };
  return (update) => {
    if (update) applyToolCallUpdate(timeline, update);
    const msgs = result.messages;
    const anchorIdx = findLastAssistantTextMessage(msgs);
    const recentMessages =
      anchorIdx >= 0 ? msgs.slice(anchorIdx) : msgs.slice(-5);
    const activeToolActivity = selectActivity(timeline);
    const activityText = renderToolActivity(activeToolActivity);
    result.progress = {
      ...deriveStreamingProgress(msgs),
      activeToolActivity,
      activityText,
    };
    onUpdate?.({
      content: [{ type: "text", text: activityText ?? "(running...)" }],
      details: makeDetails([result], {
        includeMessages: true,
        recentMessages,
      }),
    });
  };
}
