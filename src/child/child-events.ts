import type {
  AgentSessionEvent,
  SessionHeader,
} from "@earendil-works/pi-coding-agent";
import { makeToolPreview } from "../output/normalize.js";
import { extractChildFailuresFromNestedResult } from "../shared/child-failure.js";
import {
  type ChildFailure,
  SUBAGENT_TOOL_NAME,
  type ToolActivity,
} from "../shared/types.js";
import { firstValidOrdinal, isPlainRecord } from "../shared/value-guards.js";

// Raw snapshot only; receivers validate it at ingest.
export function extractUsageTreeFromDetails(details: unknown): unknown {
  return isPlainRecord(details) ? details["usageTree"] : undefined;
}

function asSubagentToolResultMessage(
  message: unknown,
): Record<string, unknown> | undefined {
  if (!isPlainRecord(message)) return undefined;
  if (message["role"] !== "toolResult") return undefined;
  if (message["toolName"] !== SUBAGENT_TOOL_NAME) return undefined;
  return message;
}

export function extractUsageTreeFromToolResultMessage(
  message: unknown,
): unknown {
  const toolResult = asSubagentToolResultMessage(message);
  return toolResult
    ? extractUsageTreeFromDetails(toolResult["details"])
    : undefined;
}

function tryFirstResult(details: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(details)) return null;
  const results = details["results"];
  if (!Array.isArray(results)) return null;
  const nested = results[0];
  return isPlainRecord(nested) ? nested : null;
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

export function extractChildFailuresFromToolResultMessage(
  message: unknown,
): ChildFailure[] | undefined {
  const toolResult = asSubagentToolResultMessage(message);
  if (!toolResult) return undefined;
  const details = toolResult["details"];
  const firstResult = tryFirstResult(details);
  if (!firstResult) return undefined;
  return extractChildFailuresFromNestedResult(
    firstResult,
    toolResult["content"],
    extractNestedOrdinal(firstResult, details),
  );
}

function parseToolActivity(toolName: string, details: unknown): ToolActivity {
  const nestedRecord = tryFirstResult(details);
  const activity: ToolActivity = { toolName, inputSummary: toolName };
  const ordinal = extractNestedOrdinal(nestedRecord, details);
  if (ordinal !== undefined) activity.ordinal = ordinal;
  if (!nestedRecord) return activity;
  const isSubagent = toolName === SUBAGENT_TOOL_NAME;
  const agent =
    typeof nestedRecord["agent"] === "string" && nestedRecord["agent"];
  if (isSubagent && agent) {
    activity.inputSummary = makeToolPreview(toolName, nestedRecord);
  }
  if (
    typeof nestedRecord["instanceName"] === "string" &&
    nestedRecord["instanceName"]
  ) {
    activity.instanceName = nestedRecord["instanceName"];
  }
  const progress = nestedRecord["progress"];
  const child = isPlainRecord(progress)
    ? progress["activeToolActivity"]
    : undefined;
  if (isPlainRecord(child) && typeof child["toolName"] === "string") {
    activity.child = child as unknown as ToolActivity;
    // Subagent delegates inputSummary to its own agent name, not child
    if (
      !isSubagent &&
      typeof child["inputSummary"] === "string" &&
      child["inputSummary"]
    ) {
      activity.inputSummary = child["inputSummary"];
    }
  }
  return activity;
}

export const TOOL_EXECUTION_START_EVENT = "tool_execution_start" as const;
export const TOOL_EXECUTION_UPDATE_EVENT = "tool_execution_update" as const;
export const TOOL_EXECUTION_END_EVENT = "tool_execution_end" as const;

const KNOWN_TYPES = [
  "message_end",
  "agent_settled",
  TOOL_EXECUTION_START_EVENT,
  TOOL_EXECUTION_UPDATE_EVENT,
  TOOL_EXECUTION_END_EVENT,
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

type ToolExecutionUpdateEvent = AgentSessionEventOf<
  typeof TOOL_EXECUTION_UPDATE_EVENT
>;
type ToolExecutionEndEvent = AgentSessionEventOf<
  typeof TOOL_EXECUTION_END_EVENT
>;

/** Parent-derived tool activity and usage fields layered over the wire event. */
export type ChildKnownEvent =
  | AgentSessionEventOf<
      Exclude<
        KnownEventType,
        ToolExecutionUpdateEvent["type"] | ToolExecutionEndEvent["type"]
      >
    >
  | (ToolExecutionUpdateEvent & {
      toolActivity: ToolActivity;
      usageTree?: unknown;
    })
  | (ToolExecutionEndEvent & { usageTree?: unknown });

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
 * Replaces a wire record's own `usageTree` with the one its `subagent` details
 * carry, keeping untrusted fields out of the event.
 */
function layerUsageTree(
  record: Record<string, unknown>,
  details: unknown,
): Record<string, unknown> {
  const { usageTree: _untrusted, ...wire } = record;
  const usageTree =
    record["toolName"] === SUBAGENT_TOOL_NAME
      ? extractUsageTreeFromDetails(details)
      : undefined;
  return usageTree === undefined ? wire : { ...wire, usageTree };
}

/** Tool name and result details; undefined marks a malformed id, name, or payload. */
function readToolPayload(
  record: Record<string, unknown>,
  payload: unknown,
): { toolName: string; details: unknown } | undefined {
  const { toolCallId, toolName } = record;
  if (
    typeof toolCallId !== "string" ||
    typeof toolName !== "string" ||
    typeof payload !== "object" ||
    payload === null
  ) {
    return undefined;
  }
  const { details } = payload as { details?: unknown };
  return { toolName, details };
}

/** Types a known record; undefined marks one whose tool fields are malformed. */
function parseKnownEvent(
  type: KnownEventType,
  record: Record<string, unknown>,
): ChildKnownEvent | undefined {
  switch (type) {
    case TOOL_EXECUTION_START_EVENT:
      return typeof record["toolCallId"] === "string" &&
        typeof record["toolName"] === "string"
        ? (record as ChildKnownEvent)
        : undefined;
    case TOOL_EXECUTION_UPDATE_EVENT: {
      const tool = readToolPayload(record, record["partialResult"]);
      if (!tool) return undefined;
      return {
        ...(layerUsageTree(
          record,
          tool.details,
        ) as unknown as ToolExecutionUpdateEvent),
        toolActivity: parseToolActivity(tool.toolName, tool.details),
      };
    }
    case TOOL_EXECUTION_END_EVENT: {
      const tool = readToolPayload(record, record["result"]);
      if (!tool) return undefined;
      return layerUsageTree(
        record,
        tool.details,
      ) as unknown as ToolExecutionEndEvent;
    }
    default:
      return record as ChildKnownEvent;
  }
}

export function parseChildEventLine(line: string): ChildEventParseResult {
  if (!line.trim()) return { kind: "invalid", line };
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    /* malformed JSON lines are marked invalid for diagnostic reporting */
    return { kind: "invalid", line };
  }
  if (isPlainRecord(event) && isKnownEventType(event["type"])) {
    const known = parseKnownEvent(event["type"], event);
    return known ? { kind: "known", event: known } : { kind: "unknown", event };
  }
  if (isIgnoredRecord(event)) return { kind: "ignored" };
  return { kind: "unknown", event };
}
