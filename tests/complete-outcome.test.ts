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
      name: "returns trimmed outcome and status for valid favorable",
      source: { outcome: "  shipped fix  ", status: "favorable" },
      expected: { outcome: "shipped fix", status: "favorable" },
    },
    {
      name: "returns trimmed outcome and status for valid unfavorable",
      source: { outcome: "  gaps found  ", status: "unfavorable" },
      expected: { outcome: "gaps found", status: "unfavorable" },
    },
    {
      name: "returns trimmed outcome and status for valid failed",
      source: { outcome: "missing spec", status: "failed" },
      expected: { outcome: "missing spec", status: "failed" },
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
    ["missing outcome", { status: "favorable" }],
    ["missing status", { outcome: "Valid" }],
    ["legacy success status", { outcome: "Valid", status: "success" }],
    ["legacy failure status", { outcome: "Valid", status: "failure" }],
    ["unknown status", { outcome: "Valid", status: "partial" }],
    ["uppercase status", { outcome: "Valid", status: "FAVORABLE" }],
    ["non-string outcome", { outcome: 123, status: "favorable" }],
    ["null outcome", { outcome: null, status: "favorable" }],
    ["empty outcome", { outcome: "", status: "favorable" }],
    ["whitespace outcome", { outcome: "   ", status: "favorable" }],
    ["multiline whitespace outcome", { outcome: "\t\r\n", status: "failed" }],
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
          status: "favorable",
        }),
      ]),
      toolResult({
        toolCallId: "call-1",
        details: { outcome: "From details", status: "failed" },
      }),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "From arguments",
      status: "favorable",
    });
  });

  test("returns undefined when only tool result details hold a completion", () => {
    const messages: Message[] = [
      toolResult({
        toolCallId: "call-1",
        details: { outcome: "From details", status: "favorable" },
      }),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toBeUndefined();
  });

  test("returns failed status beside its reason", () => {
    const messages: Message[] = [
      assistant([
        completeCall("call-1", {
          outcome: "  blocked on missing input  ",
          status: "failed",
        }),
      ]),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "blocked on missing input",
      status: "failed",
    });
  });

  test("uses the latest valid complete call across messages", () => {
    const messages: Message[] = [
      assistant([
        completeCall("call-1", {
          outcome: "First outcome",
          status: "favorable",
        }),
      ]),
      toolResult({
        toolCallId: "call-1",
        details: { outcome: "First outcome", status: "favorable" },
      }),
      assistant([
        completeCall("call-2", {
          outcome: "Second outcome",
          status: "failed",
        }),
      ]),
      toolResult({
        toolCallId: "call-2",
        details: { outcome: "Second outcome", status: "failed" },
      }),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "Second outcome",
      status: "failed",
    });
  });

  test("uses the latest valid complete call within one message", () => {
    const messages: Message[] = [
      assistant([
        completeCall("call-1", {
          outcome: "First outcome",
          status: "favorable",
        }),
        completeCall("call-2", {
          outcome: "Second outcome",
          status: "unfavorable",
        }),
      ]),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "Second outcome",
      status: "unfavorable",
    });
  });

  test("skips invalid status calls even after a valid call", () => {
    const messages: Message[] = [
      assistant([
        completeCall("call-1", { outcome: "First valid", status: "favorable" }),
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
      status: "favorable",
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
        completeCall("call-1", { outcome: "First valid", status: "favorable" }),
      ]),
      assistant([
        completeCall("call-2", { outcome: "   ", status: "favorable" }),
      ]),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "First valid",
      status: "favorable",
    });
  });

  test("keeps a blocked call's report when a later invalid call follows", () => {
    const messages: Message[] = [
      assistant([
        completeCall("call-1", {
          outcome: "Blocked outcome",
          status: "favorable",
        }),
      ]),
      toolResult({
        toolCallId: "call-1",
        toolName: "complete",
        content: [
          {
            type: "text",
            text: "Write the full result as assistant text, then call `complete` again.",
          },
        ],
        details: {},
        isError: true,
      }),
      assistant([completeCall("call-2", { outcome: "Missing status" })]),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "Blocked outcome",
      status: "favorable",
    });
  });

  test("ignores complete tool calls without id", () => {
    const messages: Message[] = [
      assistant([
        completeCall(undefined, { outcome: "Missing id", status: "favorable" }),
      ]),
      assistant([
        completeCall("call-1", { outcome: "Valid id", status: "favorable" }),
      ]),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "Valid id",
      status: "favorable",
    });
  });

  test("ignores non-complete tool calls", () => {
    const messages: Message[] = [
      assistant([
        {
          type: "toolCall",
          id: "call-1",
          name: "read",
          arguments: { outcome: "Not complete", status: "favorable" },
        },
      ]),
      assistant([
        completeCall("call-2", {
          outcome: "Real complete",
          status: "favorable",
        }),
      ]),
      toolResult({
        toolCallId: "call-2",
        details: { outcome: "Real complete", status: "favorable" },
      }),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "Real complete",
      status: "favorable",
    });
  });

  test("handles assistant messages with non-array content", () => {
    const messages: Message[] = [
      msg({ role: "assistant", content: "plain text" }),
      assistant([
        completeCall("call-1", {
          outcome: "Valid outcome",
          status: "favorable",
        }),
      ]),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toEqual({
      outcome: "Valid outcome",
      status: "favorable",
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
        details: { outcome: "Outcome via id", status: "favorable" },
      }),
    ];
    expect(getLatestOutcomeFromMessages(messages)).toBeUndefined();
  });
});
