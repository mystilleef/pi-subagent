import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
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
  sanitizeDetailsForDisplay,
  sanitizeResultDetails,
} from "../src/progress/result-details.js";
import {
  type SingleResult,
  type SubagentDetails,
  type SubagentToolResult,
  TOOL_RESULT_FAILED_MESSAGE,
  type UsageInstanceNode,
} from "../src/shared/types.js";
import { makeSingleResult, makeSubagentDetails } from "./fixtures.js";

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
  expect(messageJson).not.toContain("abc123");
  expect(messageJson).not.toContain("hunter2");
  expect(messageJson).toContain("[redacted] launch [redacted]");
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
