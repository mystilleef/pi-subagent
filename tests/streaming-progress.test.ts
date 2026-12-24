import { describe, expect, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
import { runSingleAgent } from "../src/child/process.js";
import { makeEmitUpdate } from "../src/child/streaming-progress.js";
import {
  createProgressState,
  getProgressState,
} from "../src/progress/progress-state.js";
import { patchProgressFromDetails } from "../src/progress/result-details.js";
import type { SubagentDetails, ToolActivity } from "../src/shared/types.js";
import {
  emitAgentEnd,
  emitBashToolCall,
  emitMessageEnd,
  emitToolExecutionEnd,
  emitToolExecutionStart,
  hangAgent,
  makeAssistantMessage,
  makeRuntimeResult,
  makeSubagentDetails,
  makeSubagentToolUpdateLine,
  setupHooks,
  setupTest,
  shellQuote,
  toolResultMessage,
} from "./helpers.js";

function makeToolCallMessage(
  toolName: string,
  args: Record<string, unknown>,
  id = "tc-1",
): Message {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id, name: toolName, arguments: args }],
  } as Message;
}

setupHooks();

type EmitUpdate = ReturnType<typeof makeEmitUpdate>;

function startCall(
  emitUpdate: EmitUpdate,
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown> = {},
): void {
  emitUpdate({ kind: "start", toolCallId, toolName, args });
}

test.each<{
  update: string;
  toolActivity: ToolActivity;
  expected: ToolActivity;
}>([
  {
    update: "the bare tool name",
    toolActivity: { toolName: "subagent", inputSummary: "subagent" },
    expected: { toolName: "subagent", inputSummary: "subagent: builder" },
  },
  {
    update: "an empty summary",
    toolActivity: { toolName: "subagent", inputSummary: "" },
    expected: { toolName: "subagent", inputSummary: "subagent: builder" },
  },
  {
    update: "a child without a summary",
    toolActivity: {
      toolName: "subagent",
      child: { toolName: "bash", inputSummary: "bash: ls" },
    },
    expected: {
      toolName: "subagent",
      inputSummary: "subagent: builder",
      child: { toolName: "bash", inputSummary: "bash: ls" },
    },
  },
])(
  "makeEmitUpdate resolves an open call's summary from an update carrying $update",
  ({ toolActivity, expected }) => {
    const result = makeRuntimeResult();
    const emitUpdate = makeEmitUpdate(result, undefined, makeSubagentDetails);
    startCall(emitUpdate, "tc-1", "subagent", { agent: "builder" });

    emitUpdate({ kind: "update", toolCallId: "tc-1", toolActivity });

    expect(result.progress?.activeToolActivity).toEqual(expected);
  },
);

test("makeEmitUpdate keeps an open call when a tool result arrives", () => {
  const result = makeRuntimeResult();
  result.messages.push(
    makeToolCallMessage("subagent", { agent: "build", task: "compile" }),
  );
  const emitUpdate = makeEmitUpdate(result, undefined, makeSubagentDetails);
  startCall(emitUpdate, "tc-1", "subagent", { agent: "build" });
  emitUpdate({
    kind: "update",
    toolCallId: "tc-1",
    toolActivity: {
      toolName: "subagent",
      inputSummary: "subagent",
      child: { toolName: "bash", inputSummary: "bash: make build" },
    },
  });
  const nestedActivity = result.progress?.activeToolActivity;
  expect(result.progress?.activityText).toBe(
    "subagent: build - bash: make build",
  );

  result.messages.push(toolResultMessage());
  emitUpdate();

  expect(result.progress?.activeToolActivity).toEqual(nestedActivity);
});

test.each<{
  change: string;
  earlier: Partial<ToolActivity>;
  later: Partial<ToolActivity>;
}>([
  {
    change: "adds an instance name and ordinal",
    earlier: {},
    later: { instanceName: "sharp-finch", ordinal: 2 },
  },
  {
    change: "omits the instance name",
    earlier: { instanceName: "alpha-bravo" },
    later: {},
  },
  {
    change: "omits the child",
    earlier: { child: { toolName: "bash", inputSummary: "bash: ls" } },
    later: {},
  },
  {
    change: "carries another child",
    earlier: { child: { toolName: "read", inputSummary: "read: file.ts" } },
    later: { child: { toolName: "bash", inputSummary: "bash: ls" } },
  },
])(
  "makeEmitUpdate replaces an open call's activity once an update $change",
  ({ earlier, later }) => {
    const result = makeRuntimeResult();
    const emitUpdate = makeEmitUpdate(result, undefined, makeSubagentDetails);
    startCall(emitUpdate, "tc-1", "subagent", { agent: "builder" });

    for (const fields of [earlier, later]) {
      const toolActivity = {
        toolName: "subagent",
        inputSummary: "subagent: builder",
        ...fields,
      };
      emitUpdate({ kind: "update", toolCallId: "tc-1", toolActivity });
      expect(result.progress?.activeToolActivity).toEqual(toolActivity);
    }
  },
);

test("makeEmitUpdate sanitizes sensitive preview in deriveStreamingProgress", () => {
  const result = makeRuntimeResult({
    messages: [makeToolCallMessage("read", { path: "secret-token.yaml" })],
  });

  const emitUpdate = makeEmitUpdate(result, undefined, makeSubagentDetails);

  emitUpdate();

  // Should sanitize sensitive preview to tool name
  expect(result.progress?.lastToolPreview).toBe("read");
  expect(result.progress?.toolCalls[0]?.preview).toBe("read");
});

test("nested activity triggers onUpdate without appending messages", async () => {
  const updates: { text: string; messageCount: number }[] = [];
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
${emitMessageEnd(makeAssistantMessage("hello"))}
${emitToolExecutionStart("sub-update", "subagent")}
printf '%s\n' ${shellQuote(makeSubagentToolUpdateLine("Reading file.ts"))}
${emitToolExecutionEnd("sub-update", "subagent")}
${emitAgentEnd([])}
exit 0
`,
  });
  const { result } = await runSingleAgent(
    cwd,
    [hangAgent],
    "hang",
    "task",
    undefined,
    (partial) => {
      const text = partial.content[0]?.text ?? "";
      const msgCount = partial.details.results[0]?.messages?.length ?? 0;
      updates.push({ text, messageCount: msgCount });
    },
    makeSubagentDetails,
    undefined,
    "off",
  );
  expect(result.exitCode).toBe(0);
  expect(result.messages).toHaveLength(1);
  const nestedUpdate = updates.find(
    (u) => u.text === "subagent - Reading file.ts",
  );
  expect(nestedUpdate).toBeDefined();
  expect(nestedUpdate?.messageCount).toBe(1);
});

test("nested activity with sensitive keywords is redacted", async () => {
  let capturedText = "";
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
${emitToolExecutionStart("sub-update", "subagent")}
printf '%s\n' ${shellQuote(makeSubagentToolUpdateLine("Reading secret-token.yaml"))}
${emitAgentEnd([])}
exit 0
`,
  });
  await runSingleAgent(
    cwd,
    [hangAgent],
    "hang",
    "task",
    undefined,
    (partial) => {
      capturedText = partial.content[0]?.text ?? "";
    },
    makeSubagentDetails,
    undefined,
    "off",
  );
  expect(capturedText).toBe("(running...)");
});

test("nested activity handles no-message no-terminal child exit", async () => {
  const updates: { text: string; messageCount: number }[] = [];
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
${emitToolExecutionStart("sub-update", "subagent")}
printf '%s\n' ${shellQuote(makeSubagentToolUpdateLine("Grandchild running"))}
exit 0
`,
  });
  const { result } = await runSingleAgent(
    cwd,
    [hangAgent],
    "hang",
    "task",
    undefined,
    (partial) => {
      const text = partial.content[0]?.text ?? "";
      const msgCount = partial.details.results[0]?.messages?.length ?? 0;
      updates.push({ text, messageCount: msgCount });
    },
    makeSubagentDetails,
    undefined,
    "off",
  );
  expect(result.exitCode).toBe(0);
  expect(result.messages).toHaveLength(0);
  expect(result.progress?.activityText).toBe("subagent - Grandchild running");
  expect(updates).toContainEqual({
    text: "subagent - Grandchild running",
    messageCount: 0,
  });
});

test("child tool events replace nested activity in subsequent updates", async () => {
  const texts: string[] = [];
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
${emitToolExecutionStart("sub-update", "subagent")}
printf '%s\n' ${shellQuote(makeSubagentToolUpdateLine("Grandchild working"))}
${emitToolExecutionEnd("sub-update", "subagent")}
${emitBashToolCall("tc-1")}
${emitToolExecutionStart("tc-1", "bash", { command: "ls" })}
${emitAgentEnd([])}
exit 0
`,
  });
  await runSingleAgent(
    cwd,
    [hangAgent],
    "hang",
    "task",
    undefined,
    (partial) => {
      texts.push(partial.content[0]?.text ?? "");
    },
    makeSubagentDetails,
    undefined,
    "off",
  );
  expect(texts).toContain("subagent - Grandchild working");
  expect(texts.some((t) => t.includes("bash"))).toBe(true);
  const nestedIdx = texts.indexOf("subagent - Grandchild working");
  const toolIdx = texts.findIndex((t) => t.includes("bash"));
  expect(toolIdx).toBeGreaterThan(nestedIdx);
});

describe("deriveStreamingProgress message filtering", () => {
  test("ignores tool-call parts on non-assistant messages", () => {
    const result = makeRuntimeResult();
    result.messages = [
      {
        role: "user",
        content: [
          {
            type: "toolCall",
            id: "tc-user",
            name: "bash",
            arguments: { command: "ls" },
          },
        ],
      },
    ] as unknown as Message[];
    const emitUpdate = makeEmitUpdate(result, undefined, makeSubagentDetails);

    emitUpdate();

    expect(result.progress?.toolCalls).toHaveLength(0);
    expect(result.progress?.lastToolPreview).toBeUndefined();
    expect(result.progress?.activeToolActivity).toBeUndefined();
  });

  test("skips assistant messages without array content", () => {
    const result = makeRuntimeResult();
    result.messages = [
      { role: "assistant", content: undefined },
      { role: "assistant", content: null },
      { role: "assistant", content: "plain text" },
    ] as unknown as Message[];
    const emitUpdate = makeEmitUpdate(result, undefined, makeSubagentDetails);

    expect(() => emitUpdate()).not.toThrow();
    expect(result.progress?.toolCalls).toHaveLength(0);
  });

  test("collects only toolCall parts from mixed assistant content", () => {
    const result = makeRuntimeResult();
    result.messages = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "planning" },
          {
            type: "toolCall",
            id: "tc-1",
            name: "bash",
            arguments: { command: "ls" },
          },
          { type: "text", text: "aftermath" },
          {
            type: "toolCall",
            id: "tc-2",
            name: "read",
            arguments: { path: "file.ts" },
          },
        ],
      },
    ] as unknown as Message[];
    const emitUpdate = makeEmitUpdate(result, undefined, makeSubagentDetails);

    emitUpdate();

    expect(result.progress?.toolCalls).toEqual([
      { id: "tc-1", preview: "bash: ls" },
      { id: "tc-2", preview: "read: file.ts" },
    ]);
    expect(result.progress?.lastToolPreview).toBe("read: file.ts");
    expect(result.progress?.activeToolActivity).toBeUndefined();
  });

  test("tracks the last tool call across messages", () => {
    const result = makeRuntimeResult({
      messages: [
        makeToolCallMessage("bash", { command: "ls" }, "tc-1"),
        makeToolCallMessage("bash", { command: "pwd" }, "tc-2"),
      ],
    });
    const emitUpdate = makeEmitUpdate(result, undefined, makeSubagentDetails);

    emitUpdate();

    expect(result.progress?.toolCalls).toEqual([
      { id: "tc-1", preview: "bash: ls" },
      { id: "tc-2", preview: "bash: pwd" },
    ]);
    expect(result.progress?.lastToolPreview).toBe("bash: pwd");
    expect(result.progress?.activeToolActivity).toBeUndefined();
  });
});

describe("makeEmitUpdate details slicing", () => {
  const textMessage = (text: string): Message =>
    ({ role: "assistant", content: [{ type: "text", text }] }) as Message;

  test.each<{ name: string; messages: Message[]; anchor: number }>([
    {
      name: "the last of several texts",
      messages: [
        textMessage("first"),
        makeToolCallMessage("bash", { command: "ls" }),
        textMessage("second"),
      ],
      anchor: 2,
    },
    {
      name: "an opening text more than five messages back",
      messages: [
        textMessage("first"),
        ...Array.from({ length: 6 }, (_, i) =>
          makeToolCallMessage("bash", { command: `cmd-${i}` }, `tc-${i}`),
        ),
      ],
      anchor: 0,
    },
    {
      name: "the fifth from last without any text",
      messages: Array.from({ length: 10 }, (_, i) =>
        makeToolCallMessage("bash", { command: `cmd-${i}` }, `tc-${i}`),
      ),
      anchor: 5,
    },
  ])("passes messages from $name to makeDetails", ({ messages, anchor }) => {
    const result = makeRuntimeResult({ messages });
    const captured: unknown[] = [];
    const emitUpdate = makeEmitUpdate(
      result,
      () => {},
      (results, options) => {
        captured.push(options);
        return makeSubagentDetails(results);
      },
    );

    emitUpdate();

    expect(captured).toEqual([
      { includeMessages: true, recentMessages: messages.slice(anchor) },
    ]);
  });
});

test("emits an empty activityText verbatim instead of the running fallback", () => {
  const result = makeRuntimeResult();
  const texts: string[] = [];
  const emitUpdate = makeEmitUpdate(
    result,
    (partial) => {
      texts.push(partial.content[0]?.text ?? "");
    },
    makeSubagentDetails,
  );

  startCall(emitUpdate, "tc-1", "");

  expect(result.progress?.activityText).toBe("");
  expect(texts).toContain("");
  expect(texts).not.toContain("(running...)");
});

describe("execution-driven activity selection", () => {
  test("holds the earliest subagent and hands off on end", () => {
    const result = makeRuntimeResult();
    const texts: string[] = [];
    const emitUpdate = makeEmitUpdate(
      result,
      (partial) => texts.push(partial.content[0]?.text ?? ""),
      makeSubagentDetails,
    );

    startCall(emitUpdate, "bash-1", "bash", { command: "ls" });
    expect(result.progress?.activityText).toBe("bash: ls");
    startCall(emitUpdate, "bash-2", "bash", { command: "echo second" });
    expect(result.progress?.activityText).toBe("bash: ls");
    startCall(emitUpdate, "sub-1", "subagent", { agent: "builder" });
    startCall(emitUpdate, "sub-2", "subagent", { agent: "writer" });
    expect(result.progress?.activeToolActivity?.inputSummary).toBe(
      "subagent: builder",
    );

    emitUpdate({
      kind: "update",
      toolCallId: "sub-2",
      toolActivity: {
        toolName: "subagent",
        inputSummary: "subagent: writer",
        instanceName: "swift-otter",
        child: { toolName: "bash", inputSummary: "bash: build" },
      },
    });
    emitUpdate({
      kind: "update",
      toolCallId: "bash-1",
      toolActivity: { toolName: "bash", inputSummary: "bash: pwd" },
    });
    expect(result.progress?.activeToolActivity?.inputSummary).toBe(
      "subagent: builder",
    );

    emitUpdate({ kind: "end", toolCallId: "sub-1" });
    expect(result.progress?.activeToolActivity?.instanceName).toBe(
      "swift-otter",
    );
    expect(result.progress?.activeToolActivity?.child?.inputSummary).toBe(
      "bash: build",
    );
    emitUpdate({ kind: "end", toolCallId: "sub-2" });
    expect(result.progress?.activeToolActivity?.toolName).toBe("bash");
    expect(result.progress?.activeToolActivity?.inputSummary).toBe("bash: pwd");
    emitUpdate({ kind: "end", toolCallId: "bash-1" });
    expect(result.progress?.activeToolActivity?.inputSummary).toBe(
      "bash: echo second",
    );
    emitUpdate({ kind: "end", toolCallId: "bash-2" });
    expect(texts.at(-1)).toBe("bash: echo second");
  });

  test("keeps an ended tool in the progress store until the next call starts", () => {
    createProgressState("req-gap", "scout", "task");
    const seenToolCallIds = new Set<string>();
    const result = makeRuntimeResult();
    const emitUpdate = makeEmitUpdate(
      result,
      ({ details }) =>
        patchProgressFromDetails("req-gap", details, seenToolCallIds),
      makeSubagentDetails,
    );
    const shownActivity = () => getProgressState("req-gap")?.activeToolActivity;
    const readActivity = {
      toolName: "read",
      inputSummary: "read: src/index.ts",
    };

    startCall(emitUpdate, "read-1", "read", { path: "src/index.ts" });
    emitUpdate({ kind: "end", toolCallId: "read-1" });
    expect(shownActivity()).toEqual(readActivity);

    result.messages.push(
      toolResultMessage(),
      makeToolCallMessage("bash", { command: "ls" }, "bash-1"),
    );
    emitUpdate();
    expect(shownActivity()).toEqual(readActivity);

    startCall(emitUpdate, "bash-1", "bash", { command: "ls" });
    expect(shownActivity()).toEqual({
      toolName: "bash",
      inputSummary: "bash: ls",
    });
  });

  test("shows no activity after a delegation ends last", () => {
    const result = makeRuntimeResult();
    const texts: string[] = [];
    const emitUpdate = makeEmitUpdate(
      result,
      (partial) => texts.push(partial.content[0]?.text ?? ""),
      makeSubagentDetails,
    );

    startCall(emitUpdate, "sub-1", "subagent", { agent: "builder" });
    startCall(emitUpdate, "bash-1", "bash", { command: "ls" });
    emitUpdate({ kind: "end", toolCallId: "bash-1" });
    emitUpdate({ kind: "end", toolCallId: "sub-1" });

    expect(result.progress?.activeToolActivity).toBeUndefined();
    expect(result.progress?.activityText).toBeUndefined();
    expect(texts.at(-1)).toBe("(running...)");
  });

  test("drops nested agent activity once its wrapping tool ends", () => {
    const result = makeRuntimeResult();
    const emitUpdate = makeEmitUpdate(result, undefined, makeSubagentDetails);

    startCall(emitUpdate, "wrap-1", "bash", { command: "ls" });
    emitUpdate({
      kind: "update",
      toolCallId: "wrap-1",
      toolActivity: {
        toolName: "bash",
        inputSummary: "subagent: builder",
        child: { toolName: "subagent", inputSummary: "subagent: builder" },
      },
    });
    emitUpdate({ kind: "end", toolCallId: "wrap-1" });

    expect(result.progress?.activeToolActivity).toEqual({
      toolName: "bash",
      inputSummary: "bash: ls",
    });
  });

  test("assistant messages and unknown execution events do not open calls", () => {
    const result = makeRuntimeResult({
      messages: [makeToolCallMessage("bash", { command: "ls" }, "ghost")],
    });
    const details: SubagentDetails[] = [];
    const emitUpdate = makeEmitUpdate(
      result,
      (partial) => details.push(partial.details),
      makeSubagentDetails,
    );

    emitUpdate();
    expect(result.progress?.toolCalls).toEqual([
      { id: "ghost", preview: "bash: ls" },
    ]);
    expect(result.progress?.activeToolActivity).toBeUndefined();
    emitUpdate({
      kind: "update",
      toolCallId: "ghost",
      toolActivity: { toolName: "bash", inputSummary: "bash: changed" },
    });
    emitUpdate({ kind: "end", toolCallId: "ghost" });
    expect(result.progress?.activeToolActivity).toBeUndefined();

    startCall(emitUpdate, "ghost", "bash", { command: "ls" });
    expect(result.progress?.activityText).toBe("bash: ls");
    emitUpdate({ kind: "end", toolCallId: "ghost" });
    result.messages.push(toolResultMessage());
    emitUpdate();
    expect(details.at(-1)?.results[0]?.progress?.toolCalls).toHaveLength(1);
  });

  test("ignores an update that arrives after its call ended", () => {
    const result = makeRuntimeResult();
    const emitUpdate = makeEmitUpdate(result, undefined, makeSubagentDetails);

    startCall(emitUpdate, "late", "bash", { command: "ls" });
    emitUpdate({ kind: "end", toolCallId: "late" });
    emitUpdate({
      kind: "update",
      toolCallId: "late",
      toolActivity: { toolName: "bash", inputSummary: "bash: late" },
    });

    expect(result.progress?.activityText).toBe("bash: ls");
  });

  test("moves a restarted call id behind the calls already open", () => {
    const result = makeRuntimeResult();
    const emitUpdate = makeEmitUpdate(result, undefined, makeSubagentDetails);

    startCall(emitUpdate, "reused", "bash", { command: "ls" });
    startCall(emitUpdate, "open", "bash", { command: "pwd" });
    startCall(emitUpdate, "reused", "bash", { command: "echo again" });

    expect(result.progress?.activityText).toBe("bash: pwd");
  });

  test("returns to the start preview when a later update omits its summary", () => {
    const result = makeRuntimeResult();
    const emitUpdate = makeEmitUpdate(result, undefined, makeSubagentDetails);

    startCall(emitUpdate, "tc-1", "subagent", { agent: "builder" });
    for (const inputSummary of ["bash: scan src", "subagent"]) {
      emitUpdate({
        kind: "update",
        toolCallId: "tc-1",
        toolActivity: { toolName: "subagent", inputSummary },
      });
    }

    expect(result.progress?.activityText).toBe("subagent: builder");
  });

  test("keeps open-call state isolated per reader", () => {
    const first = makeRuntimeResult();
    const second = makeRuntimeResult();
    const emitFirst = makeEmitUpdate(first, undefined, makeSubagentDetails);
    const emitSecond = makeEmitUpdate(second, undefined, makeSubagentDetails);

    startCall(emitFirst, "shared", "subagent", { agent: "builder" });
    startCall(emitSecond, "shared", "bash", { command: "ls" });
    expect(first.progress?.activeToolActivity?.toolName).toBe("subagent");
    expect(second.progress?.activeToolActivity?.toolName).toBe("bash");

    emitFirst({ kind: "end", toolCallId: "shared" });
    expect(first.progress?.activeToolActivity).toBeUndefined();
    expect(second.progress?.activeToolActivity?.toolName).toBe("bash");
    emitSecond({
      kind: "update",
      toolCallId: "shared",
      toolActivity: { toolName: "bash", inputSummary: "bash: pwd" },
    });
    expect(first.progress?.activeToolActivity).toBeUndefined();
    expect(second.progress?.activeToolActivity?.inputSummary).toBe("bash: pwd");
  });

  test("sanitizes execution start previews", () => {
    const result = makeRuntimeResult();
    const emitUpdate = makeEmitUpdate(result, undefined, makeSubagentDetails);

    startCall(emitUpdate, "secret-call", "read", {
      path: "secret-token.yaml",
    });

    expect(result.progress?.activeToolActivity?.inputSummary).toBe("read");
    expect(result.progress?.activityText).toBe("read");
  });
});
