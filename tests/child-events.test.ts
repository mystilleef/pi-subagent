import { describe, expect, test } from "bun:test";
import {
  extractChildFailuresFromToolResultMessage,
  extractUsageTreeFromDetails,
  extractUsageTreeFromToolResultMessage,
  parseChildEventLine,
  TOOL_EXECUTION_UPDATE_EVENT,
} from "../src/child/child-events.js";
import { setupFixtureHooks } from "./fixtures.js";

setupFixtureHooks();

function known(line: string) {
  const r = parseChildEventLine(line);
  if (r.kind !== "known") throw new Error(`Expected known, got ${r.kind}`);
  return r;
}

/** Parses one known `tool_execution_update` record. */
function parseUpdate(
  toolName: string,
  partialResult: unknown,
  extra: Record<string, unknown> = {},
) {
  const { event } = known(
    JSON.stringify({
      type: TOOL_EXECUTION_UPDATE_EVENT,
      toolCallId: "tc-update",
      toolName,
      ...extra,
      partialResult,
    }),
  );
  if (event.type !== TOOL_EXECUTION_UPDATE_EVENT) {
    expect.unreachable("expected tool_execution_update");
  }
  return event;
}

function firstResult(result: unknown) {
  return { details: { results: [result] } };
}

describe("parseChildEventLine", () => {
  test.each([
    {
      type: "message_end",
      message: { role: "assistant", content: "hi" },
    },
    { type: "agent_settled", aborted: false },
    {
      type: "tool_execution_start",
      toolCallId: "tc-start",
      toolName: "subagent",
      args: { agent: "worker" },
    },
    {
      type: "tool_execution_end",
      toolCallId: "tc-end",
      toolName: "subagent",
      result: { content: [], details: {} },
      isError: false,
    },
  ])("keeps every wire field of a known $type event", (record) => {
    expect(known(JSON.stringify(record)).event as unknown).toEqual(record);
  });

  describe("tool_execution_update", () => {
    test.each<{
      name: string;
      toolName: string;
      partialResult: unknown;
      activity: Record<string, unknown>;
    }>([
      {
        name: "subagent with nested activity",
        toolName: "subagent",
        partialResult: firstResult({
          agent: "coder",
          instanceName: "instance-123",
          progress: {
            activeToolActivity: { toolName: "bash", inputSummary: "ls -la" },
          },
        }),
        activity: {
          toolName: "subagent",
          inputSummary: "subagent: coder",
          instanceName: "instance-123",
          child: { toolName: "bash", inputSummary: "ls -la" },
        },
      },
      ...[
        {},
        { activeToolActivity: null },
        "invalid-string",
        { activeToolActivity: { toolName: 42, inputSummary: "bash: ls" } },
      ].map((progress) => ({
        name: `subagent with progress ${JSON.stringify(progress)}`,
        toolName: "subagent",
        partialResult: firstResult({ agent: "coder", progress }),
        activity: { toolName: "subagent", inputSummary: "subagent: coder" },
      })),
      {
        name: "subagent with an empty agent",
        toolName: "subagent",
        partialResult: firstResult({ agent: "", task: "inspect the parser" }),
        activity: { toolName: "subagent", inputSummary: "subagent" },
      },
      ...[
        [],
        { content: [] },
        { details: null },
        { details: { other: "data" } },
        { details: { results: "not-an-array" } },
        { details: { results: [] } },
        firstResult(123),
        firstResult(null),
        firstResult({ agent: "worker" }),
      ].map((partialResult) => ({
        name: `other tool with ${JSON.stringify(partialResult)}`,
        toolName: "bash",
        partialResult,
        activity: { toolName: "bash", inputSummary: "bash" },
      })),
      {
        name: "other tool with nested activity",
        toolName: "bash",
        partialResult: firstResult({
          instanceName: "test-instance",
          progress: {
            activeToolActivity: { toolName: "read", inputSummary: "file.txt" },
          },
        }),
        activity: {
          toolName: "bash",
          inputSummary: "file.txt",
          instanceName: "test-instance",
          child: { toolName: "read", inputSummary: "file.txt" },
        },
      },
      ...[
        { toolName: "read" },
        { toolName: "read", inputSummary: "" },
        { toolName: "read", inputSummary: 42 },
      ].map((child) => ({
        name: `other tool with child ${JSON.stringify(child)}`,
        toolName: "bash",
        partialResult: firstResult({ progress: { activeToolActivity: child } }),
        activity: { toolName: "bash", inputSummary: "bash", child },
      })),
    ])(
      "derives activity for $name",
      ({ toolName, partialResult, activity }) => {
        const event = parseUpdate(toolName, partialResult);
        expect(event.toolName).toBe(toolName);
        expect(event.toolActivity as unknown).toEqual(activity);
      },
    );

    test("replaces client-supplied toolActivity with computed activity", () => {
      const event = parseUpdate(
        "subagent",
        {},
        { toolActivity: { toolName: "spoofed", inputSummary: "injected" } },
      );
      expect(event.toolActivity).toEqual({
        toolName: "subagent",
        inputSummary: "subagent",
      });
    });
  });
});

describe("parseChildEventLine invalid inputs", () => {
  test.each([
    { name: "empty string", line: "" },
    { name: "whitespace-only string", line: "   \t\n " },
    { name: "malformed JSON", line: "{not valid json" },
  ])("$name returns invalid", ({ line }) => {
    expect(parseChildEventLine(line)).toEqual({ kind: "invalid", line });
  });
});

describe("parseChildEventLine unknown events", () => {
  test.each([
    {
      name: "event without type field returns unknown",
      line: '{"data": "value"}',
    },
    {
      name: "event with non-string type returns unknown",
      line: '{"type": 123}',
    },
    { name: "non-object JSON returns unknown", line: '"just a string"' },
    { name: "array JSON returns unknown", line: "[1, 2, 3]" },
    { name: "null JSON returns unknown", line: "null" },
    {
      name: "tool_execution_start without toolCallId returns unknown",
      line: '{"type":"tool_execution_start","toolName":"subagent"}',
    },
    {
      name: "tool_execution_start with non-string toolCallId returns unknown",
      line: '{"type":"tool_execution_start","toolCallId":7,"toolName":"subagent"}',
    },
    {
      name: "tool_execution_start with non-string toolName returns unknown",
      line: '{"type":"tool_execution_start","toolCallId":"tc","toolName":7}',
    },
    {
      name: "tool_execution_end without toolCallId returns unknown",
      line: '{"type":"tool_execution_end","toolName":"bash","result":{}}',
    },
    {
      name: "tool_execution_end with non-string toolCallId returns unknown",
      line: '{"type":"tool_execution_end","toolCallId":7,"toolName":"bash","result":{}}',
    },
    {
      name: "tool_execution_end with non-string toolName returns unknown",
      line: '{"type":"tool_execution_end","toolCallId":"tc","toolName":7,"result":{}}',
    },
    {
      name: "tool_execution_end with non-object result returns unknown",
      line: '{"type":"tool_execution_end","toolCallId":"tc","toolName":"bash","result":"done"}',
    },
    {
      name: "tool_execution_end with null result returns unknown",
      line: '{"type":"tool_execution_end","toolCallId":"tc","toolName":"bash","result":null}',
    },
    {
      name: "tool_execution_update without toolCallId returns unknown",
      line: '{"type":"tool_execution_update","toolName":"subagent","partialResult":{}}',
    },
    {
      name: "tool_execution_update with non-string toolCallId returns unknown",
      line: '{"type":"tool_execution_update","toolCallId":7,"toolName":"subagent","partialResult":{}}',
    },
    {
      name: "tool_execution_update without toolName returns unknown",
      line: '{"type":"tool_execution_update","toolCallId":"tc","partialResult":{}}',
    },
    {
      name: "tool_execution_update with non-string toolName returns unknown",
      line: '{"type":"tool_execution_update","toolCallId":"tc","toolName":42,"partialResult":{}}',
    },
    {
      name: "tool_execution_update without partialResult returns unknown",
      line: '{"type":"tool_execution_update","toolCallId":"tc","toolName":"subagent"}',
    },
    {
      name: "tool_execution_update with null partialResult returns unknown",
      line: '{"type":"tool_execution_update","toolCallId":"tc","toolName":"subagent","partialResult":null}',
    },
    {
      name: "tool_execution_update with non-object partialResult returns unknown",
      line: '{"type":"tool_execution_update","toolCallId":"tc","toolName":"bash","partialResult":"done"}',
    },
  ])("$name", ({ line }) => {
    expect(parseChildEventLine(line)).toEqual({
      kind: "unknown",
      event: JSON.parse(line),
    });
  });
});

describe("parseChildEventLine known event types", () => {
  test.each([
    { type: "agent_end", messages: [], willRetry: false },
    { type: "session", id: "session-1", cwd: "/tmp" },
  ])("pi record $type the parent skips returns ignored", (record) => {
    expect(parseChildEventLine(JSON.stringify(record))).toEqual({
      kind: "ignored",
    });
  });

  test.each(["future_event", "toString"])(
    "type %s pi does not define returns unknown",
    (type) => {
      expect(parseChildEventLine(JSON.stringify({ type }))).toEqual({
        kind: "unknown",
        event: { type },
      });
    },
  );
});

describe("usageTree extraction from child events", () => {
  const sampleTree = {
    id: "child-1",
    agent: "worker",
    instanceName: "keen-fox",
    ordinal: 1,
    startedAt: 1_000,
    status: "running",
    usage: {
      input: 5,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0.01,
      turns: 1,
    },
    children: [],
  };

  const parsedEnd = (toolName: string, extra: Record<string, unknown> = {}) => {
    const parsed = known(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "tc-end",
        toolName,
        result: {
          content: [],
          details: { results: [], usageTree: sampleTree },
        },
        isError: false,
        ...extra,
      }),
    );
    if (parsed.event.type !== "tool_execution_end") {
      expect.unreachable("expected tool_execution_end");
    }
    return parsed.event;
  };

  test("extracts details usageTree from subagent end and ignores a spoofed top-level tree", () => {
    const event = parsedEnd("subagent", {
      usageTree: { id: "spoofed" },
    });
    expect(event.usageTree).toEqual(sampleTree);
  });

  test("ignores usage trees from non-subagent end events", () => {
    const event = parsedEnd("bash", { usageTree: sampleTree });
    expect(event.usageTree).toBeUndefined();
  });

  test("extracts details usageTree from subagent tool_execution_update while preserving toolActivity", () => {
    const event = parseUpdate("subagent", {
      details: {
        results: [
          {
            agent: "worker",
            progress: {
              activeToolActivity: { toolName: "bash", inputSummary: "ls" },
            },
          },
        ],
        usageTree: sampleTree,
      },
    });
    expect(event.toolActivity.toolName).toBe("subagent");
    expect(event.toolActivity.child?.inputSummary).toBe("ls");
    expect(event.usageTree).toEqual(sampleTree);
  });

  test("strips spoofed usageTree for non-subagent tool_execution_update", () => {
    const event = parseUpdate(
      "bash",
      { details: { results: [], usageTree: sampleTree } },
      { usageTree: sampleTree },
    );
    expect(event.usageTree).toBeUndefined();
  });

  test("omits usageTree when subagent details carry none", () => {
    const event = parseUpdate(
      "subagent",
      firstResult({ agent: "worker", usageTree: sampleTree }),
      { usageTree: sampleTree },
    );
    expect(event.usageTree).toBeUndefined();
  });

  test("retains malformed usageTree candidate for downstream validation", () => {
    const event = parseUpdate("subagent", {
      details: { results: [], usageTree: "corrupt" },
    });
    expect(event.usageTree).toBe("corrupt");
  });

  test.each([
    [null],
    ["bad"],
    [{ results: [] }],
    [Object.assign([], { usageTree: "x" })],
  ])("extractUsageTreeFromDetails returns undefined for %p", (details) => {
    expect(extractUsageTreeFromDetails(details)).toBeUndefined();
  });

  test.each([
    ["subagent toolResult", "toolResult", "subagent", sampleTree],
    ["non-subagent toolResult", "toolResult", "bash", undefined],
    ["non-toolResult role", "assistant", "subagent", undefined],
  ])(
    "extractUsageTreeFromToolResultMessage reads %s",
    (_label, role, toolName, expected) => {
      expect(
        extractUsageTreeFromToolResultMessage({
          role,
          toolName,
          details: { results: [], usageTree: sampleTree },
        }),
      ).toEqual(expected);
    },
  );

  test("extractUsageTreeFromToolResultMessage returns undefined for non-objects", () => {
    expect(extractUsageTreeFromToolResultMessage(null)).toBeUndefined();
  });

  test.each([
    [
      "non-toolResult role",
      {
        role: "assistant",
        toolName: "subagent",
        content: [{ type: "text", text: "(failed) Agent failed: broken" }],
        details: {
          results: [
            {
              agent: "reviewer",
              exitCode: 1,
              verdict: "failed",
              usage: { turns: 1 },
            },
          ],
        },
      },
    ],
    ["non-object", null],
    ...[
      {
        label: "favorable first result with forwarded childFailures",
        extra: { verdict: "favorable", exitCode: 0 },
      },
      {
        label: "unfavorable first result with forwarded childFailures",
        extra: { verdict: "unfavorable", exitCode: 0 },
      },
      {
        label: "aborted first result with forwarded childFailures",
        extra: { exitCode: 0, stopReason: "aborted" },
      },
    ].map(
      ({ label, extra }) =>
        [
          label,
          {
            role: "toolResult",
            toolName: "subagent",
            content: [{ type: "text", text: "done" }],
            details: {
              results: [
                {
                  agent: "reviewer",
                  usage: { turns: 1 },
                  childFailures: [
                    {
                      agent: "explorer",
                      exitCode: 1,
                      turns: 1,
                      cause: "Agent failed: broken",
                    },
                  ],
                  ...extra,
                },
              ],
            },
          },
        ] as const,
    ),
  ])(
    "extractChildFailuresFromToolResultMessage returns undefined for %s",
    (_label, message) => {
      expect(
        extractChildFailuresFromToolResultMessage(message),
      ).toBeUndefined();
    },
  );
});

describe("ToolActivity ordinal extraction", () => {
  const parseActivity = (details: Record<string, unknown>) =>
    parseUpdate("subagent", { details }).toolActivity;

  test.each([
    { name: "the nested record", ordinal: 3, expected: 3 },
    { name: "the usageTree root as fallback", tree: 2, expected: 2 },
    {
      name: "the nested record over the usageTree root",
      ordinal: 5,
      tree: 2,
      expected: 5,
    },
    {
      name: "the safe-integer maximum",
      ordinal: Number.MAX_SAFE_INTEGER,
      expected: Number.MAX_SAFE_INTEGER,
    },
  ])("extracts ordinal from $name", ({ ordinal, tree, expected }) => {
    const activity = parseActivity({
      results: [{ agent: "build", instanceName: "brave-otter", ordinal }],
      usageTree: { ordinal: tree },
    });
    expect(activity.ordinal).toBe(expected);
    expect(activity.instanceName).toBe("brave-otter");
  });

  test.each([0, -1, 1.5, "2", null, Number.MAX_SAFE_INTEGER + 1])(
    "omits invalid ordinal %p preserving instance annotation",
    (ordinal) => {
      const activity = parseActivity({
        results: [{ agent: "build", instanceName: "brave-otter", ordinal }],
      });
      expect(activity.ordinal).toBeUndefined();
      expect(activity.instanceName).toBe("brave-otter");
    },
  );

  test.each(["", 42])(
    "omits invalid instance name %p preserving ordinal",
    (instanceName) => {
      const activity = parseActivity({
        results: [{ agent: "build", instanceName, ordinal: 3 }],
      });
      expect(activity).not.toHaveProperty("instanceName");
      expect(activity.ordinal).toBe(3);
    },
  );

  test.each([
    { treeOrdinal: 2, expected: { ordinal: 2 } },
    { treeOrdinal: 0, expected: {} },
    { treeOrdinal: "3", expected: {} },
  ])(
    "applies usageTree root ordinal $treeOrdinal to fallback activity when results are empty",
    ({ treeOrdinal, expected }) => {
      expect(
        parseActivity({ results: [], usageTree: { ordinal: treeOrdinal } }),
      ).toEqual({
        toolName: "subagent",
        inputSummary: "subagent",
        ...expected,
      });
    },
  );
});
