import { describe, expect, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
import {
  getCompleteReport,
  getLatestOutcomeFromMessages,
} from "../src/child/complete-outcome.js";

function msg(partial: Record<string, unknown>): Message {
  return partial as unknown as Message;
}

function assistant(content: unknown): Message {
  return msg({ role: "assistant", content });
}

function toolResult(overrides: Record<string, unknown>): Message {
  return msg({ role: "toolResult", ...overrides });
}

function completeCall(
  id: string | undefined,
  args: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: "toolCall",
    ...(id === undefined ? {} : { id }),
    name: "complete",
    arguments: args,
  };
}

describe("getCompleteReport", () => {
  test.each([
    {
      name: "returns trimmed outcome and status for valid success",
      source: { outcome: "  shipped fix  ", status: "success" },
      expected: { outcome: "shipped fix", status: "success" },
    },
    {
      name: "returns trimmed outcome and status for valid failure",
      source: { outcome: "missing spec", status: "failure" },
      expected: { outcome: "missing spec", status: "failure" },
    },
  ])("$name", (row) => {
    expect(getCompleteReport(row.source)).toEqual(row.expected);
  });

  test.each([
    ["null", null],
    ["undefined", undefined],
    ["string", "string"],
    ["number", 42],
    ["boolean", true],
    ["array", []],
    ["missing outcome", { status: "success" }],
    ["missing status", { outcome: "Valid" }],
    ["unknown status", { outcome: "Valid", status: "partial" }],
    ["uppercase status", { outcome: "Valid", status: "SUCCESS" }],
    ["non-string outcome", { outcome: 123, status: "success" }],
    ["null outcome", { outcome: null, status: "success" }],
    ["empty outcome", { outcome: "", status: "success" }],
    ["whitespace outcome", { outcome: "   ", status: "success" }],
    ["multiline whitespace outcome", { outcome: "\t\r\n", status: "failure" }],
    ["non-string status", { outcome: "Valid", status: 1 }],
  ])("returns undefined for %s", (_name, source) => {
    expect(getCompleteReport(source)).toBeUndefined();
  });
});

describe("getLatestOutcomeFromMessages", () => {
  test("returns undefined for undefined messages", () => {
    expect(getLatestOutcomeFromMessages(undefined)).toBeUndefined();
  });

  test("returns undefined for empty messages array", () => {
    expect(getLatestOutcomeFromMessages([])).toBeUndefined();
  });

  test("returns undefined when no complete calls exist", () => {
    const messages: Message[] = [
      assistant([{ type: "text", text: "No complete here" }]),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toBeUndefined();
  });

  test("returns the latest complete call values from arguments, not tool results", () => {
    const messages: Message[] = [
      assistant([
        completeCall("call-1", {
          outcome: "From arguments",
          status: "success",
        }),
      ]),
      toolResult({
        toolCallId: "call-1",
        details: { outcome: "From details", status: "failure" },
      }),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "From arguments",
      status: "success",
    });
  });

  test("returns undefined when only tool result details hold a completion", () => {
    const messages: Message[] = [
      toolResult({
        toolCallId: "call-1",
        details: { outcome: "From details", status: "success" },
      }),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toBeUndefined();
  });

  test("returns failure status beside its reason", () => {
    const messages: Message[] = [
      assistant([
        completeCall("call-1", {
          outcome: "  blocked on missing input  ",
          status: "failure",
        }),
      ]),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "blocked on missing input",
      status: "failure",
    });
  });

  test("uses the latest valid complete call across messages", () => {
    const messages: Message[] = [
      assistant([
        completeCall("call-1", { outcome: "First outcome", status: "success" }),
      ]),
      toolResult({
        toolCallId: "call-1",
        details: { outcome: "First outcome", status: "success" },
      }),
      assistant([
        completeCall("call-2", {
          outcome: "Second outcome",
          status: "failure",
        }),
      ]),
      toolResult({
        toolCallId: "call-2",
        details: { outcome: "Second outcome", status: "failure" },
      }),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "Second outcome",
      status: "failure",
    });
  });

  test("uses the latest valid complete call within one message", () => {
    const messages: Message[] = [
      assistant([
        completeCall("call-1", { outcome: "First outcome", status: "success" }),
        completeCall("call-2", {
          outcome: "Second outcome",
          status: "failure",
        }),
      ]),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "Second outcome",
      status: "failure",
    });
  });

  test("skips invalid status calls even after a valid call", () => {
    const messages: Message[] = [
      assistant([
        completeCall("call-1", { outcome: "First valid", status: "success" }),
        completeCall("call-2", { outcome: "Missing status" }),
      ]),
      assistant([
        completeCall("call-3", {
          outcome: "Unknown status",
          status: "partial",
        }),
      ]),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "First valid",
      status: "success",
    });
  });

  test("returns undefined when every complete call lacks a valid status", () => {
    const messages: Message[] = [
      assistant([
        completeCall("call-1", { outcome: "Missing status" }),
        completeCall("call-2", { outcome: "Unknown status", status: "done" }),
      ]),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toBeUndefined();
  });

  test("falls back to earlier valid complete call when latest has whitespace outcome", () => {
    const messages: Message[] = [
      assistant([
        completeCall("call-1", { outcome: "First valid", status: "success" }),
      ]),
      assistant([
        completeCall("call-2", { outcome: "   ", status: "success" }),
      ]),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "First valid",
      status: "success",
    });
  });

  test("ignores complete tool calls without id", () => {
    const messages: Message[] = [
      assistant([
        completeCall(undefined, { outcome: "Missing id", status: "success" }),
      ]),
      assistant([
        completeCall("call-1", { outcome: "Valid id", status: "success" }),
      ]),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "Valid id",
      status: "success",
    });
  });

  test("ignores non-complete tool calls", () => {
    const messages: Message[] = [
      assistant([
        {
          type: "toolCall",
          id: "call-1",
          name: "read",
          arguments: { outcome: "Not complete", status: "success" },
        },
      ]),
      assistant([
        completeCall("call-2", { outcome: "Real complete", status: "success" }),
      ]),
      toolResult({
        toolCallId: "call-2",
        details: { outcome: "Real complete", status: "success" },
      }),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "Real complete",
      status: "success",
    });
  });

  test("handles assistant messages with non-array content", () => {
    const messages: Message[] = [
      msg({ role: "assistant", content: "plain text" }),
      assistant([
        completeCall("call-1", { outcome: "Valid outcome", status: "success" }),
      ]),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "Valid outcome",
      status: "success",
    });
  });

  test("ignores legacy Outcome: labels in assistant text", () => {
    const messages: Message[] = [
      assistant([
        {
          type: "text",
          text: "Outcome: extracted from text\nStatus: done",
        },
      ]),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toBeUndefined();
  });

  test("toolResult with id field instead of toolCallId is ignored", () => {
    const messages: Message[] = [
      msg({
        role: "toolResult",
        id: "call-1",
        details: { outcome: "Outcome via id", status: "success" },
      }),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toBeUndefined();
  });
});
