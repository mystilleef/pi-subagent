import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
import {
  sanitizeDetailsForDisplay,
  sanitizeResultDetails,
} from "../src/progress/details-sanitizer.js";
import {
  cancelProgressState,
  createProgressState,
  failProgressState,
  finalizeProgressState,
  getProgressState,
  patchProgressState,
  resetProgressStore,
} from "../src/progress/progress.js";
import {
  createSubagentError,
  getFeedbackSummaryText,
  patchProgressFromDetails,
} from "../src/progress/result-details.js";
import { getResultTerminalStatus } from "../src/shared/message-utils.js";
import {
  type ChildFailure,
  type SingleResult,
  type SubagentDetails,
  type SubagentToolResult,
  TOOL_RESULT_FAILED_MESSAGE,
  type UsageInstanceNode,
} from "../src/shared/types.js";
import {
  assistantMessage,
  makeChildFailure,
  makeSingleResult,
  makeSubagentDetails,
  toolResultMessage,
} from "./fixtures.js";

function makeToolResult(
  result: SingleResult,
  contentText = "parent content",
): SubagentToolResult {
  return {
    content: [{ type: "text", text: contentText }],
    details: makeSubagentDetails([result]),
  };
}

test("feedback summary ignores stale parent content text", () => {
  const toolResult = makeToolResult(
    makeSingleResult({ finalOutput: "", outcome: " \t\n " }),
    "stale streaming activity text",
  );
  expect(getFeedbackSummaryText(toolResult)).toBe("(no output)");
});

test.each([
  {
    name: "prefers final output over the generic tool failure message",
    overrides: {
      finalOutput: "partial body",
      errorMessage: TOOL_RESULT_FAILED_MESSAGE,
    },
    expected: "Agent failed: partial body",
  },
  {
    name: "prefers crash stderr over final output",
    overrides: {
      exitCode: 1,
      finalOutput: "partial body",
      stderr: "crash report",
    },
    expected: "Agent failed: crash report",
  },
  {
    name: "prefers crash stderr over the generic tool failure message",
    overrides: {
      exitCode: 1,
      finalOutput: "partial body",
      errorMessage: TOOL_RESULT_FAILED_MESSAGE,
      stderr: "crash report",
    },
    expected: "Agent failed: crash report",
  },
  {
    name: "prefers a specific error message over crash stderr",
    overrides: {
      exitCode: 1,
      errorMessage: "provider down",
      stderr: "crash report",
    },
    expected: "Agent failed: provider down",
  },
  {
    name: "prefers final output over blank crash stderr",
    overrides: { exitCode: 1, finalOutput: "partial body", stderr: " \n" },
    expected: "Agent failed: partial body",
  },
  {
    name: "prefers final output over stderr after a clean exit",
    overrides: { finalOutput: "partial body", stderr: "startup warning" },
    expected: "Agent failed: partial body",
  },
  {
    name: "skips a blank error message",
    overrides: { finalOutput: "partial body", errorMessage: " \n" },
    expected: "Agent failed: partial body",
  },
  {
    name: "prefixes crash stderr with the stop reason",
    overrides: { exitCode: 1, stopReason: "error", stderr: "crash report" },
    expected: "Agent error: crash report",
  },
  {
    name: "reports the generic tool failure message when no text remains",
    overrides: { exitCode: 1, errorMessage: TOOL_RESULT_FAILED_MESSAGE },
    expected: `Agent failed: ${TOOL_RESULT_FAILED_MESSAGE}`,
  },
  {
    name: "reports no output when a crash leaves no text",
    overrides: { exitCode: 7, finalOutput: "", stderr: "" },
    expected: "Agent failed: (no output)",
  },
])("createSubagentError $name", ({ overrides, expected }) => {
  const error = createSubagentError(makeSingleResult(overrides));
  expect(error.message).toBe(expected);
});

test("sanitizeDetailsForDisplay redacts sensitive debug message content", () => {
  const details = makeDetails([
    {
      role: "assistant",
      usage: { input: 1, output: 2 },
      content: [
        { type: "text", text: "safe context" },
        { type: "text", text: "secret launch token" },
        { type: "text", text: "DB_PASSWORD=demo;leak" },
        { type: "text", text: "API_TOKEN=demo&leak" },
        { type: "text", text: 'DB_PASSWORD="demo"tail' },
        {
          type: "text",
          text: '{ password: `demo\'s "secret" tail` }',
        },
        {
          type: "toolCall",
          id: "tc-1",
          name: "bash",
          arguments: {
            command: "echo benign",
            token: "abc123",
            nested: { password: "hunter2" },
          },
        },
      ],
    },
  ]);
  const sanitized = sanitizeDetailsForDisplay(details, true);
  const messageJson = JSON.stringify(sanitized.results[0]?.messages);
  expect(sanitized.results[0]?.messages?.map((m) => m.role)).toEqual([
    "assistant",
  ]);
  expect(messageJson).toContain("safe context");
  expect(messageJson).toContain("echo benign");
  expect(messageJson).toContain("launch");
  expect(messageJson).toContain("usage");
  expect(messageJson).not.toContain("secret launch token");
  expect(messageJson).not.toContain("leak");
  expect(messageJson).not.toContain("demo");
  expect(messageJson).not.toContain("tail");
  expect(messageJson).not.toContain("abc123");
  expect(messageJson).not.toContain("hunter2");
  expect(messageJson).toContain("[redacted] launch [redacted]");
  expect(messageJson).toContain("{ [redacted] }");
});

test("sanitizeDetailsForDisplay handles unusual debug message shapes", () => {
  const firstResult = makeSingleResult();
  const details = makeSubagentDetails([firstResult]);
  firstResult.messages = [
    null,
    "password inline",
    { role: "assistant", content: null },
    {
      role: "toolResult",
      content: [{ type: "text", text: ["token nested", "benign"] }],
      usage: { input: 1, output: 2 },
    },
  ] as unknown as Message[];
  const sanitized = sanitizeDetailsForDisplay(details, true);
  const messageJson = JSON.stringify(sanitized.results[0]?.messages);
  expect(messageJson).toContain("benign");
  expect(messageJson).toContain('"input":1');
  expect(messageJson).toContain("inline");
  expect(messageJson).toContain("nested");
  expect(messageJson).not.toContain("password inline");
  expect(messageJson).not.toContain("token nested");
});

test("sanitizeDetailsForDisplay preserves benign mixed debug detail", () => {
  const details = makeDetails([
    {
      role: "assistant",
      usage: { input: 3, output: 4, totalTokens: 7 },
      content: [
        {
          type: "text",
          text: "benign preface token=abc benign suffix",
        },
        {
          type: "toolCall",
          id: "tc-1",
          name: "write",
          arguments: {
            path: "safe.txt",
            metadata: { label: "benign field" },
            password: "hunter2",
          },
        },
      ],
    },
    {
      role: "user",
      usage: { input: 5, output: 0 },
      content: [{ type: "text", text: "ordinary follow up" }],
    },
  ]);
  const sanitized = sanitizeDetailsForDisplay(details, true);
  const messages = sanitized.results[0]?.messages ?? [];
  const messageJson = JSON.stringify(messages);
  expect(messages.map((message) => message.role)).toEqual([
    "assistant",
    "user",
  ]);
  expect(messageJson).toContain("benign preface");
  expect(messageJson).toContain("benign suffix");
  expect(messageJson).toContain("safe.txt");
  expect(messageJson).toContain("benign field");
  expect(messageJson).toContain("ordinary follow up");
  expect(messageJson).toContain('"input":3');
  expect(messageJson).not.toContain("token=abc");
  expect(messageJson).not.toContain("hunter2");
  expect(messageJson).toContain("[redacted]");
});

test.each([
  {
    name: "redacts mixed-case credential keys and keeps token metadata",
    args: {
      apiToken: "SYNTHETIC",
      clientSecret: "SYNTHETIC",
      tokensSecret: "SYNTHETIC",
      tokenType: "bearer",
      maxTokens: 4096,
      secretTokens: 12,
      steps: ["build", { Password: "SYNTHETIC", target: "staging" }],
    },
    expected: {
      apiToken: "[redacted]",
      clientSecret: "[redacted]",
      tokensSecret: "[redacted]",
      tokenType: "bearer",
      maxTokens: 4096,
      secretTokens: 12,
      steps: ["build", { Password: "[redacted]", target: "staging" }],
    },
  },
  {
    name: "keeps null and boolean tool arguments",
    args: { timeout: null, dryRun: false },
    expected: { timeout: null, dryRun: false },
  },
])("sanitizeDetailsForDisplay $name", ({ args, expected }) => {
  const toolCall = { type: "toolCall", id: "tc-1", name: "deploy" };
  const details = makeDetails([
    { role: "assistant", content: [{ ...toolCall, arguments: args }] },
  ]);
  const sanitized = sanitizeDetailsForDisplay(details, true);
  expect(sanitized.results[0]?.messages?.[0]?.content).toEqual([
    { ...toolCall, arguments: expected },
  ] as unknown as Message["content"]);
});

test("sanitizeResultDetails copies the recent message window in place of the full transcript", () => {
  const latest = assistantMessage([{ type: "text", text: "latest" }]);
  const recentMessages = [latest];
  const sanitized = sanitizeResultDetails(
    makeSingleResult({
      messages: [assistantMessage([{ type: "text", text: "older" }]), latest],
    }),
    true,
    { recentMessages },
  );
  recentMessages.push(toolResultMessage(false));
  expect(sanitized.messages).toEqual([latest]);
});

test.each([
  {
    name: "keeps debug stderr when options exclude messages",
    debug: true,
    includeMessages: false,
    stderr: "crash report",
  },
  {
    name: "blanks stderr when options request messages without debug",
    debug: false,
    includeMessages: true,
    stderr: "",
  },
])(
  "sanitizeResultDetails omits messages and termination and $name",
  ({ debug, includeMessages, stderr }) => {
    const sanitized = sanitizeResultDetails(
      makeSingleResult({
        stderr: "crash report",
        messages: [assistantMessage([{ type: "text", text: "transcript" }])],
        termination: {
          cancelRequestedAt: 1_000,
          escalated: false,
          processTreeKilled: false,
          target: "direct",
        },
      }),
      debug,
      { includeMessages },
    );
    expect(sanitized.stderr).toBe(stderr);
    expect(Object.hasOwn(sanitized, "messages")).toBe(false);
    expect(Object.hasOwn(sanitized, "termination")).toBe(false);
  },
);

test("sanitizeResultDetails keeps every termination field for debug", () => {
  const termination: NonNullable<SingleResult["termination"]> = {
    cancelRequestedAt: 1_000,
    cancelReason: "host stop",
    terminationSignal: "SIGKILL",
    escalated: true,
    processTreeKilled: true,
    target: "tree",
    fallbackCause: "tree kill failed",
  };
  const sanitized = sanitizeResultDetails(
    makeSingleResult({ termination }),
    true,
    undefined,
  );
  expect(sanitized.termination).toEqual(termination);
});

test("sanitizeResultDetails keeps activity text while stripping tool calls to ID and preview", () => {
  const toolCall = {
    id: "tc-1",
    preview: "bash: ls",
    arguments: { password: "SYNTHETIC" },
  };
  const sanitized = sanitizeResultDetails(
    makeSingleResult({
      progress: { toolCalls: [toolCall], activityText: "bash: ls" },
    }),
    false,
    undefined,
  );
  expect(sanitized.progress).toEqual({
    toolCalls: [{ id: "tc-1", preview: "bash: ls" }],
    activityText: "bash: ls",
  });
});

test("sanitizeResultDetails omits progress when the result carries none", () => {
  const sanitized = sanitizeResultDetails(makeSingleResult(), false, undefined);
  expect(Object.hasOwn(sanitized, "progress")).toBe(false);
});

test("sanitizeDetailsForDisplay redacts authorized stderr without messages", () => {
  const stderr = [
    "benign line",
    "DB_PASSWORD=hunter2",
    "launch token secret",
    "API_TOKEN=abc123",
    "trailing line",
  ].join("\n");
  const result = makeSingleResult({ stderr });
  const details = makeSubagentDetails([result]);
  const sanitized = sanitizeDetailsForDisplay(details, true);
  expect(sanitized.results[0]?.stderr).toBe(
    "benign line\n[redacted]\nlaunch [redacted] [redacted]\n[redacted]\ntrailing line",
  );
  expect(result.stderr).toBe(stderr);
  expect(createSubagentError(result).message).toBe(`Agent failed: ${stderr}`);
});

test("sanitizeDetailsForDisplay redacts authorized stderr and messages together", () => {
  const stderr = "crash report\npassword=hunter2\nsafe tail";
  const messages = [
    assistantMessage([
      { type: "text", text: "benign context" },
      { type: "text", text: "API_TOKEN=abc123" },
    ]),
  ];
  const result = makeSingleResult({ stderr, messages });
  const details = makeSubagentDetails([result]);
  const sanitized = sanitizeDetailsForDisplay(details, true);
  const displayed = sanitized.results[0];
  expect(displayed?.stderr).toBe("crash report\n[redacted]\nsafe tail");
  expect(displayed?.messages?.map((message) => message.role)).toEqual([
    "assistant",
  ]);
  const messageJson = JSON.stringify(displayed?.messages);
  expect(messageJson).toContain("benign context");
  expect(messageJson).not.toContain("abc123");
  expect(messageJson).toContain("[redacted]");
  expect(result.stderr).toBe(stderr);
  expect(result.messages).toBe(messages);
});

test("sanitizeDetailsForDisplay clears debug stderr, messages and termination when debug is off", () => {
  const stderr = "benign line\nDB_PASSWORD=hunter2";
  const result = makeSingleResult({
    stderr,
    messages: [assistantMessage([{ type: "text", text: "token=abc" }])],
    termination: {
      cancelRequestedAt: 1_000,
      escalated: false,
      processTreeKilled: false,
      target: "direct",
    },
  });
  const details = makeSubagentDetails([result]);
  for (const sanitized of [
    sanitizeDetailsForDisplay(details),
    sanitizeDetailsForDisplay(details, false),
  ]) {
    const displayed = sanitized.results[0];
    expect(displayed?.stderr).toBe("");
    expect(Object.hasOwn(displayed ?? {}, "messages")).toBe(false);
    expect(Object.hasOwn(displayed ?? {}, "termination")).toBe(false);
  }
  expect(result.stderr).toBe(stderr);
});

test("patchProgressFromDetails preserves parent fields during nested-only updates", () => {
  createProgressState("req-1", "agent-a", "task a", "able-falcon");
  patchProgressState("req-1", {
    lastToolPreview: "bash: child-owned",
    toolCount: 2,
    inputTokens: 10,
    outputTokens: 5,
    contextTokens: 15,
    contextWindowTokens: 100,
  });
  const firstResult = makeSingleResult();
  const details = makeSubagentDetails([firstResult]);
  firstResult.agent = "other-agent";
  firstResult.instanceName = "other-instance";
  firstResult.task = "other task";
  firstResult.exitCode = 1;
  firstResult.finalOutput = "SHOULD_NOT_COPY";
  firstResult.usage = {
    ...firstResult.usage,
    input: 99,
    output: 88,
    contextTokens: 77,
    contextWindowTokens: 66,
  };
  firstResult.progress = {
    toolCalls: [{ id: "tc-child", preview: "bash: child-owned" }],
    activityText: "Nested: reading fresh.ts",
    lastToolPreview: "bash: child-owned",
    activeToolActivity: {
      toolName: "subagent",
      inputSummary: "subagent: build",
      child: {
        toolName: "bash",
        inputSummary: "bash: child-owned",
      },
    },
  };
  const seen = new Set<string>(["tc-child"]);
  patchProgressFromDetails("req-1", details, seen);
  const state = getProgressState("req-1");
  expect(state?.lastToolPreview).toBe("subagent: build - bash: child-owned");
  expect(state?.requestId).toBe("req-1");
  expect(state?.agent).toBe("agent-a");
  expect(state?.instanceName).toBe("able-falcon");
  expect(state?.taskPreview).toBe("task a");
  expect(state?.status).toBe("running");
  expect(state?.toolCount).toBe(2);
  expect(state?.inputTokens).toBe(99);
  expect(state?.outputTokens).toBe(88);
  expect(state?.contextTokens).toBe(77);
  expect(state?.contextWindowTokens).toBe(66);
  expect(state?.finalOutput).toBeUndefined();
  expect(state?.errorText).toBeUndefined();
  expect(firstResult.progress.toolCalls).toEqual([
    { id: "tc-child", preview: "bash: child-owned" },
  ]);
  expect([...seen]).toEqual(["tc-child"]);
});

test("patchProgressFromDetails keeps reported activity text ahead of fresh child previews", () => {
  createProgressState("req-1", "agent-a", "task a");
  patchProgressState("req-1", { lastToolPreview: "Nested: scanning" });
  const firstResult = makeSingleResult();
  const details = makeSubagentDetails([firstResult]);
  firstResult.progress = {
    toolCalls: [{ id: "tc-fresh", preview: "bash: ls -la" }],
    activityText: "Nested: stale scan",
    lastToolPreview: "bash: ls -la",
  };
  const seen = new Set<string>();
  patchProgressFromDetails("req-1", details, seen);
  const state = getProgressState("req-1");
  expect(state?.lastToolPreview).toBe("Nested: stale scan");
  expect(state?.toolCount).toBe(1);
  expect([...seen]).toEqual(["tc-fresh"]);
});

test("repeated tool-call ID applies activity text and usage without recounting", () => {
  createProgressState("req-1", "agent-a", "task a");
  patchProgressState("req-1", {
    lastToolPreview: "Nested: scanning codebase",
    toolCount: 2,
    inputTokens: 100,
    outputTokens: 50,
    contextTokens: 150,
    contextWindowTokens: 1000,
  });
  const firstResult = makeSingleResult();
  const details = makeSubagentDetails([firstResult]);
  const childDefaultPreview = "bash: ls";
  firstResult.progress = {
    toolCalls: [{ id: "child-tool-1", preview: childDefaultPreview }],
    activityText: childDefaultPreview,
    lastToolPreview: childDefaultPreview,
  };
  firstResult.usage = {
    ...firstResult.usage,
    input: 200,
    output: 80,
    contextTokens: 280,
    contextWindowTokens: 1000,
  };
  const seen = new Set<string>(["child-tool-1"]);
  patchProgressFromDetails("req-1", details, seen);
  const state = getProgressState("req-1");
  expect(state?.toolCount).toBe(2);
  expect(state?.activeToolActivity).toEqual({
    toolName: "tool",
    inputSummary: "bash: ls",
  });
  expect(state?.lastToolPreview).toBe("bash: ls");
  expect(state?.inputTokens).toBe(200);
  expect(state?.outputTokens).toBe(80);
  expect([...seen]).toEqual(["child-tool-1"]);
});

test("long activity text truncates to 120 characters in stored activity and preview", () => {
  const firstResult = makeSingleResult();
  const details = makeSubagentDetails([firstResult]);
  const childDefaultPreview = `bash: ${"x".repeat(150)}`;
  firstResult.progress = {
    toolCalls: [{ id: "child-tool-1", preview: childDefaultPreview }],
    activityText: childDefaultPreview,
    lastToolPreview: childDefaultPreview,
  };
  createProgressState("req-1", "agent-a", "task a");
  patchProgressFromDetails("req-1", details, new Set<string>());

  const truncated = `bash: ${"x".repeat(113)}…`;
  const state = getProgressState("req-1");
  expect(state?.activeToolActivity).toEqual({
    toolName: "tool",
    inputSummary: truncated,
  });
  expect(state?.lastToolPreview).toBe(truncated);
});

test.each([
  {
    outcome: "success",
    settle: () => finalizeProgressState("req-1", "all done"),
  },
  {
    outcome: "error",
    settle: () => failProgressState("req-1", "child failed"),
  },
  {
    outcome: "cancelled",
    settle: () => cancelProgressState("req-1", "user aborted"),
  },
] as const)(
  "terminal $outcome clears preserved nested activity and rejects late patchProgressFromDetails preview",
  ({ outcome, settle }) => {
    createProgressState("req-1", "agent-a", "task a");
    const r1 = makeSingleResult();
    const d1 = makeSubagentDetails([r1]);
    r1.progress = { toolCalls: [], activityText: "Reading config.ts" };
    patchProgressFromDetails("req-1", d1, new Set<string>());
    expect(getProgressState("req-1")?.lastToolPreview).toBe(
      "Reading config.ts",
    );
    settle();
    expect(getProgressState("req-1")?.lastToolPreview).toBeUndefined();
    expect(getProgressState("req-1")?.status).toBe(outcome);
    const r2 = makeSingleResult();
    const d2 = makeSubagentDetails([r2]);
    r2.progress = {
      toolCalls: [{ id: "tc-late", preview: "bash: stale" }],
      activityText: "bash: stale",
      lastToolPreview: "bash: stale",
    };
    patchProgressFromDetails("req-1", d2, new Set<string>());
    expect(getProgressState("req-1")?.lastToolPreview).toBeUndefined();
    expect(getProgressState("req-1")?.status).toBe(outcome);
  },
);

test("patchProgressFromDetails handles details with no results gracefully", () => {
  createProgressState("req-1", "agent-a", "task a");
  const details = makeSubagentDetails([]);
  const seen = new Set<string>();
  expect(() => patchProgressFromDetails("req-1", details, seen)).not.toThrow();
  expect(getProgressState("req-1")?.toolCount).toBe(0);
  expect(getProgressState("req-1")?.lastToolPreview).toBeUndefined();
  expect(getProgressState("req-1")?.modelDisplay).toBeUndefined();
});

test("activeToolActivity preserves immutability across updates", () => {
  createProgressState("req-1", "agent-a", "task a");
  const r1 = makeSingleResult();
  const d1 = makeSubagentDetails([r1]);
  r1.progress = { toolCalls: [], activityText: "first nested" };
  const s1 = new Set<string>();
  patchProgressFromDetails("req-1", d1, s1);
  const activity1 = getProgressState("req-1")?.activeToolActivity;
  const r2 = makeSingleResult();
  const d2 = makeSubagentDetails([r2]);
  r2.progress = { toolCalls: [], activityText: "second nested" };
  const s2 = new Set<string>();
  patchProgressFromDetails("req-1", d2, s2);
  const activity2 = getProgressState("req-1")?.activeToolActivity;
  expect(activity1).toEqual({ toolName: "tool", inputSummary: "first nested" });
  expect(activity2).toEqual({
    toolName: "tool",
    inputSummary: "second nested",
  });
});

test("activityText without tree replaces multi-level activity with single node", () => {
  createProgressState("req-1", "agent-a", "task a");
  patchProgressState("req-1", {
    activeToolActivity: {
      toolName: "subagent",
      inputSummary: "subagent: build",
      child: { toolName: "bash", inputSummary: "bash: ls" },
    },
    lastToolPreview: "subagent: build - bash: ls",
    toolCount: 2,
  });
  const firstResult = makeSingleResult();
  const details = makeSubagentDetails([firstResult]);
  firstResult.progress = {
    toolCalls: [],
    activityText: "bash: ls",
  };
  const seen = new Set<string>();
  patchProgressFromDetails("req-1", details, seen);
  const state = getProgressState("req-1");
  // activityText builds a single-node tree, replacing the multi-level one
  expect(state?.activeToolActivity).toEqual({
    toolName: "tool",
    inputSummary: "bash: ls",
  });
  expect(state?.lastToolPreview).toBe("bash: ls");
  expect(state?.toolCount).toBe(2);
});

test.each([
  { name: "undefined", model: undefined },
  { name: "an empty string", model: "" },
  { name: "whitespace alone", model: "   " },
])(
  "patchProgressFromDetails leaves modelDisplay unset when model is $name",
  (row) => {
    createProgressState("req-1", "agent-a", "task a");
    const firstResult = makeSingleResult();
    const details = makeSubagentDetails([firstResult]);
    firstResult.model = row.model;
    firstResult.usage = {
      ...firstResult.usage,
      input: 10,
      output: 5,
    };
    const seen = new Set<string>();
    patchProgressFromDetails("req-1", details, seen);
    expect(getProgressState("req-1")?.modelDisplay).toBeUndefined();
    expect(getProgressState("req-1")?.inputTokens).toBe(10);
  },
);

test("patchProgressFromDetails does not throw when no progress state exists", () => {
  const firstResult = makeSingleResult();
  const details = makeSubagentDetails([firstResult]);
  firstResult.model = "claude-3-5-sonnet";
  const seen = new Set<string>();
  expect(() => patchProgressFromDetails("req-1", details, seen)).not.toThrow();
  expect(getProgressState("req-1")).toBeUndefined();
});

test.each([
  {
    name: "getFeedbackSummaryText prefers outcome from SingleResult inside details",
    finalOutput: "raw final output",
    outcome: "Exhaustive testing verified successfully!",
    expected: "exhaustive testing verified successfully",
  },
  {
    name: "getFeedbackSummaryText falls back when outcome is blank or missing",
    finalOutput: "Outcome: Falls back to finalOutput",
    outcome: "  ",
    expected: "outcome: falls back to finaloutput",
  },
  {
    name: "getFeedbackSummaryText uses outcome when finalOutput is blank",
    finalOutput: " \n ",
    outcome: "Verified the release",
    expected: "verified the release",
  },
])("$name", (row) => {
  const toolResult = makeToolResult(
    makeSingleResult({ finalOutput: row.finalOutput, outcome: row.outcome }),
  );
  expect(getFeedbackSummaryText(toolResult)).toBe(row.expected);
});

function makeDetails(
  messages: { role: string; content: unknown[]; usage?: unknown }[],
): SubagentDetails {
  return makeSubagentDetails([
    makeSingleResult({ messages: messages as unknown as Message[] }),
  ]);
}

describe("explicit activity snapshots", () => {
  test("applies reported activity without fresh IDs or historical previews overriding it", () => {
    createProgressState("req-snapshot", "agent-a", "task a");
    patchProgressState("req-snapshot", {
      activeToolActivity: { toolName: "tool", inputSummary: "stale" },
      lastToolPreview: "stale",
      toolCount: 2,
    });
    const result = makeSingleResult();
    const details = makeSubagentDetails([result]);
    result.progress = {
      toolCalls: [
        { id: "tc-seen", preview: "bash: historical" },
        { id: "tc-fresh", preview: "bash: fresh" },
      ],
      activityText: "bash: historical",
      lastToolPreview: "bash: historical",
      activeToolActivity: {
        toolName: "subagent",
        inputSummary: "subagent: build",
        instanceName: "able-falcon",
        child: { toolName: "bash", inputSummary: "bash: current" },
      },
    };
    const seen = new Set<string>(["tc-seen"]);
    patchProgressFromDetails("req-snapshot", details, seen);
    const state = getProgressState("req-snapshot");
    expect(state?.activeToolActivity).toEqual(
      result.progress.activeToolActivity,
    );
    expect(state?.lastToolPreview).toBe(
      "subagent: build able-falcon - bash: current",
    );
    expect(state?.toolCount).toBe(3);
    expect([...seen]).toEqual(["tc-seen", "tc-fresh"]);
    expect(result.progress.toolCalls).toEqual([
      { id: "tc-seen", preview: "bash: historical" },
      { id: "tc-fresh", preview: "bash: fresh" },
    ]);
  });

  test("clears stale activity when progress reports none", () => {
    createProgressState("req-clear", "agent-a", "task a");
    patchProgressState("req-clear", {
      activeToolActivity: { toolName: "tool", inputSummary: "stale" },
      lastToolPreview: "stale",
      toolCount: 1,
    });
    const result = makeSingleResult();
    const details = makeSubagentDetails([result]);
    result.progress = {
      toolCalls: [{ id: "tc-fresh", preview: "bash: fresh" }],
      lastToolPreview: "bash: historical",
    };
    patchProgressFromDetails("req-clear", details, new Set<string>());
    const state = getProgressState("req-clear");
    expect(state?.activeToolActivity).toBeUndefined();
    expect(state?.lastToolPreview).toBeUndefined();
    expect(state?.toolCount).toBe(2);
  });

  test("preserves activity without progress while counting messages and metadata", () => {
    createProgressState("req-no-progress", "agent-a", "task a");
    const activity = { toolName: "bash", inputSummary: "bash: current" };
    patchProgressState("req-no-progress", {
      activeToolActivity: activity,
      lastToolPreview: "bash: current",
      toolCount: 2,
    });
    const details = makeDetails([
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "tc-message",
            name: "read",
            arguments: { path: "/tmp/file" },
          },
        ],
      },
    ]);
    const result = details.results[0];
    if (!result) throw new Error("missing result");
    result.model = "new-model";
    result.ordinal = 4;
    result.usage = {
      ...result.usage,
      input: 20,
      output: 10,
      contextTokens: 30,
      contextWindowTokens: 200,
    };
    patchProgressFromDetails("req-no-progress", details, new Set<string>());
    const state = getProgressState("req-no-progress");
    expect(state?.activeToolActivity).toEqual(activity);
    expect(state?.lastToolPreview).toBe("bash: current");
    expect(state?.toolCount).toBe(3);
    expect(state?.modelDisplay).toBe("new-model");
    expect(state?.ordinal).toBe(4);
    expect(state?.inputTokens).toBe(20);
    expect(state?.outputTokens).toBe(10);
    expect(state?.contextTokens).toBe(30);
    expect(state?.contextWindowTokens).toBe(200);
  });
});

beforeEach(resetProgressStore);
afterEach(resetProgressStore);

describe("SubagentDetails.usageTree display sanitization", () => {
  test("passes usageTree through unchanged while results keep today's sanitization", () => {
    const usageTree: UsageInstanceNode = {
      id: "req-tree-1",
      agent: "planner",
      instanceName: "able-pine",
      ordinal: 1,
      startedAt: 1_000,
      status: "success",
      durationMs: 250,
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0.01,
        turns: 1,
      },
      children: [],
    };
    const result = makeSingleResult({ stderr: "secret stderr" });
    const sanitized = sanitizeDetailsForDisplay(
      { ...makeSubagentDetails([result]), usageTree },
      false,
    );
    expect(sanitized.usageTree).toEqual(usageTree);
    expect(sanitized.results).toHaveLength(1);
    expect(sanitized.results[0]?.stderr).toBe("");
    expect(sanitized.results[0]?.usage).toEqual(result.usage);
  });
});

describe("sanitizeResultDetails message boundaries", () => {
  test("sets messages to undefined when debug keeps messages but the result carries none", () => {
    const sanitized = sanitizeResultDetails(
      makeSingleResult(),
      true,
      undefined,
    );
    expect(Object.hasOwn(sanitized, "messages")).toBe(true);
    expect(sanitized.messages).toBeUndefined();
  });
});

describe("ordinal projection through details", () => {
  test("sanitize preserves SingleResult ordinal and ToolActivity ordinal", () => {
    const sanitized = sanitizeResultDetails(
      makeSingleResult({
        ordinal: 2,
        progress: {
          toolCalls: [],
          activeToolActivity: {
            toolName: "subagent",
            inputSummary: "x",
            instanceName: "inner",
            ordinal: 3,
          },
        },
      }),
      false,
      undefined,
    );
    expect(sanitized.ordinal).toBe(2);
    expect(sanitized.progress?.activeToolActivity?.ordinal).toBe(3);
  });

  test.each([
    { name: "takes the result ordinal when missing", result: 5, expected: 5 },
    {
      name: "falls back to the usageTree ordinal for persisted details",
      tree: 6,
      expected: 6,
    },
    {
      name: "stays unset when result and tree ordinals are invalid",
      result: 0,
      tree: -1,
      expected: undefined,
    },
    {
      name: "keeps a stored ordinal over a different reported one",
      stored: 7,
      result: 5,
      expected: 7,
    },
  ])("patched state $name", ({ stored, result, tree, expected }) => {
    createProgressState("req-ord", "build", "task", "brave-otter", stored);
    const details = makeSubagentDetails([
      makeSingleResult({ ordinal: result }),
    ]);
    if (tree !== undefined)
      details.usageTree = { ordinal: tree } as UsageInstanceNode;
    patchProgressFromDetails("req-ord", details, new Set());
    expect(getProgressState("req-ord")?.ordinal).toBe(expected);
  });
});

function sanitizeFailedResult(childFailures: ChildFailure[]): SingleResult {
  return sanitizeResultDetails(
    makeSingleResult({ verdict: "failed", childFailures }),
    false,
    undefined,
  );
}

describe("SingleResult.childFailures projection", () => {
  test("projects only known child failure fields for a settled failure", () => {
    const raw = {
      agent: "reviewer",
      exitCode: 0,
      turns: 0,
      cause: "  missing   complete call  ",
      instanceName: "able-falcon",
      ordinal: 2,
      stopReason: "stop",
      lastToolPreview: "bash:  bun test  ",
      durationMs: 0,
      finalOutput: "raw transcript text",
      stderr: "secret=abc123",
      messages: [{ role: "assistant", content: "raw output" }],
      usage: { input: 1 },
      verdict: "favorable",
    };
    const snapshot = structuredClone(raw);
    const sanitized = sanitizeResultDetails(
      makeSingleResult({ verdict: "failed", childFailures: [raw] }),
      true,
      undefined,
    );
    expect(sanitized.childFailures).toEqual([
      {
        agent: "reviewer",
        exitCode: 0,
        turns: 0,
        cause: "missing complete call",
        instanceName: "able-falcon",
        ordinal: 2,
        stopReason: "stop",
        lastToolPreview: "bash: bun test",
        durationMs: 0,
      },
    ]);
    expect(raw).toEqual(snapshot);
  });

  test("omits unknown and invalid optional child failure metadata", () => {
    const minimal = makeChildFailure({
      exitCode: 0,
      turns: 0,
      cause: "child failed",
    });
    const invalidOptional = {
      agent: "reviewer",
      exitCode: 1,
      turns: 3,
      cause: "child failed",
      instanceName: "   ",
      ordinal: 0,
      stopReason: "",
      lastToolPreview: "",
      durationMs: -1,
      secret: "leak",
    };
    const sanitized = sanitizeFailedResult([minimal, invalidOptional]);
    expect(sanitized.childFailures).toEqual([
      { agent: "reviewer", exitCode: 0, turns: 0, cause: "child failed" },
      { agent: "reviewer", exitCode: 1, turns: 3, cause: "child failed" },
    ]);
  });

  test.each([-1, 1.5, "2"])(
    "omits a forwarded child failure ordinal when it is %p",
    (ordinal) => {
      const sanitized = sanitizeFailedResult([
        { ...makeChildFailure(), ordinal } as unknown as ChildFailure,
      ]);
      expect(sanitized.childFailures).toEqual([makeChildFailure()]);
    },
  );

  test("omits whitespace-only optional stopReason and lastToolPreview", () => {
    const sanitized = sanitizeFailedResult([
      makeChildFailure({
        stopReason: "   ",
        lastToolPreview: "   ",
      }),
    ]);
    expect(sanitized.childFailures).toEqual([
      { agent: "reviewer", exitCode: 1, turns: 2, cause: "child failed" },
    ]);
  });

  test("retains a forwarded child failure with a blank cause", () => {
    const sanitized = sanitizeFailedResult([
      makeChildFailure({ cause: "   \n  " }),
    ]);
    expect(sanitized.childFailures).toEqual([
      { agent: "reviewer", exitCode: 1, turns: 2, cause: "" },
    ]);
  });

  test("drops forwarded child failure records with malformed required fields", () => {
    const sanitized = sanitizeFailedResult([
      { agent: "a", exitCode: "1", turns: 1, cause: "failed" },
      { agent: "a", exitCode: -1, turns: 1, cause: "failed" },
      { agent: "a", exitCode: 1, turns: -1, cause: "failed" },
      { agent: "a", exitCode: 1, turns: 1 },
      { agent: "", exitCode: 1, turns: 1, cause: "failed" },
      null,
    ] as unknown as ChildFailure[]);
    expect(Object.hasOwn(sanitized, "childFailures")).toBe(false);
  });

  test("redacts complete child failure strings before collapsing whitespace and truncating", () => {
    const cause = `${"a".repeat(990)} token=${"b".repeat(24)}\n\nfinding: ${"f".repeat(200)}`;
    const lastToolPreview = `bash: ${"z".repeat(60)} password="${"multi word ".repeat(10)}" API_TOKEN=demo&tail tail`;
    const sanitized = sanitizeFailedResult([
      makeChildFailure({ cause, lastToolPreview }),
    ]);
    const childFailure = sanitized.childFailures?.[0];
    expect(childFailure?.cause).toBe(`${"a".repeat(990)} [redacte…`);
    expect(childFailure?.lastToolPreview).toBe(
      `bash: ${"z".repeat(60)} [redacted] [redacted] tail`,
    );
  });

  test.each([
    {
      name: "redacts environment assignments inside a quoted command",
      cause: `bash -c "DB_PASSWORD=SYNTHETIC CLIENT_SECRET='SYNTHETIC VALUE' ./migrate --dry-run"`,
      expected: 'bash -c "[redacted] [redacted] ./migrate --dry-run"',
    },
    {
      name: "redacts JSON credentials through escaped quotes",
      cause: JSON.stringify({
        finding: "keep",
        password: 'SYNTHETIC_"SUFFIX',
        apiToken: "SYNTHETIC VALUE",
        attempts: 2,
      }),
      expected: '{"finding":"keep",[redacted],[redacted],"attempts":2}',
    },
    {
      name: "redacts quoted credentials ending in an escaped backslash",
      cause: 'password="demo value\\\\" ok',
      expected: "[redacted] ok",
    },
    {
      name: "redacts an unterminated quoted credential past an escaped quote",
      cause: 'DB_PASSWORD="demo\\"(tail',
      expected: "[redacted]",
    },
    {
      name: "redacts credentials in JSON serialized inside a JSON string",
      cause: JSON.stringify({
        error: 'invalid "password": "SYNTHETIC" and secret="SYNTHETIC VALUE"',
      }),
      expected: '{"error":"invalid [redacted] and [redacted]"}',
    },
    {
      name: "redacts dotted properties with and without quotes",
      cause:
        "auth.token.value=SYNTHETIC {'spring.datasource.password': 'SYNTHETIC VALUE'} ok",
      expected: "[redacted] {[redacted]} ok",
    },
    {
      name: "keeps the error and stack after a crash frame ending in a credential object",
      cause:
        '3 |   token: {\n             ^\nSyntaxError: JSON Parse error: Expected "}"\n      at load (/app/config.ts:3:10)',
      expected:
        '3 | [redacted] ^ SyntaxError: JSON Parse error: Expected "}" at load (/app/config.ts:3:10)',
    },
    {
      name: "keeps later lines after an unmatched quote",
      cause:
        "Unexpected token: can't parse config\n    at load (/app/config.ts:3:10)",
      expected:
        "Unexpected [redacted] parse config at load (/app/config.ts:3:10)",
    },
    {
      name: "keeps the error line when the crash source and message both quote",
      cause:
        '1 | throw new Error("Invalid token: " + value);\n          ^\nerror: Invalid token: "SYNTHETIC VALUE"\n      at check (/app/auth.ts:1:7)',
      expected:
        '1 | throw new Error("Invalid [redacted] + value); ^ error: Invalid [redacted] at check (/app/auth.ts:1:7)',
    },
    {
      name: "keeps the separator after a credential key with an empty value",
      cause: "DB_PASSWORD=",
      expected: "DB_[redacted]=",
    },
    {
      name: "redacts unquoted assignment values across commas",
      cause: "DB_PASSWORD=demo,tail",
      expected: "[redacted]",
    },
    {
      name: "redacts unquoted assignment values across semicolons",
      cause: "DB_PASSWORD=demo;tail",
      expected: "[redacted]",
    },
    {
      name: "redacts unquoted assignment values across ampersands",
      cause: "API_TOKEN=demo&tail",
      expected: "[redacted]",
    },
    {
      name: "redacts quoted assignments chained after an unquoted assignment",
      cause: 'DB_PASSWORD=demo&&API_TOKEN="demo tail"',
      expected: "[redacted]&&[redacted]",
    },
    {
      name: "keeps a semicolon before a chained unquoted assignment",
      cause: "DB_PASSWORD=demo;API_TOKEN=tail",
      expected: "[redacted];[redacted]",
    },
    {
      name: "keeps an ampersand before a chained unquoted assignment",
      cause: "DB_PASSWORD=demo&API_TOKEN=tail",
      expected: "[redacted]&[redacted]",
    },
    {
      name: "keeps token counts in provider limits",
      cause: "max_tokens: 200000 > 128000, which is the maximum allowed",
      expected:
        "max_[redacted]s: 200000 > 128000, which is the maximum allowed",
    },
    {
      name: "redacts quoted assignment values across unspaced shell-word suffixes",
      cause: 'DB_PASSWORD="demo"tail',
      expected: "[redacted]",
    },
    {
      name: "redacts quoted assignment values joined to more quoted shell text",
      cause: `DB_PASSWORD="demo"'tail'`,
      expected: "[redacted]",
    },
    {
      name: "redacts quoted assignment values joined to double-quoted shell text",
      cause: 'DB_PASSWORD="demo""tail"',
      expected: "[redacted]",
    },
    {
      name: "redacts quoted assignment values joined to backtick-quoted shell text",
      cause: 'DB_PASSWORD="demo"`tail`',
      expected: "[redacted]",
    },
    {
      name: "redacts quoted assignment values across escaped suffix characters",
      cause: 'DB_PASSWORD="demo"\\ tail ok',
      expected: "[redacted] ok",
    },
    {
      name: "redacts quoted assignment values across non-chaining semicolons",
      cause: 'DB_PASSWORD="demo";tail',
      expected: "[redacted]",
    },
    {
      name: "redacts quoted assignment values across non-chaining ampersands",
      cause: 'DB_PASSWORD="demo"&tail',
      expected: "[redacted]",
    },
    {
      name: "redacts backtick-quoted credential keys",
      cause: '{ `password`: "SYNTHETIC VALUE" }',
      expected: "{ [redacted] }",
    },
    {
      name: "redacts quoted assignment values across commas in a shell word",
      cause: 'DB_PASSWORD="demo",tail',
      expected: "[redacted]",
    },
    {
      name: "keeps closing delimiters after a comma following a quoted assignment",
      cause: 'fn(DB_PASSWORD="demo",)',
      expected: "fn([redacted],)",
    },
    {
      name: "keeps a pipe after a quoted assignment",
      cause: 'DB_PASSWORD="demo"|cat',
      expected: "[redacted]|cat",
    },
    {
      name: "keeps input redirection after a quoted assignment",
      cause: 'DB_PASSWORD="demo"<in',
      expected: "[redacted]<in",
    },
    {
      name: "keeps output redirection after a quoted assignment",
      cause: 'DB_PASSWORD="demo">out',
      expected: "[redacted]>out",
    },
    {
      name: "redacts quoted assignment values across line continuations",
      cause: 'DB_PASSWORD="demo"\\\ntail ok',
      expected: "[redacted] ok",
    },
    {
      name: "redacts unquoted assignment values across line continuations",
      cause: "DB_PASSWORD=demo\\\ntail ok",
      expected: "[redacted] ok",
    },
    {
      name: "redacts unquoted assignment values across escaped spaces",
      cause: "DB_PASSWORD=demo\\ tail ok",
      expected: "[redacted] ok",
    },
    {
      name: "keeps an indented command after a line continuation",
      cause: 'DB_PASSWORD="demo"\\\n  ./migrate',
      expected: "[redacted]\\ ./migrate",
    },
    {
      name: "redacts a spaced assignment continued after an unquoted assignment",
      cause: "password: demo\\\ntoken: tail ok",
      expected: "[redacted] [redacted] ok",
    },
    {
      name: "redacts a spaced assignment continued after a quoted assignment",
      cause: 'password: "demo"\\\ntoken: tail ok',
      expected: "[redacted]\\ [redacted] ok",
    },
    {
      name: "keeps closing parenthesis after a quoted assignment",
      cause: 'fn(DB_PASSWORD="demo")',
      expected: "fn([redacted])",
    },
    {
      name: "keeps closing bracket after a quoted assignment",
      cause: '[DB_PASSWORD="demo"]',
      expected: "[[redacted]]",
    },
    {
      name: "keeps closing brace after a comma following a quoted assignment",
      cause: '{DB_PASSWORD="demo",}',
      expected: "{[redacted],}",
    },
    {
      name: "keeps closing bracket after a comma following a quoted assignment",
      cause: '[DB_PASSWORD="demo",]',
      expected: "[[redacted],]",
    },
    {
      name: "keeps a separator before a chained assignment after a quoted value",
      cause: 'DB_PASSWORD="demo";API_TOKEN=tail',
      expected: "[redacted];[redacted]",
    },
    {
      name: "keeps a separator and space before a chained assignment after a quoted value",
      cause: 'DB_PASSWORD="demo"; API_TOKEN=tail',
      expected: "[redacted]; [redacted]",
    },
    {
      name: "keeps an ampersand before a quoted chained assignment after a quoted value",
      cause: 'DB_PASSWORD="demo"&"API_TOKEN"="tail"',
      expected: "[redacted]&[redacted]",
    },
    {
      name: "keeps a separator before a quoted chained assignment after an unquoted value",
      cause: 'DB_PASSWORD=demo;"API_TOKEN"="tail"',
      expected: "[redacted];[redacted]",
    },
    {
      name: "keeps a separator before an escaped quoted chained assignment after a quoted value",
      cause: JSON.stringify({ error: 'DB_PASSWORD="demo";"API_TOKEN"="tail"' }),
      expected: '{"error":"[redacted];[redacted]"}',
    },
    {
      name: "keeps a separator before an escaped quoted chained assignment after an unquoted value",
      cause: JSON.stringify({ error: 'DB_PASSWORD=demo;"API_TOKEN"="tail"' }),
      expected: '{"error":"[redacted];[redacted]"}',
    },
    {
      name: "keeps chained separators before an assignment after a quoted value",
      cause: 'DB_PASSWORD="demo"&&API_TOKEN="tail"',
      expected: "[redacted]&&[redacted]",
    },
    {
      name: "keeps a separator and space before a chained assignment after an unquoted value",
      cause: "DB_PASSWORD=demo; API_TOKEN=tail",
      expected: "[redacted]; [redacted]",
    },
    {
      name: "redacts Node inspect backtick-quoted credentials",
      cause: `{ password: \`demo's "secret" tail\` }`,
      expected: "{ [redacted] }",
    },
    {
      name: "redacts hyphenated credential flags",
      cause: "mysql --db-password-file=SYNTHETIC ok",
      expected: "mysql [redacted] ok",
    },
    {
      name: "redacts credential keys continuing after token with an s word",
      cause: 'apiTokenString="SYNTHETIC" ok',
      expected: "[redacted] ok",
    },
    {
      name: "redacts spaced separators across chained assignments",
      cause: "DB_PASSWORD = demo;API_TOKEN : tail ok",
      expected: "[redacted];[redacted] ok",
    },
    {
      name: "keeps text after a carriage return inside an unclosed quote",
      cause: 'password="demo\rnext "line" ok',
      expected: '[redacted] next "line" ok',
    },
    {
      name: "redacts a quoted PEM block across line breaks",
      cause:
        'secret="-----BEGIN PRIVATE KEY-----\nSYNTHETIC\nVALUE\n-----END PRIVATE KEY-----" ok',
      expected: "[redacted] ok",
    },
    {
      name: "redacts a quoted PEM block holding CRLF breaks and a trailing newline",
      cause:
        "CLIENT_SECRET='-----BEGIN EC PRIVATE KEY-----\r\nSYNTHETIC\r\n-----END EC PRIVATE KEY-----\r\n' ok",
      expected: "[redacted] ok",
    },
    {
      name: "keeps later lines after a quoted PEM header without a footer",
      cause:
        'secret="-----BEGIN PRIVATE KEY-----\nerror: expected "footer" at load',
      expected: '[redacted] PRIVATE KEY----- error: expected "footer" at load',
    },
    {
      name: "redacts an unlabeled private key block",
      cause:
        "loaded:\n-----BEGIN OPENSSH PRIVATE KEY-----\nSYNTHETIC\nVALUE\n-----END OPENSSH PRIVATE KEY-----\nexit 1",
      expected: "loaded: [redacted] exit 1",
    },
    {
      name: "redacts an unquoted private key block after a label",
      cause:
        "secret=-----BEGIN PRIVATE KEY-----\nSYNTHETIC\n-----END PRIVATE KEY----- ok",
      expected: "[redacted] ok",
    },
    {
      name: "redacts a private key block with escaped breaks under a neutral JSON key",
      cause: JSON.stringify({
        key: "-----BEGIN RSA PRIVATE KEY-----\nSYNTHETIC\n-----END RSA PRIVATE KEY-----\n",
        finding: "keep",
      }),
      expected: String.raw`{"key":"[redacted]\n","finding":"keep"}`,
    },
    {
      name: "keeps a public certificate block",
      cause:
        "-----BEGIN CERTIFICATE-----\nSYNTHETIC\n-----END CERTIFICATE----- ok",
      expected:
        "-----BEGIN CERTIFICATE----- SYNTHETIC -----END CERTIFICATE----- ok",
    },
    {
      name: "redacts a quoted credential across line breaks",
      cause: 'password="first line\nsecond line" ok',
      expected: "[redacted] ok",
    },
    {
      name: "redacts a quoted credential across an escaped line break at the end",
      cause: "ok DB_PASSWORD='first \\\nsecond line'",
      expected: "ok [redacted]",
    },
    {
      name: "keeps later lines after a closing quote following a credential term",
      cause:
        'throw new Error("Invalid token: " + value);\nerror: unclosed " at load',
      expected:
        'throw new Error("Invalid [redacted] + value); error: unclosed " at load',
    },
    {
      name: "redacts joined shell text holding escaped quotes",
      cause: `DB_PASSWORD="demo""a\\"b"'c\\'d'\`e\\\`f\` ok`,
      expected: "[redacted] ok",
    },
    {
      name: "keeps quoted siblings after joined quoted shell text",
      cause: `f(password='x'"y","keep", password="x"'y','keep', password="x"\`y\`,\`keep\`)`,
      expected: `f([redacted],"keep", [redacted],'keep', [redacted],\`keep\`)`,
    },
    {
      name: "keeps source text concatenated after a string ending in a credential",
      cause: `f("password: 'x'" + "keep", 'password: "x"' + 'keep', \`password: "x"\` + \`keep\`)`,
      expected: `f("[redacted]" + "keep", '[redacted]' + 'keep', \`[redacted]\` + \`keep\`)`,
    },
    {
      name: "keeps a comma and space after a quoted assignment",
      cause: 'DB_PASSWORD="demo", next',
      expected: "[redacted], next",
    },
    {
      name: "keeps sibling fields in JSON serialized inside a JSON string",
      cause: JSON.stringify({
        error: JSON.stringify({ password: "SYNTHETIC", finding: "keep" }),
      }),
      expected: String.raw`{"error":"{[redacted],\"finding\":\"keep\"}"}`,
    },
    {
      name: "keeps single-quoted sibling fields after a quoted credential",
      cause: "{'password': 'SYNTHETIC','finding': 'keep'}",
      expected: "{[redacted],'finding': 'keep'}",
    },
    {
      name: "keeps grouped values after a comma following a quoted assignment",
      cause:
        'f(password="x",(a), secret="x",[b], token="x",{c}, password="x",`d`)',
      expected:
        "f([redacted],(a), [redacted],[b], [redacted],{c}, [redacted],`d`)",
    },
    {
      name: "keeps opening delimiters directly after a quoted assignment",
      cause: 'password="x"(a) secret="x"[b] token="x"{c}',
      expected: "[redacted](a) [redacted][b] [redacted]{c}",
    },
    {
      name: "keeps the line and column of a source file named after a credential",
      cause:
        "TypeError: boom\n    at verify (/app/src/token-store.ts:42:10)\n    at run (/app/main.ts:9:3)",
      expected:
        "TypeError: boom at verify (/app/src/[redacted]-store.ts:42:10) at run (/app/main.ts:9:3)",
    },
    {
      name: "keeps a source line without a column",
      cause: "src/password_reset.py:12: error, src/Auth.Token.java:7.",
      expected:
        "src/[redacted]_reset.py:12: error, src/Auth.[redacted].java:7.",
    },
    {
      name: "redacts digits after a dotted credential label without a source extension",
      cause: "db.password.key:123456 auth.token.pin:4829 ok",
      expected: "[redacted] [redacted] ok",
    },
    {
      name: "redacts values other than a line number after a source file name",
      cause: "token.json: 12345 secret.yaml:12ab password.ts=42 ok",
      expected: "[redacted] [redacted] [redacted] ok",
    },
    {
      name: "keeps unspaced sibling fields after a quoted credential",
      cause: '{password:"SYNTHETIC",host:"db1",port:5432}',
      expected: '{[redacted],host:"db1",port:5432}',
    },
    {
      name: "keeps unspaced sibling fields after an unquoted credential",
      cause: 'token=SYNTHETIC,user=bob,status=401 {secret:SYNTHETIC,"port":1}',
      expected: '[redacted],user=bob,status=401 {[redacted],"port":1}',
    },
    {
      name: "redacts every field of a compact object or list under a credential label",
      cause:
        '{"secrets":{"a":"SYNTHETIC","b":"SYNTHETIC"}} password=[{a:SYNTHETIC,b:SYNTHETIC}] ok',
      expected: "{[redacted] [redacted] ok",
    },
    {
      name: "keeps a plain assignment after a semicolon",
      cause: 'DB_PASSWORD=demo;PORT=1 DB_PASSWORD="demo";PORT=1 ./migrate',
      expected: "[redacted];PORT=1 [redacted];PORT=1 ./migrate",
    },
    {
      name: "redacts query parameters after a credential parameter",
      cause: "https://example.test/cb?token=SYNTHETIC&code=SYNTHETIC failed",
      expected: "https://example.test/cb?[redacted] failed",
    },
    {
      name: "collapses excess whitespace before applying the limit",
      cause: `start${" ".repeat(1500)}finding`,
      expected: "start finding",
    },
    {
      name: "keeps safe findings beyond 120 characters",
      cause: `reason: ${"safe ".repeat(30)}finding: verified`,
      expected: `reason: ${"safe ".repeat(30)}finding: verified`,
    },
  ])("$name in child failure causes", ({ cause, expected }) => {
    const sanitized = sanitizeFailedResult([makeChildFailure({ cause })]);
    expect(sanitized.childFailures?.[0]?.cause).toBe(expected);
  });

  test.each([
    {
      name: "separators after an unquoted credential",
      cause: `password=${";".repeat(100_000)}`,
    },
    {
      name: "separators after a quoted credential",
      cause: `password="demo"${"&".repeat(100_000)}`,
    },
    {
      name: "commas after an unquoted credential",
      cause: `password=${",".repeat(100_000)}`,
    },
    {
      name: "unlabeled comma parts after a quoted credential",
      cause: `password="demo"${",a".repeat(50_000)}`,
    },
    {
      name: "repeated sensitive terms after a separator",
      cause: `password=;${"secret".repeat(16_000)}`,
    },
  ])(
    "redacts a long run of $name without stalling",
    ({ cause }) => {
      const sanitized = sanitizeFailedResult([makeChildFailure({ cause })]);
      expect(sanitized.childFailures?.[0]?.cause).toBe("[redacted]");
    },
    1000,
  );

  test("preserves child failure cause and preview text at exact limits", () => {
    const exactCause = "c".repeat(1000);
    const exactPreview = "p".repeat(120);
    const sanitized = sanitizeFailedResult([
      makeChildFailure({
        cause: exactCause,
        lastToolPreview: exactPreview,
      }),
      makeChildFailure({
        cause: "d".repeat(1001),
        lastToolPreview: "q".repeat(121),
      }),
    ]);
    expect(sanitized.childFailures?.[0]).toMatchObject({
      cause: exactCause,
      lastToolPreview: exactPreview,
    });
    expect(sanitized.childFailures?.[1]?.cause).toBe(`${"d".repeat(999)}…`);
    expect(sanitized.childFailures?.[1]?.lastToolPreview).toBe(
      `${"q".repeat(119)}…`,
    );
  });

  test.each([
    {
      name: "a missing list",
      result: () => makeSingleResult({ verdict: "failed" }),
    },
    {
      name: "an empty list",
      result: () => makeSingleResult({ verdict: "failed", childFailures: [] }),
    },
    {
      name: "a live result without a verdict",
      result: () => makeSingleResult({ childFailures: [makeChildFailure()] }),
    },
    {
      name: "a favorable completion",
      result: () =>
        makeSingleResult({
          verdict: "favorable",
          childFailures: [makeChildFailure()],
        }),
    },
    {
      name: "an unfavorable completion",
      result: () =>
        makeSingleResult({
          verdict: "unfavorable",
          childFailures: [makeChildFailure()],
        }),
    },
  ])("omits childFailures for $name", ({ result }) => {
    const sanitized = sanitizeResultDetails(result(), false, undefined);
    expect(Object.hasOwn(sanitized, "childFailures")).toBe(false);
  });

  test("omits childFailures for a live result with a transient tool error", () => {
    const result = makeSingleResult({
      childFailures: [makeChildFailure()],
      messages: [toolResultMessage(true)],
    });
    expect(getResultTerminalStatus(result)).toBe("error");
    const sanitized = sanitizeResultDetails(result, false, undefined);
    expect(Object.hasOwn(sanitized, "childFailures")).toBe(false);
  });

  test.each([false, true])(
    "preserves projected child failures through display sanitization when debug is %p",
    (debug) => {
      const terminal = sanitizeResultDetails(
        makeSingleResult({
          verdict: "failed",
          stderr: "secret=abc123",
          messages: [assistantMessage([{ type: "text", text: "token=abc" }])],
          childFailures: [
            makeChildFailure({
              cause: `review ${"x".repeat(1100)} token=${"s".repeat(30)}`,
              lastToolPreview: `bash: ${"y".repeat(130)} password=hunter2`,
            }),
            makeChildFailure({
              cause: "**`bun check`**",
              lastToolPreview: "**`bun test`**",
            }),
            makeChildFailure({
              cause: JSON.stringify({
                password: "SYNTHETIC_PASSWORD",
                finding: `safe finding ${"z".repeat(1100)}`,
              }),
              lastToolPreview: JSON.stringify({
                password: "SYNTHETIC_PASSWORD",
                finding: `safe preview ${"w".repeat(200)}`,
              }),
            }),
          ],
        }),
        debug,
        undefined,
      );
      expect(terminal.childFailures).toHaveLength(3);
      expect(terminal.childFailures?.[1]).toEqual({
        agent: "reviewer",
        exitCode: 1,
        turns: 2,
        cause: "**`bun check`**",
        lastToolPreview: "**`bun test`**",
      });
      expect(terminal.childFailures?.[2]?.cause).toContain("safe finding");
      expect(terminal.childFailures?.[2]?.cause).not.toContain("SYNTHETIC");
      expect(terminal.childFailures?.[2]?.cause?.endsWith("…")).toBe(true);
      expect(terminal.childFailures?.[2]?.lastToolPreview).toContain(
        "safe preview",
      );
      expect(terminal.childFailures?.[2]?.lastToolPreview).not.toContain(
        "SYNTHETIC",
      );
      expect(terminal.childFailures?.[2]?.lastToolPreview?.endsWith("…")).toBe(
        true,
      );
      const published = sanitizeDetailsForDisplay(
        makeSubagentDetails([terminal]),
        debug,
      );
      expect(published.results[0]?.childFailures).toEqual(
        terminal.childFailures,
      );
    },
  );
});
