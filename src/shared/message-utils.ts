/**
 * Message processing utilities for subagent results.
 * Handles assistant message extraction, error detection, and failure判定.
 */

import type { Message } from "@earendil-works/pi-ai";
import type { AccountingStatus, SingleResult } from "./types.js";
import { isPlainRecord } from "./usage-validation.js";

/** Tool call fields a child message must carry; `arguments` stays unchecked. */
interface ToolCallPart {
  type: "toolCall";
  id: string;
  name: string;
  arguments?: Record<string, unknown>;
}

export function isToolCallPart(part: unknown): part is ToolCallPart {
  if (!isPlainRecord(part)) return false;
  return (
    part["type"] === "toolCall" &&
    typeof part["id"] === "string" &&
    typeof part["name"] === "string"
  );
}

/** Well-formed tool calls of every assistant message, in call order. */
export function extractToolCallParts(
  messages: readonly Message[],
): ToolCallPart[] {
  return messages.flatMap((msg) => {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) return [];
    const parts: readonly unknown[] = msg.content;
    return parts.filter(isToolCallPart);
  });
}

export function findLastAssistantTextMessage(messages: Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (
      msg?.role === "assistant" &&
      Array.isArray(msg.content) &&
      msg.content.some(
        (c) =>
          c.type === "text" &&
          typeof c.text === "string" &&
          c.text.trim().length > 0,
      )
    ) {
      return i;
    }
  }
  return -1;
}

export function extractFinalOutputFromMessages(messages: Message[]): string {
  const lastAsstIdx = findLastAssistantTextMessage(messages);
  if (lastAsstIdx < 0) return "";
  const content = messages[lastAsstIdx]?.content;
  if (!Array.isArray(content)) return "";
  const lastText = content.findLast((p) => p.type === "text");
  return lastText?.type === "text" ? (lastText.text ?? "") : "";
}

export function detectMessageError(messages: Message[]): boolean {
  const lastAssistantIdx = findLastAssistantTextMessage(messages);
  const from = lastAssistantIdx >= 0 ? lastAssistantIdx + 1 : 0;
  for (let i = messages.length - 1; i >= from; i--) {
    const msg = messages[i];
    if (msg?.role === "toolResult" && msg.isError) return true;
  }
  return false;
}

export function hasSubagentFailed(result: SingleResult): boolean {
  if (result.outcome?.trim()) return false;
  return (
    result.exitCode !== 0 ||
    result.stopReason === "error" ||
    result.stopReason === "aborted" ||
    Boolean(result.errorMessage?.trim()) ||
    detectMessageError(result.messages ?? [])
  );
}

export function getResultTerminalStatus(
  result: SingleResult,
): Exclude<AccountingStatus, "running"> {
  if (result.verdict === "favorable") return "success";
  if (result.verdict === "unfavorable") return "unfavorable";
  if (result.verdict === "failed") return "error";
  if (result.stopReason === "aborted") return "cancelled";
  return hasSubagentFailed(result) ? "error" : "success";
}
