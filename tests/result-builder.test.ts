import { describe, expect, test } from "bun:test";
import type {
  AssistantMessage,
  JsonObject,
  Message,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { RuntimeResult } from "../src/child/result-builder.js";
import {
  addMessageToResult,
  initRuntimeResult,
} from "../src/child/result-builder.js";
import {
  type ChildFailure,
  type SingleResult,
  SUBAGENT_TOOL_NAME,
  TOOL_RESULT_FAILED_MESSAGE,
} from "../src/shared/types.js";
import {
  assistantMessage,
  makeChildFailure,
  makeSingleResult,
  makeSubagentDetails,
  setupFixtureHooks,
} from "./fixtures.js";

setupFixtureHooks();

function makeResult(model?: string): RuntimeResult {
  return initRuntimeResult("agent", "user", "task", model ?? "display-model");
}

function makeAssistantMessage(
  content: AssistantMessage["content"],
  overrides: Partial<Omit<AssistantMessage, "role" | "content">> = {},
): Message {
  return { ...assistantMessage(content), ...overrides };
}

function makeTextMessage(text: string): Message {
  return makeAssistantMessage([{ type: "text", text }]);
}

function makeToolCallMessage(name: string, args: JsonObject): Message {
  return makeAssistantMessage([
    { type: "toolCall", id: "tc-1", name, arguments: args },
  ]);
}

interface ToolResultOptions {
  toolName?: string;
  content?: ToolResultMessage["content"];
  details?: unknown;
}

function textContent(text: string): ToolResultMessage["content"] {
  return [{ type: "text", text }];
}

function makeToolResultMessage(
  isError: boolean,
  options: ToolResultOptions = {},
): Message {
  return {
    role: "toolResult",
    toolCallId: "tc-1",
    toolName: options.toolName ?? "test",
    isError,
    content: options.content ?? textContent("tool output"),
    timestamp: 0,
    ...(options.details === undefined
      ? {}
      : {
          details: options.details as NonNullable<ToolResultMessage["details"]>,
        }),
  };
}

describe("runtime finalOutput construction invariants", () => {
  test("initRuntimeResult starts with empty finalOutput", () => {
    const result = makeResult();
    expect(result.finalOutput).toBe("");
    expect(result.messages).toHaveLength(0);
  });

  test("addMessageToResult updates finalOutput from assistant text", () => {
    const result = makeResult();
    addMessageToResult(result, makeTextMessage("first"));
    expect(result.finalOutput).toBe("first");
    addMessageToResult(result, makeTextMessage("second"));
    expect(result.finalOutput).toBe("second");
  });

  test("addMessageToResult updates finalOutput when assistant text follows a tool call", () => {
    const result = makeResult();
    addMessageToResult(result, makeToolCallMessage("bash", { command: "ls" }));
    expect(result.finalOutput).toBe("");
    addMessageToResult(result, makeTextMessage("done"));
    expect(result.finalOutput).toBe("done");
  });

  test("addMessageToResult keeps finalOutput empty for tool-only complete outcome", () => {
    const result = makeResult();
    addMessageToResult(
      result,
      makeToolCallMessage("complete", { outcome: "Completed" }),
    );
    expect(result.finalOutput).toBe("");
    addMessageToResult(result, makeToolResultMessage(false));
    expect(result.finalOutput).toBe("");
  });

  test("addMessageToResult truncates finalOutput to configured output limits", () => {
    process.env.PI_SUBAGENT_MAX_OUTPUT_LINES = "2";
    process.env.PI_SUBAGENT_MAX_OUTPUT_BYTES = "100000";
    try {
      const result = makeResult();
      const long = "line1\nline2\nline3";
      addMessageToResult(result, makeTextMessage(long));
      expect(result.finalOutput).toContain("[TRUNCATED:");
      expect(result.finalOutput).toContain("line1");
      expect(result.finalOutput).not.toContain("line3");
    } finally {
      delete process.env.PI_SUBAGENT_MAX_OUTPUT_LINES;
      delete process.env.PI_SUBAGENT_MAX_OUTPUT_BYTES;
    }
  });

  test("addMessageToResult records toolResult errors and assistant error messages", () => {
    const result = makeResult();
    addMessageToResult(result, makeToolResultMessage(true));
    expect(result.errorMessage).toBe(TOOL_RESULT_FAILED_MESSAGE);
    addMessageToResult(result, makeTextMessage("retry"));
    expect(result.errorMessage).toBeUndefined();
    addMessageToResult(
      result,
      makeAssistantMessage([{ type: "text", text: "api error" }], {
        errorMessage: "provider error",
      }),
    );
    expect(result.errorMessage).toBe("provider error");
  });

  test.each([
    { action: "clears", stopReason: "stop", expected: undefined },
    { action: "clears", stopReason: "toolUse", expected: undefined },
    { action: "keeps", stopReason: "error", expected: "provider error" },
    { action: "keeps", stopReason: "aborted", expected: "provider error" },
  ])(
    "addMessageToResult $action a provider error when a $stopReason response follows",
    ({ stopReason, expected }) => {
      const result = makeResult();
      for (const message of [
        { stopReason: "error", errorMessage: "provider error" },
        { stopReason },
      ] as const) {
        addMessageToResult(result, makeAssistantMessage([], message));
      }
      expect(result.errorMessage).toBe(expected);
    },
  );

  test.each<{
    name: string;
    messages: Message[];
    expected: string | undefined;
  }>([
    {
      name: "keeps a provider error when a user message follows",
      messages: [
        makeAssistantMessage([], {
          stopReason: "error",
          errorMessage: "provider error",
        }),
        { role: "user", content: "continue", timestamp: 0 },
      ],
      expected: "provider error",
    },
    {
      name: "clears a generic tool failure when a user message follows",
      messages: [
        makeToolResultMessage(true),
        { role: "user", content: "continue", timestamp: 0 },
      ],
      expected: undefined,
    },
    {
      name: "clears a generic tool failure when an errored response omits its message",
      messages: [
        makeToolResultMessage(true),
        makeAssistantMessage([], { stopReason: "error" }),
      ],
      expected: undefined,
    },
  ])("addMessageToResult $name", ({ messages, expected }) => {
    const result = makeResult();
    for (const message of messages) addMessageToResult(result, message);
    expect(result.errorMessage).toBe(expected);
  });

  test("addMessageToResult keeps the last stop reason when a later response omits one", () => {
    const result = makeResult();
    const unstopped = makeTextMessage("continued");
    Reflect.deleteProperty(unstopped, "stopReason");
    addMessageToResult(
      result,
      makeAssistantMessage([], { stopReason: "length" }),
    );
    addMessageToResult(result, unstopped);
    expect(result.stopReason).toBe("length");
  });
});

function makeFailedChild(overrides: Partial<SingleResult> = {}): SingleResult {
  return makeSingleResult({
    agent: "reviewer",
    exitCode: 1,
    verdict: "failed",
    ...overrides,
  });
}

function makeChildUsage(turns: number): SingleResult["usage"] {
  return { ...makeSingleResult().usage, turns };
}

function makeSubagentToolResult(
  isError: boolean,
  options: Omit<ToolResultOptions, "toolName"> = {},
): Message {
  return makeToolResultMessage(isError, {
    ...options,
    toolName: SUBAGENT_TOOL_NAME,
  });
}

function makeNestedFailureMessage(
  childResult: SingleResult,
  options: {
    content?: ToolResultMessage["content"];
    isError?: boolean;
    details?: Record<string, unknown>;
  } = {},
): Message {
  const details: Record<string, unknown> = {
    ...makeSubagentDetails([childResult]),
    ...options.details,
  };
  return makeSubagentToolResult(options.isError ?? false, {
    content: options.content ?? textContent("(failed) Agent failed: broken"),
    details,
  });
}

function makeDirectFailureMessage(failure: ChildFailure): Message {
  return makeNestedFailureMessage(
    makeFailedChild({
      agent: failure.agent,
      exitCode: failure.exitCode,
      usage: makeChildUsage(failure.turns),
      ...(failure.instanceName !== undefined && {
        instanceName: failure.instanceName,
      }),
      ...(failure.ordinal !== undefined && { ordinal: failure.ordinal }),
      ...(failure.stopReason !== undefined && {
        stopReason: failure.stopReason,
      }),
      ...(failure.durationMs !== undefined && {
        durationMs: failure.durationMs,
      }),
      ...(failure.lastToolPreview !== undefined && {
        progress: {
          toolCalls: [],
          lastToolPreview: failure.lastToolPreview,
        },
      }),
    }),
    { content: textContent(`(failed) ${failure.cause}`) },
  );
}

function makeForwardedFailureMessage(failures: ChildFailure[]): Message {
  return makeNestedFailureMessage(
    makeFailedChild({ childFailures: failures }),
    {
      content: textContent(
        "(failed) Agent failed: wrapper reason\n\nNested failure:\n- wrapper section",
      ),
    },
  );
}

function accumulateChildFailures(
  ...messages: Message[]
): ChildFailure[] | undefined {
  const result = makeResult();
  for (const message of messages) addMessageToResult(result, message);
  return result.childFailures;
}

describe("nested child failure accumulation", () => {
  test.each([
    { isError: false, errorMessage: undefined },
    { isError: true, errorMessage: TOOL_RESULT_FAILED_MESSAGE },
  ])(
    "projects a failed first result into a leaf record from content when isError is $isError",
    ({ isError, errorMessage }) => {
      const result = makeResult();
      const child = makeFailedChild({
        agent: "reviewer",
        instanceName: "able-falcon",
        ordinal: 2,
        exitCode: 1,
        usage: makeChildUsage(5),
        stopReason: "stop",
        durationMs: 900,
        errorMessage: "Agent failed: missing spec",
        stderr: "",
        progress: {
          toolCalls: [],
          lastToolPreview: "bash: bun test",
        },
      });
      addMessageToResult(
        result,
        makeNestedFailureMessage(child, {
          content: textContent(
            "(failed) Agent failed: missing spec\n\nFindings: missing test",
          ),
          isError,
        }),
      );
      expect(result.childFailures).toEqual([
        {
          agent: "reviewer",
          exitCode: 1,
          turns: 5,
          cause: "Agent failed: missing spec\n\nFindings: missing test",
          instanceName: "able-falcon",
          ordinal: 2,
          stopReason: "stop",
          lastToolPreview: "bash: bun test",
          durationMs: 900,
        },
      ]);
      expect(result.finalOutput).toBe("");
      expect(result.errorMessage).toBe(errorMessage);
      expect(result.usage.turns).toBe(0);
    },
  );

  test.each([
    { name: "only the consumed fields", extra: {} },
    { name: "a blank errorMessage", extra: { errorMessage: " " } },
  ])("projects a failed first result carrying $name", ({ extra }) => {
    const accumulated = accumulateChildFailures(
      makeSubagentToolResult(false, {
        content: textContent("(failed) Agent failed: minimal"),
        details: {
          results: [
            {
              agent: "reviewer",
              exitCode: 1,
              verdict: "failed",
              usage: { turns: 2 },
              ...extra,
            },
          ],
        },
      }),
    );
    expect(accumulated).toEqual([
      {
        agent: "reviewer",
        exitCode: 1,
        turns: 2,
        cause: "Agent failed: minimal",
      },
    ]);
  });

  test("falls back to the usage tree ordinal when the failed result omits one", () => {
    const accumulated = accumulateChildFailures(
      makeNestedFailureMessage(makeFailedChild(), {
        details: { usageTree: { ordinal: 3 } },
      }),
    );
    expect(accumulated?.[0]?.ordinal).toBe(3);
  });

  test("ignores lastToolPreview when failed child progress is not a plain record", () => {
    const progress = Object.assign([], { lastToolPreview: "bash: leak" });
    const child = makeFailedChild({
      progress: progress as unknown as SingleResult["progress"],
    });
    const accumulated = accumulateChildFailures(
      makeNestedFailureMessage(child),
    );
    expect(accumulated).toEqual([
      {
        agent: "reviewer",
        exitCode: 1,
        turns: 0,
        cause: "Agent failed: broken",
      },
    ]);
  });

  test.each([
    {
      kind: "provider error",
      child: makeFailedChild({
        exitCode: 0,
        stopReason: "error",
        errorMessage: undefined,
        stderr: "",
      }),
      text: "(failed) Agent error: upstream timeout\n\npartial work",
      expected: {
        agent: "reviewer",
        exitCode: 0,
        turns: 0,
        cause: "Agent error: upstream timeout\n\npartial work",
        stopReason: "error",
      },
    },
    {
      kind: "crash",
      child: makeFailedChild({
        exitCode: 1,
        errorMessage: undefined,
        stderr: "",
      }),
      text: "(failed) Agent failed: spawn ENOENT\n\nstack trace",
      expected: {
        agent: "reviewer",
        exitCode: 1,
        turns: 0,
        cause: "Agent failed: spawn ENOENT\n\nstack trace",
      },
    },
    {
      kind: "setup error",
      child: makeFailedChild({
        exitCode: 1,
        errorMessage: undefined,
        stderr: "",
      }),
      text: "(failed) Agent failed: unknown agent",
      expected: {
        agent: "reviewer",
        exitCode: 1,
        turns: 0,
        cause: "Agent failed: unknown agent",
      },
    },
  ])(
    "keeps $kind content as cause when stderr is blank and errorMessage is absent",
    ({ child, text, expected }) => {
      const accumulated = accumulateChildFailures(
        makeNestedFailureMessage(child, {
          content: textContent(text),
        }),
      );
      expect(accumulated).toEqual([expected]);
    },
  );

  test("keeps a failure whose optional fields and transcript hold unfamiliar shapes", () => {
    const firstResult = {
      ...makeFailedChild(),
      stopReason: {},
      messages: [null, { role: "compactionSummary", summary: "earlier work" }],
    };
    const accumulated = accumulateChildFailures(
      makeSubagentToolResult(false, {
        content: textContent("(failed) Agent failed: broken"),
        details: { results: [firstResult] },
      }),
    );
    expect(accumulated).toEqual([
      {
        agent: "reviewer",
        exitCode: 1,
        turns: 0,
        cause: "Agent failed: broken",
      },
    ]);
  });

  test("keeps forwarded leaves when the failed wrapper lacks its own identity", () => {
    const leaf = makeChildFailure({ agent: "explorer" });
    const child = makeFailedChild({ agent: "", childFailures: [leaf] });
    const accumulated = accumulateChildFailures(
      makeNestedFailureMessage(child),
    );
    expect(accumulated).toEqual([leaf]);
  });

  test.each([
    {
      name: "unprefixed text",
      text: "Agent failed: reason",
      cause: "Agent failed: reason",
    },
    {
      name: "an inner prefix",
      text: "reason (failed) later",
      cause: "reason (failed) later",
    },
    {
      name: "a repeated prefix",
      text: "(failed) (failed) reason",
      cause: "(failed) reason",
    },
    {
      name: "whitespace after the prefix",
      text: "(failed)   \n\t",
      cause: "(no output)",
    },
    {
      name: "leading whitespace before the prefix",
      text: "  (failed) reason  ",
      cause: "reason",
    },
    { name: "blank text", text: "   \n", cause: "(no output)" },
  ])(
    "strips only the leading (failed) prefix from $name",
    ({ text, cause }) => {
      const accumulated = accumulateChildFailures(
        makeNestedFailureMessage(makeFailedChild(), {
          content: textContent(text),
        }),
      );
      expect(accumulated?.[0]?.cause).toBe(cause);
    },
  );

  test.each<{ name: string; content: ToolResultMessage["content"] }>([
    { name: "empty content", content: [] },
    {
      name: "non-text content",
      content: [{ type: "image", data: "x", mimeType: "image/png" }],
    },
    {
      name: "non-array content",
      content: 42 as unknown as ToolResultMessage["content"],
    },
  ])("uses (no output) when the tool result has $name", ({ content }) => {
    const accumulated = accumulateChildFailures(
      makeNestedFailureMessage(makeFailedChild(), { content }),
    );
    expect(accumulated?.[0]?.cause).toBe("(no output)");
  });

  test("uses (no output) when the tool result omits content", () => {
    const message = makeSubagentToolResult(false, {
      details: makeSubagentDetails([makeFailedChild()]),
    });
    Reflect.deleteProperty(message, "content");
    const accumulated = accumulateChildFailures(message);
    expect(accumulated?.[0]?.cause).toBe("(no output)");
  });

  test.each([
    {
      name: "non-text and malformed parts",
      skipped: [
        null,
        { type: "image", data: "x", mimeType: "image/png" },
        { type: "text", text: 42 },
      ],
    },
    {
      name: "a non-text part carrying a text field",
      skipped: [{ type: "thinking", thinking: "plan", text: "not a cause" }],
    },
  ])(
    "joins text parts in tool result content while skipping $name",
    ({ skipped }) => {
      const content = [
        ...skipped,
        { type: "text", text: "(failed) first line" },
        { type: "text", text: "second line" },
      ] as unknown as ToolResultMessage["content"];
      const accumulated = accumulateChildFailures(
        makeNestedFailureMessage(makeFailedChild(), { content }),
      );
      expect(accumulated?.[0]?.cause).toBe("first line\nsecond line");
    },
  );

  test.each<{ name: string; message: Message }>([
    {
      name: "another tool",
      message: makeToolResultMessage(false, {
        toolName: "bash",
        details: makeSubagentDetails([makeFailedChild()]),
      }),
    },
    {
      name: "absent details",
      message: makeSubagentToolResult(false),
    },
    {
      name: "null details",
      message: makeSubagentToolResult(false, { details: null }),
    },
    {
      name: "details without results",
      message: makeSubagentToolResult(false, { details: {} }),
    },
    {
      name: "non-array results",
      message: makeSubagentToolResult(false, { details: { results: "bad" } }),
    },
    {
      name: "array-like results",
      message: makeSubagentToolResult(false, {
        details: { results: { 0: makeFailedChild() } },
      }),
    },
    {
      name: "empty results",
      message: makeSubagentToolResult(false, { details: { results: [] } }),
    },
    {
      name: "a null first result",
      message: makeSubagentToolResult(false, { details: { results: [null] } }),
    },
    {
      name: "a non-object first result",
      message: makeSubagentToolResult(false, { details: { results: ["bad"] } }),
    },
    {
      name: "an isError flag with a favorable result",
      message: makeSubagentToolResult(true, {
        details: makeSubagentDetails([
          makeFailedChild({ verdict: "favorable", exitCode: 0 }),
        ]),
      }),
    },
    {
      name: "isError alone",
      message: makeSubagentToolResult(true, {
        content: textContent("(failed) Agent failed: x"),
      }),
    },
    {
      name: "an unfavorable first result",
      message: makeNestedFailureMessage(
        makeFailedChild({ verdict: "unfavorable" }),
      ),
    },
    {
      name: "an aborted first result",
      message: makeNestedFailureMessage(
        makeFailedChild({ verdict: undefined, stopReason: "aborted" }),
      ),
    },
  ])("adds no child failure for $name", ({ message }) => {
    const accumulated = accumulateChildFailures(message);
    expect(accumulated).toBeUndefined();
  });

  test("ignores later failures when the first result is not an error", () => {
    const accumulated = accumulateChildFailures(
      makeSubagentToolResult(false, {
        content: textContent("(failed) Agent failed: later"),
        details: {
          results: [
            makeFailedChild({ verdict: "favorable", exitCode: 0 }),
            makeFailedChild(),
          ],
        },
      }),
    );
    expect(accumulated).toBeUndefined();
  });

  test.each<{ name: string; overrides: Record<string, unknown> }>([
    { name: "missing agent", overrides: { agent: undefined } },
    { name: "blank agent", overrides: { agent: "  " } },
    { name: "string exit code", overrides: { exitCode: "1" } },
    { name: "negative exit code", overrides: { exitCode: -1 } },
    { name: "missing usage", overrides: { usage: undefined } },
    { name: "non-record usage", overrides: { usage: "bad" } },
    { name: "missing turns", overrides: { usage: {} } },
    {
      name: "string turns",
      overrides: {
        usage: { ...makeFailedChild().usage, turns: "2" },
      },
    },
    {
      name: "negative turns",
      overrides: {
        usage: { ...makeFailedChild().usage, turns: -1 },
      },
    },
    { name: "unknown verdict", overrides: { verdict: "error" } },
    { name: "numeric verdict", overrides: { verdict: 42 } },
  ])("ignores malformed first result: $name", ({ overrides }) => {
    const firstResult = {
      ...makeFailedChild(),
      ...overrides,
    };
    const accumulated = accumulateChildFailures(
      makeSubagentToolResult(false, {
        content: textContent("(failed) Agent failed: broken"),
        details: { results: [firstResult] },
      }),
    );
    expect(accumulated).toBeUndefined();
  });

  test.each([
    { name: "empty", childFailures: [] },
    { name: "all invalid", childFailures: [null] },
    { name: "not an array", childFailures: "bad" },
    {
      name: "a record with a numeric cause",
      childFailures: [{ ...makeChildFailure(), cause: 42 }],
    },
  ])(
    "falls back to direct child failure when forwarded childFailures is $name",
    ({ childFailures }) => {
      const child = makeFailedChild({
        childFailures: childFailures as unknown as ChildFailure[],
      });
      const accumulated = accumulateChildFailures(
        makeNestedFailureMessage(child, {
          content: textContent("(failed) direct cause"),
        }),
      );
      expect(accumulated).toEqual([
        {
          agent: "reviewer",
          exitCode: 1,
          turns: 0,
          cause: "direct cause",
        },
      ]);
    },
  );

  test("keeps valid forwarded child failures while dropping malformed entries", () => {
    const valid = makeChildFailure({
      agent: "explorer",
      cause: "missing file",
    });
    const child = makeFailedChild({
      childFailures: [null, valid] as unknown as ChildFailure[],
    });
    const accumulated = accumulateChildFailures(
      makeNestedFailureMessage(child),
    );
    expect(accumulated).toEqual([valid]);
  });

  test("substitutes forwarded child failures for a failed child carrying leaves", () => {
    const leafOne = {
      agent: "explorer",
      exitCode: 1,
      turns: 3,
      cause: "Agent failed: missing doc",
      instanceName: "brave-otter",
      ordinal: 1,
      stopReason: "error",
      lastToolPreview: "read: docs/missing.md",
      durationMs: 400,
      finalOutput: "raw transcript",
      stderr: "secret=abc",
      messages: [{ role: "assistant", content: "raw" }],
      verdict: "favorable",
      usage: { input: 1 },
    };
    const leafTwo = {
      agent: "reviewer",
      exitCode: 1,
      turns: 2,
      cause: "setup failed",
    };
    const snapshot = structuredClone([leafOne, leafTwo]);
    const child = makeFailedChild({
      childFailures: [leafOne, leafTwo],
    });
    const accumulated = accumulateChildFailures(
      makeNestedFailureMessage(child, {
        content: textContent(
          "(failed) Agent failed: wrapper reason\n\nNested failure:\n- explorer: wrapper section",
        ),
      }),
    );
    expect(accumulated).toEqual([
      {
        agent: "explorer",
        exitCode: 1,
        turns: 3,
        cause: "Agent failed: missing doc",
        instanceName: "brave-otter",
        ordinal: 1,
        stopReason: "error",
        lastToolPreview: "read: docs/missing.md",
        durationMs: 400,
      },
      leafTwo,
    ]);
    expect([leafOne, leafTwo]).toEqual(snapshot);
  });

  test("accumulates mixed direct and forwarded failures in receipt order and evicts the oldest", () => {
    const first = makeChildFailure({ agent: "first" });
    const second = makeChildFailure({
      agent: "explorer",
      cause: "Agent failed: missing doc",
    });
    const third = makeChildFailure({
      agent: "scout",
      turns: 4,
      cause: "Agent failed: setup",
    });
    const fourth = makeChildFailure({ agent: "fourth" });
    const accumulated = accumulateChildFailures(
      makeDirectFailureMessage(first),
      makeForwardedFailureMessage([second, third]),
      makeDirectFailureMessage(fourth),
    );
    expect(accumulated).toEqual([second, third, fourth]);
  });

  test("caps a single forwarded batch of five distinct failures to the last three", () => {
    const failures = ["f1", "f2", "f3", "f4", "f5"].map((agent) =>
      makeChildFailure({ agent }),
    );
    const accumulated = accumulateChildFailures(
      makeForwardedFailureMessage(failures),
    );
    expect(accumulated).toEqual(failures.slice(-3));
  });

  test.each([
    {
      name: "across direct and forwarded messages",
      messages: [
        makeDirectFailureMessage(makeChildFailure()),
        makeForwardedFailureMessage([makeChildFailure(), makeChildFailure()]),
        makeDirectFailureMessage(makeChildFailure()),
      ],
    },
    {
      name: "within the first forwarded message",
      messages: [
        makeForwardedFailureMessage([makeChildFailure(), makeChildFailure()]),
      ],
    },
  ])("collapses consecutive identical failures $name", ({ messages }) => {
    expect(accumulateChildFailures(...messages)).toEqual([makeChildFailure()]);
  });

  test.each<{ field: string; variant: ChildFailure }>([
    { field: "agent", variant: makeChildFailure({ agent: "explorer" }) },
    { field: "exitCode", variant: makeChildFailure({ exitCode: 2 }) },
    { field: "turns", variant: makeChildFailure({ turns: 5 }) },
    {
      field: "cause",
      variant: makeChildFailure({ cause: "Agent failed: other" }),
    },
    {
      field: "instanceName",
      variant: makeChildFailure({ instanceName: "calm-elk" }),
    },
    { field: "ordinal", variant: makeChildFailure({ ordinal: 2 }) },
    { field: "stopReason", variant: makeChildFailure({ stopReason: "error" }) },
    {
      field: "lastToolPreview",
      variant: makeChildFailure({ lastToolPreview: "bash: ls" }),
    },
    { field: "durationMs", variant: makeChildFailure({ durationMs: 10 }) },
  ])("keeps adjacent failures that differ only by $field", ({ variant }) => {
    const base = makeChildFailure();
    const accumulated = accumulateChildFailures(
      makeDirectFailureMessage(base),
      makeDirectFailureMessage(variant),
    );
    expect(accumulated).toEqual([base, variant]);
  });

  test("keeps nonadjacent repeated failures in receipt order", () => {
    const first = makeChildFailure({ agent: "first" });
    const second = makeChildFailure({ agent: "second" });
    const accumulated = accumulateChildFailures(
      makeDirectFailureMessage(first),
      makeDirectFailureMessage(second),
      makeDirectFailureMessage(first),
    );
    expect(accumulated).toEqual([first, second, first]);
  });

  test("keeps a duplicate of the last retained failure from evicting older entries", () => {
    const a = makeChildFailure({ agent: "a" });
    const b = makeChildFailure({ agent: "b" });
    const c = makeChildFailure({ agent: "c" });
    const accumulated = accumulateChildFailures(
      ...[a, b, c, c].map(makeDirectFailureMessage),
    );
    expect(accumulated).toEqual([a, b, c]);
  });

  test("keeps parent assistant text, error recovery and turn count independent", () => {
    const result = makeResult();
    const failure = makeChildFailure({ cause: "Agent failed: child" });
    addMessageToResult(result, makeTextMessage("parent summary"));
    addMessageToResult(
      result,
      makeAssistantMessage([], {
        stopReason: "error",
        errorMessage: "provider error",
      }),
    );
    addMessageToResult(result, makeDirectFailureMessage(failure));
    expect(result.finalOutput).toBe("parent summary");
    expect(result.errorMessage).toBe("provider error");
    expect(result.usage.turns).toBe(2);
    expect(result.childFailures).toEqual([failure]);
    addMessageToResult(result, makeTextMessage("recovered"));
    expect(result.errorMessage).toBeUndefined();
    expect(result.finalOutput).toBe("recovered");
    expect(result.usage.turns).toBe(3);
    expect(result.childFailures).toHaveLength(1);
  });

  test("keeps accumulated child failures when a later non-failure tool result arrives", () => {
    const result = makeResult();
    const failure = makeChildFailure({ cause: "Agent failed: child" });
    addMessageToResult(result, makeDirectFailureMessage(failure));
    addMessageToResult(result, makeToolResultMessage(true, { content: [] }));
    expect(result.errorMessage).toBe(TOOL_RESULT_FAILED_MESSAGE);
    addMessageToResult(result, makeToolResultMessage(false, { content: [] }));
    expect(result.errorMessage).toBeUndefined();
    expect(result.childFailures).toEqual([failure]);
  });
});
