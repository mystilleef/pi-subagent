import { isDeepStrictEqual } from "node:util";
import { type ChildFailure, NO_OUTPUT_TEXT } from "./types.js";
import {
  isFiniteNonnegative,
  isNonEmptyString,
  isPlainRecord,
  isSafePositiveInteger,
} from "./value-guards.js";

export const FAILED_TOOL_RESULT_PREFIX = "(failed)";

const MAX_CHILD_FAILURES = 3;

function toolResultText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const part of content) {
    if (!isPlainRecord(part)) continue;
    if (part["type"] !== "text") continue;
    const text = part["text"];
    if (typeof text === "string") texts.push(text);
  }
  return texts.join("\n");
}

function childFailureCause(content: unknown): string {
  const text = toolResultText(content).trim();
  const cause = (
    text.startsWith(FAILED_TOOL_RESULT_PREFIX)
      ? text.slice(FAILED_TOOL_RESULT_PREFIX.length)
      : text
  ).trim();
  return cause || NO_OUTPUT_TEXT;
}

function projectChildFailure(value: unknown): ChildFailure | undefined {
  if (!isPlainRecord(value)) return undefined;
  const { agent, exitCode, turns, cause } = value;
  if (
    !isNonEmptyString(agent) ||
    !isFiniteNonnegative(exitCode) ||
    !isFiniteNonnegative(turns) ||
    typeof cause !== "string"
  ) {
    return undefined;
  }
  const failure: ChildFailure = { agent, exitCode, turns, cause };
  const { instanceName, ordinal, stopReason, lastToolPreview, durationMs } =
    value;
  if (isNonEmptyString(instanceName)) failure.instanceName = instanceName;
  if (isSafePositiveInteger(ordinal)) failure.ordinal = ordinal;
  if (isNonEmptyString(stopReason)) failure.stopReason = stopReason;
  if (isNonEmptyString(lastToolPreview)) {
    failure.lastToolPreview = lastToolPreview;
  }
  if (isFiniteNonnegative(durationMs)) failure.durationMs = durationMs;
  return failure;
}

export function projectChildFailures(
  value: unknown,
): ChildFailure[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const failures = value
    .map(projectChildFailure)
    .filter((failure): failure is ChildFailure => failure !== undefined);
  return failures.length > 0 ? failures : undefined;
}

export function mergeChildFailures(
  existing: readonly ChildFailure[] | undefined,
  incoming: readonly ChildFailure[],
): ChildFailure[] {
  const merged = [...(existing ?? [])];
  for (const failure of incoming) {
    if (!isDeepStrictEqual(merged.at(-1), failure)) merged.push(failure);
  }
  return merged.slice(-MAX_CHILD_FAILURES);
}

function projectFailedChildResult(
  firstResult: Record<string, unknown>,
  content: unknown,
  ordinal: number | undefined,
): ChildFailure | undefined {
  const { agent, exitCode, usage, progress, stopReason } = firstResult;
  return projectChildFailure({
    agent,
    exitCode,
    turns: isPlainRecord(usage) ? usage["turns"] : undefined,
    cause: childFailureCause(content),
    instanceName: firstResult["instanceName"],
    ordinal,
    stopReason,
    lastToolPreview: isPlainRecord(progress)
      ? progress["lastToolPreview"]
      : undefined,
    durationMs: firstResult["durationMs"],
  });
}

export function extractChildFailuresFromNestedResult(
  firstResult: Record<string, unknown>,
  content: unknown,
  ordinal: number | undefined,
): ChildFailure[] | undefined {
  if (firstResult["verdict"] !== "failed") return undefined;
  const forwarded = projectChildFailures(firstResult["childFailures"]);
  if (forwarded) return forwarded;
  const direct = projectFailedChildResult(firstResult, content, ordinal);
  return direct ? [direct] : undefined;
}
