import type {
  AgentSessionEvent,
  SessionHeader,
} from "@earendil-works/pi-coding-agent";
import { makeToolPreview } from "../output/normalize.js";
import type { ToolActivity } from "../shared/types.js";
import {
  firstValidOrdinal,
  isPlainRecord,
} from "../shared/usage-validation.js";

// Raw snapshot only; receivers validate it at ingest.
export function extractUsageTreeFromDetails(details: unknown): unknown {
  return isPlainRecord(details) ? details["usageTree"] : undefined;
}

export function extractUsageTreeFromToolResultMessage(
  message: unknown,
): unknown {
  if (!isPlainRecord(message)) return undefined;
  if (message["role"] !== "toolResult") return undefined;
  if (message["toolName"] !== "subagent") return undefined;
  return extractUsageTreeFromDetails(message["details"]);
}

function tryFirstResult(details: unknown): Record<string, unknown> | null {
  try {
    if (!isPlainRecord(details)) return null;
    const results = details["results"];
    if (!Array.isArray(results) || results.length === 0) return null;
    const nested = results[0];
    return isPlainRecord(nested) ? nested : null;
  } catch {
    /* malformed details structure returns null to use fallback preview */
    return null;
  }
}

function extractNestedOrdinal(
  nestedRecord: Record<string, unknown> | null,
  details: unknown,
): number | undefined {
  const tree = extractUsageTreeFromDetails(details);
  return firstValidOrdinal(
    nestedRecord?.["ordinal"],
    isPlainRecord(tree) ? tree["ordinal"] : undefined,
  );
}

function parseToolActivity(
  toolName: string,
  partialResult: { content?: unknown; details?: unknown },
): ToolActivity {
  const nestedRecord = tryFirstResult(partialResult.details);
  const activity: ToolActivity = { toolName, inputSummary: toolName };
  const ordinal = extractNestedOrdinal(nestedRecord, partialResult.details);
  if (ordinal !== undefined) activity.ordinal = ordinal;
  if (!nestedRecord) return activity;
  const isSubagent = toolName === "subagent";
  const agent =
    typeof nestedRecord["agent"] === "string" && nestedRecord["agent"];
  if (isSubagent && agent) {
    activity.inputSummary = makeToolPreview(toolName, nestedRecord);
  }
  if (
    typeof nestedRecord["instanceName"] === "string" &&
    nestedRecord["instanceName"]
  ) {
    activity.instanceName = nestedRecord["instanceName"] as string;
  }
  const progress = nestedRecord["progress"];
  if (typeof progress === "object" && progress !== null) {
    const activeToolActivity = (progress as Record<string, unknown>)[
      "activeToolActivity"
    ];
    if (
      typeof activeToolActivity === "object" &&
      activeToolActivity !== null &&
      typeof (activeToolActivity as Record<string, unknown>)["toolName"] ===
        "string"
    ) {
      const childActivity = activeToolActivity as ToolActivity;
      activity.child = childActivity;
      // Subagent delegates inputSummary to its own agent name, not child
      if (
        !isSubagent &&
        typeof childActivity.inputSummary === "string" &&
        childActivity.inputSummary
      ) {
        activity.inputSummary = childActivity.inputSummary;
      }
    }
  }
  return activity;
}

export const TOOL_EXECUTION_UPDATE_EVENT = "tool_execution_update" as const;

const KNOWN_TYPES = [
  "message_end",
  "agent_settled",
  TOOL_EXECUTION_UPDATE_EVENT,
] as const satisfies readonly AgentSessionEvent["type"][];

type KnownEventType = (typeof KNOWN_TYPES)[number];

const KNOWN_TYPE_SET: ReadonlySet<string> = new Set(KNOWN_TYPES);

/** Every record type pi writes to `stdout` in JSON mode. */
type PiRecordType = AgentSessionEvent["type"] | SessionHeader["type"];

/**
 * Record types pi defines and the parent skips. The type demands an entry for
 * each one, so a pi release adding or renaming events fails type-checking
 * instead of reaching debug output as unknown.
 */
const IGNORED_TYPES: Readonly<
  Record<Exclude<PiRecordType, KnownEventType>, true>
> = {
  agent_end: true,
  agent_start: true,
  auto_retry_end: true,
  auto_retry_start: true,
  bash_execution_update: true,
  compaction_end: true,
  compaction_start: true,
  entry_appended: true,
  message_start: true,
  message_update: true,
  queue_update: true,
  session: true,
  session_info_changed: true,
  summarization_retry_attempt_start: true,
  summarization_retry_finished: true,
  summarization_retry_scheduled: true,
  thinking_level_changed: true,
  tool_execution_end: true,
  tool_execution_start: true,
  turn_end: true,
  turn_start: true,
};

/**
 * Selects each member of pi's session event union whose name matches `T`.
 * `T` carries one name or a union of names.
 */
type AgentSessionEventOf<T extends AgentSessionEvent["type"]> = Extract<
  AgentSessionEvent,
  { type: T }
>;

/** Wire fields of consumed pi session events, selected from pi's union. */
type WireChildKnownEvent = AgentSessionEventOf<KnownEventType>;

type ToolExecutionUpdateEvent = AgentSessionEventOf<
  typeof TOOL_EXECUTION_UPDATE_EVENT
>;

/** Parent-derived tool activity and usage fields layered over the wire event. */
export type ChildKnownEvent =
  | Exclude<WireChildKnownEvent, { type: typeof TOOL_EXECUTION_UPDATE_EVENT }>
  | (ToolExecutionUpdateEvent & {
      toolActivity: ToolActivity;
      usageTree?: unknown;
    });

export type ChildEventParseResult =
  | { kind: "known"; event: ChildKnownEvent }
  | { kind: "ignored" }
  | { kind: "unknown"; event: unknown }
  | { kind: "invalid"; line: string };

function isKnownEventType(value: unknown): value is KnownEventType {
  return typeof value === "string" && KNOWN_TYPE_SET.has(value);
}

function isIgnoredRecord(record: unknown): boolean {
  if (!isPlainRecord(record)) return false;
  const type = record["type"];
  return typeof type === "string" && Object.hasOwn(IGNORED_TYPES, type);
}

/**
 * Layers parent-derived tool activity and detail-derived usage over a wire
 * `tool_execution_update`. The wire's own `usageTree` never survives—only the
 * detail-derived one does, keeping untrusted fields out of the event.
 */
function parseToolExecutionUpdate(
  record: Record<string, unknown>,
): ChildEventParseResult {
  if (
    typeof record["toolName"] !== "string" ||
    typeof record["partialResult"] !== "object" ||
    record["partialResult"] === null
  ) {
    return { kind: "unknown", event: record };
  }
  const partialResult = record["partialResult"] as {
    content?: unknown;
    details?: unknown;
  };
  const toolName = record["toolName"];
  const wire: Record<string, unknown> = { ...record };
  delete wire["usageTree"];
  const usageTree =
    toolName === "subagent"
      ? extractUsageTreeFromDetails(partialResult.details)
      : undefined;
  const parsedUpdate: ChildKnownEvent = {
    ...(wire as unknown as ToolExecutionUpdateEvent),
    toolActivity: parseToolActivity(toolName, partialResult),
    ...(usageTree !== undefined ? { usageTree } : {}),
  };
  return { kind: "known", event: parsedUpdate };
}

export function parseChildEventLine(line: string): ChildEventParseResult {
  if (typeof line !== "string" || !line.trim())
    return { kind: "invalid", line };
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    /* malformed JSON lines are marked invalid for diagnostic reporting */
    return { kind: "invalid", line };
  }
  if (
    isPlainRecord(event) &&
    "type" in event &&
    isKnownEventType(event["type"])
  ) {
    const record = event;
    if (record["type"] === TOOL_EXECUTION_UPDATE_EVENT) {
      return parseToolExecutionUpdate(record);
    }
    return { kind: "known", event: event as ChildKnownEvent };
  }
  if (isIgnoredRecord(event)) return { kind: "ignored" };
  return { kind: "unknown", event };
}
