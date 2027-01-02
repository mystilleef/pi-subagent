import type { Message } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import type { CompleteStatus } from "../shared/types.js";
import { completeParams } from "./complete-extension.js";

export interface CompleteReport {
  outcome: string;
  status: CompleteStatus;
}

export const MISSING_COMPLETE_REASON =
  "Subagent ended without calling complete.";
export const AGENT_FAILED_PREFIX = "Agent failed: ";

export function formatAgentFailure(reason: string): string {
  return `${AGENT_FAILED_PREFIX}${reason}`;
}

export function getCompleteReport(source: unknown): CompleteReport | undefined {
  if (Value.Check(completeParams, source)) {
    return { outcome: source.outcome.trim(), status: source.status };
  }
  return undefined;
}

/**
 * Extracts the latest schema-valid completion report from complete tool call
 * arguments in messages.
 *
 * Prefers call arguments over tool result messages: `completeTool.execute`
 * returns `details.outcome` but omits the status available in call arguments.
 * Messages accumulate from `message_end` records across every run of the
 * child. Invalid calls—including missing or unknown status—never mask an
 * earlier valid call.
 */
export function getLatestOutcomeFromMessages(
  messages: Message[] | undefined,
): CompleteReport | undefined {
  if (!messages?.length) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (let j = msg.content.length - 1; j >= 0; j--) {
      const part = msg.content[j];
      if (part?.type !== "toolCall") continue;
      if (part.name !== "complete" || !part.id) continue;
      const report = getCompleteReport(part.arguments);
      if (report) return report;
    }
  }
  return undefined;
}
