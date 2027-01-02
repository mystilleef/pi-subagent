import { describe, expect, test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionToolContext,
  MessageEndEventResult,
  SessionBeforeCompactEvent,
  SessionBeforeCompactResult,
  ToolCallEventResult,
  TurnEndEventResult,
} from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import registerExtension, {
  completeParams,
  completeTool,
} from "../src/child/complete-extension.js";
import { runSingleAgent } from "../src/child/process.js";
import { SUBAGENT_RESULT_CONTRACT } from "../src/child/prompt-contract.js";
import {
  sanitizeDetailsForDisplay,
  sanitizeResultDetails,
} from "../src/progress/details-sanitizer.js";
import {
  captureRunSingleAgentArgs,
  emitAgentEnd,
  emitMessageEnd,
  flagValues,
  hangAgent,
  makeModelAgent,
  makeSubagentDetails,
  setupHooks,
  setupTest,
} from "./helpers.js";

setupHooks();

/** Scopes a shortfall to the agent's own work, never to work it evaluates. */
const OWN_SHORTFALL =
  /"failed".*your own\s+work remains partial or misses its requirements/s;

test("SUBAGENT_RESULT_CONTRACT includes completion and result preservation instructions", () => {
  expect(SUBAGENT_RESULT_CONTRACT).toContain("before calling `complete`");
  expect(SUBAGENT_RESULT_CONTRACT).toContain("final action");
  expect(SUBAGENT_RESULT_CONTRACT).toMatch(
    /one-sentence|summary-only|summary only/i,
  );
  expect(SUBAGENT_RESULT_CONTRACT).toContain(
    "**NEVER** wrap the entire result in a code block",
  );
  expect(SUBAGENT_RESULT_CONTRACT).toContain("**NEVER** omit the result text");
  expect(SUBAGENT_RESULT_CONTRACT).toMatch(
    /tool use|multi-step|multi-step work/i,
  );
  expect(SUBAGENT_RESULT_CONTRACT).toMatch(
    /text alone after tool calls|terminal.*complete/i,
  );
  expect(SUBAGENT_RESULT_CONTRACT).toContain(
    "**NEVER** write assistant text after `complete`",
  );
  expect(SUBAGENT_RESULT_CONTRACT).toMatch(
    /complete.*exactly once|exactly once.*complete/i,
  );
  expect(SUBAGENT_RESULT_CONTRACT).toMatch(
    /multiple.*complete calls|multiple `complete` calls/i,
  );
  expect(SUBAGENT_RESULT_CONTRACT).toContain('status: "favorable"');
  expect(SUBAGENT_RESULT_CONTRACT).toContain('status: "unfavorable"');
  expect(SUBAGENT_RESULT_CONTRACT).toContain('status: "failed"');
  expect(SUBAGENT_RESULT_CONTRACT).toMatch(
    /favorable.*completed the task and met its criteria/is,
  );
  expect(SUBAGENT_RESULT_CONTRACT).toMatch(
    /unfavorable.*finished the evaluation and reached a negative/is,
  );
  expect(SUBAGENT_RESULT_CONTRACT).toMatch(/finding defects does not qualify/i);
  expect(SUBAGENT_RESULT_CONTRACT).toMatch(OWN_SHORTFALL);
  expect(SUBAGENT_RESULT_CONTRACT).toMatch(/preconditions/i);
  expect(SUBAGENT_RESULT_CONTRACT).toMatch(/blockers/i);
  expect(SUBAGENT_RESULT_CONTRACT).toMatch(/naming the reason/i);
  expect(SUBAGENT_RESULT_CONTRACT).not.toContain('status: "success"');
  expect(SUBAGENT_RESULT_CONTRACT).not.toContain('status: "failure"');
});

test("completeTool exposes name, label, and description", () => {
  expect(completeTool.name).toBe("complete");
  expect(completeTool.label).toBe("Complete");
  expect(completeTool.description).toBeDefined();
});

test("completeTool prompt requires the final call at the attempt end for all three verdicts", () => {
  const prompt = [
    completeTool.description ?? "",
    completeTool.promptSnippet ?? "",
    ...(completeTool.promptGuidelines ?? []),
  ].join("\n");
  expect(prompt).toMatch(/end of the attempt/i);
  expect(prompt).toContain('"favorable"');
  expect(prompt).toContain('"unfavorable"');
  expect(prompt).toContain('"failed"');
  expect(prompt).not.toMatch(/after completing the task/i);
});

test("completeParams is exported and equals completeTool.parameters by reference", () => {
  expect(completeParams).toBe(completeTool.parameters);
});

test("completeTool parameters require nonblank outcome and known status", () => {
  const check = (input: unknown) => Value.Check(completeParams, input);

  // Valid completions
  expect(check({ outcome: "Successfully done", status: "favorable" })).toBe(
    true,
  );
  expect(check({ outcome: "Gaps found", status: "unfavorable" })).toBe(true);
  expect(check({ outcome: "a", status: "failed" })).toBe(true);
  expect(
    check({ outcome: "Valid string with spaces", status: "favorable" }),
  ).toBe(true);

  // Invalid outcomes
  expect(check({ status: "favorable" })).toBe(false); // missing outcome
  expect(check({ outcome: 123, status: "favorable" })).toBe(false); // non-string
  expect(check({ outcome: true, status: "favorable" })).toBe(false); // boolean
  expect(check({ outcome: "", status: "favorable" })).toBe(false); // empty
  expect(check({ outcome: "   ", status: "favorable" })).toBe(false); // whitespace
  expect(check({ outcome: "\n", status: "favorable" })).toBe(false); // newline
  expect(check({ outcome: " \n ", status: "favorable" })).toBe(false); // multiline

  // Invalid statuses (including legacy success/failure)
  expect(check({ outcome: "Successfully done" })).toBe(false); // missing
  expect(check({ outcome: "Successfully done", status: "success" })).toBe(
    false,
  );
  expect(check({ outcome: "Successfully done", status: "failure" })).toBe(
    false,
  );
  expect(check({ outcome: "Successfully done", status: "partial" })).toBe(
    false,
  );
  expect(check({ outcome: "Successfully done", status: "FAVORABLE" })).toBe(
    false,
  );
  expect(check({ outcome: "Successfully done", status: "" })).toBe(false);
  expect(check({ outcome: "Successfully done", status: null })).toBe(false);
  expect(check({ outcome: "Successfully done", status: 1 })).toBe(false);
  expect(check(null)).toBe(false);
});

test("completeTool sends status to providers as a plain string enum", () => {
  const wire = JSON.parse(JSON.stringify(completeTool.parameters));

  expect(wire.required).toContain("status");
  expect(wire.properties.status).toEqual({
    type: "string",
    enum: ["favorable", "unfavorable", "failed"],
    description: expect.any(String),
  });
  const description = wire.properties.status.description as string;
  expect(description).toContain('"favorable"');
  expect(description).toContain('"unfavorable"');
  expect(description).toContain('"failed"');
  expect(description).toMatch(OWN_SHORTFALL);
  expect(description).not.toContain('"success"');
  expect(description).not.toContain('"failure"');
});

test.each(["favorable", "unfavorable", "failed"] as const)(
  "completeTool execute preserves content, details and termination for %s",
  async (status) => {
    const outcome = `Outcome for ${status}`;
    const result = await completeTool.execute(
      "call-1",
      { outcome, status },
      new AbortController().signal,
      undefined,
      {} as unknown as ExtensionToolContext,
    );
    expect(result.terminate).toBe(true);
    expect(result.details).toEqual({ outcome });
    const content = result.content?.[0] as
      | { type: string; text?: string }
      | undefined;
    expect(content?.type).toBe("text");
    expect(content?.text).toBe(outcome);
  },
);

type ContentPart = { type: string; [key: string]: unknown };
type ToolCallFixture = ContentPart & {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
};

const RESULT_TEXT: ContentPart = { type: "text", text: "The full result" };
const STRAY_TEXT: ContentPart = { type: "text", text: "Calling complete now" };
const COMPLETE_CALL: ToolCallFixture = {
  type: "toolCall",
  id: "tc-1",
  name: "complete",
  arguments: { outcome: "Done", status: "favorable" },
};
const READ_CALL: ToolCallFixture = {
  type: "toolCall",
  id: "tc-read",
  name: "read",
  arguments: { path: "README.md" },
};

function assistantMessage(...content: ContentPart[]) {
  return { role: "assistant", content };
}

function completeResult(isError: boolean) {
  return { role: "toolResult", toolName: "complete", isError };
}

/** Registers the extension on a fake host and exposes its tool and hooks. */
function registerOnFakeHost() {
  const tools: unknown[] = [];
  const handlers = new Map<string, (event: unknown) => unknown>();
  registerExtension({
    registerTool: (tool: unknown) => tools.push(tool),
    on: (event: string, handler: (event: unknown) => unknown) =>
      handlers.set(event, handler),
  } as unknown as ExtensionAPI);
  const emit = (event: string, payload: object) => {
    const handler = handlers.get(event);
    if (!handler) throw new Error(`No ${event} handler registered`);
    return handler(payload);
  };
  return {
    tools,
    endTurn: (overrides: object = {}) =>
      emit("turn_end", {
        entries: [],
        message: assistantMessage(RESULT_TEXT),
        outcome: "completed",
        toolResults: [],
        ...overrides,
      }) as TurnEndEventResult | undefined,
    endMessage: (message: object) =>
      emit("message_end", { message }) as MessageEndEventResult | undefined,
    callTool: (fixture: ToolCallFixture) =>
      emit("tool_call", {
        type: "tool_call",
        toolName: fixture.name,
        toolCallId: fixture.id,
        input: fixture.arguments,
      }) as ToolCallEventResult | undefined,
    beforeCompact: (
      reason: SessionBeforeCompactEvent["reason"],
      willRetry = reason === "overflow",
    ) =>
      emit("session_before_compact", { reason, willRetry }) as
        | SessionBeforeCompactResult
        | undefined,
  };
}

test("complete-extension registers the complete tool on load", () => {
  expect(registerOnFakeHost().tools).toEqual([completeTool]);
});

describe("complete reminder", () => {
  test("continues the run with a hidden reminder when a text response skips complete", () => {
    const priorEntry = { type: "custom", customType: "other-extension" };
    const result = registerOnFakeHost().endTurn({ entries: [priorEntry] });

    expect(result?.continue).toBe(true);
    expect(result?.entries).toEqual([
      priorEntry,
      {
        type: "custom_message",
        customType: "complete-reminder",
        content: expect.stringContaining("Call `complete` now"),
        display: false,
      },
    ] as unknown as NonNullable<TurnEndEventResult["entries"]>);
    const reminder = (result?.entries?.[1] as { content: string } | undefined)
      ?.content;
    expect(reminder).toContain('"favorable"');
    expect(reminder).toContain('"unfavorable"');
    expect(reminder).toContain('"failed"');
    expect(reminder).toMatch(OWN_SHORTFALL);
    expect(reminder).not.toContain('"success"');
    expect(reminder).not.toContain('"failure"');
  });

  test("stops reminding after one reminder when the model skips complete again", () => {
    const host = registerOnFakeHost();

    expect(host.endTurn()?.continue).toBe(true);
    expect(host.endTurn()).toBeUndefined();
    expect(host.endTurn()).toBeUndefined();
  });

  test("skips the reminder when an earlier turn completed successfully", () => {
    const host = registerOnFakeHost();

    host.endTurn({ toolResults: [completeResult(false)] });

    expect(host.endTurn()).toBeUndefined();
  });

  test("sends the reminder when the only complete call failed", () => {
    const host = registerOnFakeHost();

    expect(
      host.endTurn({ toolResults: [completeResult(true)] }),
    ).toBeUndefined();
    expect(host.endTurn()?.continue).toBe(true);
  });

  test.each([
    { name: "the turn aborted", turn: { outcome: "aborted" } },
    { name: "the turn errored", turn: { outcome: "error" } },
    {
      name: "tool calls already continue the run",
      turn: { toolResults: [{ role: "toolResult", toolName: "read" }] },
    },
    {
      name: "the response holds only blank text",
      turn: { message: assistantMessage({ type: "text", text: " \n" }) },
    },
    {
      name: "the turn message holds user text",
      turn: { message: { role: "user", content: [RESULT_TEXT] } },
    },
    {
      name: "the response holds only thinking",
      turn: {
        message: assistantMessage({
          type: "thinking",
          thinking: "Planning the answer",
        }),
      },
    },
  ])("skips the reminder when $name", ({ turn }) => {
    expect(registerOnFakeHost().endTurn(turn)).toBeUndefined();
  });

  test.each([
    { name: "with complete", kept: [COMPLETE_CALL] },
    { name: "without complete", kept: [] },
    {
      name: "while keeping thinking",
      kept: [{ type: "thinking", thinking: "Reporting" }, COMPLETE_CALL],
    },
    {
      name: "while keeping usage and stop reason",
      kept: [COMPLETE_CALL],
      metadata: { stopReason: "toolUse", usage: { input: 5, output: 12 } },
    },
  ])("drops stray text from the reminder reply $name", ({ kept, metadata }) => {
    const host = registerOnFakeHost();
    host.endTurn();

    const result = host.endMessage({
      ...assistantMessage(STRAY_TEXT, ...kept),
      ...metadata,
    });

    expect(result?.message as unknown).toEqual({
      ...assistantMessage(...kept),
      ...metadata,
    });
  });

  test("drops stray text from a retried reminder reply when the first attempt errors", () => {
    const host = registerOnFakeHost();
    host.endTurn();
    host.endTurn({ message: assistantMessage(), outcome: "error" });

    const result = host.endMessage(assistantMessage(STRAY_TEXT, COMPLETE_CALL));

    expect(result?.message as unknown).toEqual(assistantMessage(COMPLETE_CALL));
  });

  test("leaves messages unchanged outside the reminder reply", () => {
    const host = registerOnFakeHost();
    const response = assistantMessage(RESULT_TEXT);

    expect(host.endMessage(response)).toBeUndefined();
    host.endTurn();
    expect(
      host.endMessage({ role: "custom", content: "reminder" }),
    ).toBeUndefined();
    expect(host.endMessage(assistantMessage(COMPLETE_CALL))).toBeUndefined();
    host.endTurn({ toolResults: [{ role: "toolResult", toolName: "read" }] });
    expect(host.endMessage(response)).toBeUndefined();
  });

  test("sends the reminder when nonblank text accompanies a non-text part", () => {
    const result = registerOnFakeHost().endTurn({
      message: assistantMessage(
        { type: "thinking", thinking: "Planning the answer" },
        RESULT_TEXT,
      ),
    });

    expect(result?.continue).toBe(true);
  });
});

describe("empty complete guard", () => {
  test.each([
    {
      name: "empty assistant content",
      message: assistantMessage(),
    },
    {
      name: "whitespace assistant text",
      message: assistantMessage({ type: "text", text: " \n\t" }),
    },
    {
      name: "assistant thinking",
      message: assistantMessage({
        type: "thinking",
        thinking: "Planning the answer",
      }),
    },
    {
      name: "a tool result",
      message: {
        role: "toolResult",
        toolCallId: "tc-read",
        toolName: "read",
        content: [{ type: "text", text: "file contents" }],
        isError: false,
      },
    },
    {
      name: "user text",
      message: {
        role: "user",
        content: [{ type: "text", text: "task text" }],
      },
    },
  ])(
    "blocks the first valid complete without result text after $name",
    ({ message }) => {
      const host = registerOnFakeHost();
      host.endMessage(message);

      const result = host.callTool(COMPLETE_CALL);

      expect(result?.block).toBe(true);
      expect(result?.terminate).toBeUndefined();
      expect(result?.reason).toMatch(
        /write the full result as assistant text/i,
      );
      expect(result?.reason).toMatch(/call `complete` again/i);
    },
  );

  test("spends the block once and gives each child its own", () => {
    const host = registerOnFakeHost();

    expect(host.callTool(COMPLETE_CALL)?.block).toBe(true);
    expect(host.callTool(COMPLETE_CALL)).toBeUndefined();
    expect(registerOnFakeHost().callTool(COMPLETE_CALL)?.block).toBe(true);
  });

  test("other tools do not spend the block", () => {
    const host = registerOnFakeHost();
    host.endMessage(assistantMessage(READ_CALL));

    expect(host.callTool(READ_CALL)).toBeUndefined();
    expect(host.callTool(COMPLETE_CALL)?.block).toBe(true);
  });

  test.each([
    {
      name: "accompanies it",
      message: assistantMessage(RESULT_TEXT, COMPLETE_CALL),
    },
    {
      name: "came from an errored response",
      message: { ...assistantMessage(RESULT_TEXT), stopReason: "error" },
    },
  ])("does not block complete when result text $name", ({ message }) => {
    const host = registerOnFakeHost();
    host.endMessage(message);

    expect(host.callTool(COMPLETE_CALL)).toBeUndefined();
  });

  test("does not block complete after result text precedes intervening tools", () => {
    const host = registerOnFakeHost();
    host.endMessage(assistantMessage(RESULT_TEXT));
    host.endMessage(assistantMessage(READ_CALL));
    host.callTool(READ_CALL);
    host.endTurn({
      toolResults: [
        { role: "toolResult", toolCallId: "tc-read", toolName: "read" },
      ],
    });
    host.endMessage(assistantMessage(COMPLETE_CALL));

    expect(host.callTool(COMPLETE_CALL)).toBeUndefined();
  });

  test("cancels threshold compaction only after a successful complete", () => {
    const host = registerOnFakeHost();
    host.endMessage(assistantMessage(COMPLETE_CALL));
    expect(host.callTool(COMPLETE_CALL)?.block).toBe(true);
    host.endTurn({
      message: assistantMessage(COMPLETE_CALL),
      toolResults: [completeResult(true)],
    });
    expect(host.beforeCompact("threshold")).toBeUndefined();

    host.endMessage(assistantMessage(RESULT_TEXT, COMPLETE_CALL));
    expect(host.callTool(COMPLETE_CALL)).toBeUndefined();
    host.endTurn({
      message: assistantMessage(RESULT_TEXT, COMPLETE_CALL),
      toolResults: [completeResult(false)],
    });
    expect(host.beforeCompact("threshold")).toEqual({ cancel: true });
  });
});

describe("threshold compaction", () => {
  test("skips cancellation before a complete tool result", () => {
    expect(registerOnFakeHost().beforeCompact("threshold")).toBeUndefined();
  });

  test("cancels threshold compaction after a successful complete tool result", () => {
    const host = registerOnFakeHost();
    host.endTurn({ toolResults: [completeResult(false)] });

    expect(host.beforeCompact("threshold")).toEqual({ cancel: true });
  });

  test("cancels threshold compaction after complete reports task failure", () => {
    const host = registerOnFakeHost();
    host.endTurn({
      message: assistantMessage({
        type: "toolCall",
        id: "tc-failure",
        name: "complete",
        arguments: { outcome: "Shortfall", status: "failed" },
      }),
      toolResults: [completeResult(false)],
    });

    expect(host.beforeCompact("threshold")).toEqual({ cancel: true });
  });

  test("skips cancellation after failed complete tool execution", () => {
    const host = registerOnFakeHost();
    host.endTurn({ toolResults: [completeResult(true)] });

    expect(host.beforeCompact("threshold")).toBeUndefined();
  });

  test("skips cancellation after a reminder alone", () => {
    const host = registerOnFakeHost();
    expect(host.endTurn()?.continue).toBe(true);

    expect(host.beforeCompact("threshold")).toBeUndefined();
  });

  test("skips cancellation after a successful ordinary tool result", () => {
    const host = registerOnFakeHost();
    host.endTurn({
      message: assistantMessage({
        type: "toolCall",
        id: "tc-read",
        name: "read",
        arguments: { path: "README.md" },
      }),
      toolResults: [
        {
          role: "toolResult",
          toolCallId: "tc-read",
          toolName: "read",
          isError: false,
        },
      ],
    });

    expect(host.beforeCompact("threshold")).toBeUndefined();
  });

  test("cancels threshold compaction after a complete reply to a reminder", () => {
    const host = registerOnFakeHost();
    expect(host.endTurn()?.continue).toBe(true);
    host.endTurn({ toolResults: [completeResult(false)] });

    expect(host.beforeCompact("threshold")).toEqual({ cancel: true });
  });

  test.each(["overflow", "manual"] as const)(
    "skips %s compaction after a successful complete tool result",
    (reason) => {
      const host = registerOnFakeHost();
      host.endTurn({ toolResults: [completeResult(false)] });

      expect(host.beforeCompact(reason)).toBeUndefined();
    },
  );
});

describe("allowlist merging and duplicate complete entries", () => {
  test("injects complete extension and handles duplicate tools list elegantly", async () => {
    const agentWithComplete = makeModelAgent({
      tools: ["read", "complete", "write"],
    });
    const args = await captureRunSingleAgentArgs(agentWithComplete);
    expect(args).toContain("--extension");
    const extPaths = flagValues(args, "--extension");
    expect(extPaths.length).toBe(1);
    expect(extPaths[0] ?? "").toContain("complete-extension");
    expect(args).toContain("--tools");
    const toolsList = flagValues(args, "--tools")[0] ?? "";
    const tools = toolsList.split(",");
    expect(tools.filter((t) => t === "complete").length).toBe(1);
    expect(tools).toEqual(["read", "complete", "write"]);
  });
});

const completeCall = (id: string, outcome: string) =>
  emitMessageEnd({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id,
        name: "complete",
        arguments: { outcome, status: "favorable" },
      },
    ],
  });

const completeToolResult = (
  toolCallId: string,
  outcome: string,
  isError = false,
) =>
  emitMessageEnd({
    role: "toolResult",
    toolCallId,
    ...(isError ? { isError: true } : {}),
    details: { outcome },
  });

describe("JSON Event Fixtures / Outcome Extraction", () => {
  test.each([
    {
      name: "extracts outcome from toolResult details",
      piScript: `#!/bin/sh
${completeCall("tc-1", "A beautiful outcome")}
${completeToolResult("tc-1", "A beautiful outcome")}
${emitAgentEnd([])}
exit 0
`,
      expectedOutcome: "A beautiful outcome",
    },
    {
      name: "extracts outcome from call arguments without requiring toolResult",
      piScript: `#!/bin/sh
${completeCall("tc-1", "Assistant outcome")}
${emitAgentEnd([])}
exit 0
`,
      expectedOutcome: "Assistant outcome",
    },
    {
      name: "handles multiple complete calls - latest valid wins",
      piScript: `#!/bin/sh
${completeCall("tc-1", "First outcome")}
${completeToolResult("tc-1", "First outcome")}
${completeCall("tc-2", "Second outcome")}
${completeToolResult("tc-2", "Second outcome")}
${emitAgentEnd([])}
exit 0
`,
      expectedOutcome: "Second outcome",
    },
    {
      name: "extracts outcome from call arguments even when complete toolResult is isError",
      piScript: `#!/bin/sh
${completeCall("tc-1", "Errored outcome")}
${completeToolResult("tc-1", "Errored outcome", true)}
${emitAgentEnd([])}
exit 0
`,
      expectedOutcome: "Errored outcome",
    },
    {
      name: "latest successful blank/missing details uses same-call valid arguments instead of older outcomes",
      piScript: `#!/bin/sh
${completeCall("tc-1", "First outcome")}
${completeToolResult("tc-1", "First outcome")}
${completeCall("tc-2", "Second outcome")}
${completeToolResult("tc-2", "")}
${emitAgentEnd([])}
exit 0
`,
      expectedOutcome: "Second outcome",
    },
    {
      name: "returns latest complete call arguments even when toolResult is error",
      piScript: `#!/bin/sh
${completeCall("tc-1", "First valid outcome")}
${completeToolResult("tc-1", "First valid outcome")}
${completeCall("tc-2", "Second errored outcome")}
${completeToolResult("tc-2", "Second errored outcome", true)}
${emitMessageEnd({ role: "assistant", content: [{ type: "text", text: "Done with errored complete" }] })}
${emitAgentEnd([])}
exit 0
`,
      expectedOutcome: "Second errored outcome",
    },
  ])("$name", async (row) => {
    const piScript = row.piScript;
    const { cwd } = await setupTest({ piScript });
    const { result } = await runSingleAgent(
      cwd,
      [hangAgent],
      "hang",
      "task",
      undefined,
      undefined,
      makeSubagentDetails,
      undefined,
      "off",
    );
    expect(result.exitCode).toBe(0);
    expect(result.outcome).toBe(row.expectedOutcome);
  });

  test.each([
    {
      name: "extracts tool-only completion (no assistant companion text message)",
      piScript: `#!/bin/sh
${completeCall("tc-complete-only", "Tool-only outcome text")}
${completeToolResult("tc-complete-only", "Tool-only outcome text")}
${emitAgentEnd([])}
exit 0
`,
      expectedOutcome: "Tool-only outcome text",
      expectedFinalOutput: "",
    },
    {
      name: "extracts outcome and preserves raw finalOutput (assistant companion text message present)",
      piScript: `#!/bin/sh
${emitMessageEnd({
  role: "assistant",
  content: [
    { type: "text", text: "My helper response text." },
    {
      type: "toolCall",
      id: "tc-complete-asst",
      name: "complete",
      arguments: {
        outcome: "Companion outcome text",
        status: "favorable",
      },
    },
  ],
})}
${completeToolResult("tc-complete-asst", "Companion outcome text")}
${emitAgentEnd([])}
exit 0
`,
      expectedOutcome: "Companion outcome text",
      expectedFinalOutput: "My helper response text.",
    },
  ])("$name", async (row) => {
    const piScript = row.piScript;
    const { cwd } = await setupTest({ piScript });
    const { result } = await runSingleAgent(
      cwd,
      [hangAgent],
      "hang",
      "task",
      undefined,
      undefined,
      makeSubagentDetails,
      undefined,
      "off",
    );
    expect(result.exitCode).toBe(0);
    expect(result.outcome).toBe(row.expectedOutcome);
    expect(result.finalOutput).toBe(row.expectedFinalOutput);
  });

  test("handles blank/non-string outcomes by ignoring them", async () => {
    const piScript = `#!/bin/sh
${emitMessageEnd({
  role: "assistant",
  content: [
    { type: "text", text: "Assistant result text." },
    {
      type: "toolCall",
      id: "tc-1",
      name: "complete",
      arguments: { outcome: "   ", status: "favorable" },
    },
  ],
})}
${emitAgentEnd([])}
exit 0
`;
    const { cwd } = await setupTest({ piScript });
    const { result } = await runSingleAgent(
      cwd,
      [hangAgent],
      "hang",
      "task",
      undefined,
      undefined,
      makeSubagentDetails,
      undefined,
      "off",
    );
    expect(result.exitCode).toBe(0);
    expect(result.outcome).toBeUndefined();
    expect(result.finalOutput).toBe("Assistant result text.");
  });
});

describe("Negative / Failure Scenarios", () => {
  test("outcome is undefined if complete is missing", async () => {
    const piScript = `#!/bin/sh
${emitMessageEnd({
  role: "assistant",
  content: [
    {
      type: "text",
      text: "My helper response text with no complete tool call.",
    },
  ],
})}
${emitAgentEnd([])}
exit 0
`;
    const { cwd } = await setupTest({ piScript });
    const { result } = await runSingleAgent(
      cwd,
      [hangAgent],
      "hang",
      "task",
      undefined,
      undefined,
      makeSubagentDetails,
      undefined,
      "off",
    );
    expect(result.exitCode).toBe(0);
    expect(result.outcome).toBeUndefined();
    expect(result.finalOutput).toBe(
      "My helper response text with no complete tool call.",
    );
  });

  test("outcome is undefined on aborted child process run", async () => {
    const piScript = `#!/bin/sh
${completeCall("tc-1", "Aborted outcome")}
${completeToolResult("tc-1", "Aborted outcome")}
${emitAgentEnd([])}
exit 0
`;
    const { cwd } = await setupTest({ piScript });
    const controller = new AbortController();
    controller.abort();
    const outcome = await runSingleAgent(
      cwd,
      [hangAgent],
      "hang",
      "task",
      controller.signal,
      undefined,
      makeSubagentDetails,
      undefined,
      "off",
    );
    expect(outcome.kind).toBe("aborted");
    expect(outcome.result.outcome).toBeUndefined();
    expect(outcome.result.termination?.cancelReason).toBe(
      "The operation was aborted.",
    );
  });

  test("outcome is undefined on failed child process run", async () => {
    const piScript = `#!/bin/sh
${completeCall("tc-1", "Failed script outcome")}
${completeToolResult("tc-1", "Failed script outcome")}
exit 1
`;
    const { cwd } = await setupTest({ piScript });
    const { result } = await runSingleAgent(
      cwd,
      [hangAgent],
      "hang",
      "task",
      undefined,
      undefined,
      makeSubagentDetails,
      undefined,
      "off",
    );
    expect(result.exitCode).toBe(1);
    expect(result.outcome).toBeUndefined();
  });

  test.each([
    {
      name: "failed child process with complete message preserves exitCode and error representation",
      piScript: `#!/bin/sh
${completeCall("tc-1", "Should not be extracted")}
${completeToolResult("tc-1", "Should not be extracted")}
echo "critical stderr message" >&2
exit 1
`,
      expectedStderr: "critical stderr message",
    },
    {
      name: "validation or extension-load failure with legacy outcome text does not trigger parsing recovery",
      piScript: `#!/bin/sh
echo "Extension loading failed: missing module complete-extension" >&2
echo "Outcome: some legacy parsed outcome"
exit 1
`,
      expectedStderr: "Extension loading failed",
    },
  ])("$name", async (row) => {
    const piScript = row.piScript;
    const { cwd } = await setupTest({ piScript });
    const { result } = await runSingleAgent(
      cwd,
      [hangAgent],
      "hang",
      "task",
      undefined,
      undefined,
      makeSubagentDetails,
      undefined,
      "off",
    );
    expect(result.exitCode).toBe(1);
    expect(result.outcome).toBeUndefined();
    expect(result.stderr).toContain(row.expectedStderr);
  });

  test("sanitizeResultDetails preserves outcome", () => {
    const mockResult = {
      agent: "test-agent",
      agentSource: "user" as const,
      task: "test-task",
      exitCode: 0,
      finalOutput: "Done",
      stderr: "some stderr",
      usage: {
        input: 10,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0.01,
        contextTokens: 100,
        turns: 1,
      },
      outcome: "Successfully finished task",
    };
    const sanitized = sanitizeResultDetails(mockResult, false, undefined);
    expect(sanitized.outcome).toBe("Successfully finished task");
  });

  test("sanitizeDetailsForDisplay preserves outcome in subagent details", () => {
    const mockDetails = {
      mode: "single" as const,
      agentScope: "project" as const,
      projectAgentsDir: "/tmp",
      results: [
        {
          agent: "test-agent",
          agentSource: "user" as const,
          task: "test-task",
          exitCode: 0,
          finalOutput: "Done",
          stderr: "some stderr",
          usage: {
            input: 10,
            output: 20,
            cacheRead: 0,
            cacheWrite: 0,
            cost: 0.01,
            contextTokens: 100,
            turns: 1,
          },
          outcome: "Successfully finished task",
        },
      ],
    };
    const sanitized = sanitizeDetailsForDisplay(mockDetails, false);
    expect(sanitized.results[0]?.outcome).toBe("Successfully finished task");
  });
});
