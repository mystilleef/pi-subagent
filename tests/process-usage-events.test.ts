import { describe, expect, jest, spyOn, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import {
  clearGraceTimer,
  type SubagentState,
  setupChildProcess,
} from "../src/child/event-stream.js";
import { runSingleAgent } from "../src/child/process.js";
import {
  attachChildSubtree,
  queryRootRunUsage,
  registerRootInstance,
} from "../src/orchestration/usage-ledger.js";
import { getSubagentRuntimeLimits } from "../src/shared/limits.js";
import type { SingleResult } from "../src/shared/types.js";
import {
  emitAgentEnd,
  emitChildRecord,
  emitMessageEnd,
  emitToolExecutionEnd,
  emitToolExecutionStart,
  hangAgent,
  makeAssistantMessage,
  makeRuntimeResult,
  makeSubagentDetails,
  makeSubagentToolUpdateLine,
  serializeChildRecord,
  setupHooks,
  setupTest,
  shellQuote,
} from "./helpers.js";

setupHooks();

describe("usage accumulation via runSingleAgent", () => {
  async function runUsageTest(piScript: string): Promise<SingleResult> {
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
    return result;
  }

  test("assistant messages increment turns and aggregate usage fields", async () => {
    const piScript = `#!/bin/sh
${emitMessageEnd(
  makeAssistantMessage("first", {
    model: "fake-model",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 3,
      cacheWrite: 2,
      totalTokens: 15,
      cost: { total: 0.5 },
    },
  }),
)}
${emitMessageEnd(
  makeAssistantMessage("second", {
    model: "fake-model-2",
    usage: {
      input: 20,
      output: 10,
      cacheRead: 7,
      cacheWrite: 4,
      totalTokens: 30,
      cost: { total: 1.0 },
    },
    stopReason: "length",
  }),
)}
${emitAgentEnd([])}
exit 0
`;
    const result = await runUsageTest(piScript);
    expect(result.exitCode).toBe(0);
    expect(result.usage.turns).toBe(2);
    expect(result.usage.input).toBe(30);
    expect(result.usage.output).toBe(15);
    expect(result.usage.cacheRead).toBe(10);
    expect(result.usage.cacheWrite).toBe(6);
    expect(result.usage.cost).toBe(1.5);
    expect(result.usage.contextTokens).toBe(30);
    expect(result.model).toBe("off");
    expect(result.stopReason).toBe("length");
  });

  test("messages without usage keep defaults and increment turns", async () => {
    const piScript = `#!/bin/sh
${emitMessageEnd({ role: "assistant", content: [{ type: "text", text: "no usage" }], api: "fake", provider: "fake", model: "fake", timestamp: 0 })}
${emitAgentEnd([])}
exit 0
`;
    const result = await runUsageTest(piScript);
    expect(result.exitCode).toBe(0);
    expect(result.usage.turns).toBe(1);
    expect(result.usage.input).toBe(0);
    expect(result.usage.output).toBe(0);
    expect(result.usage.cacheRead).toBe(0);
    expect(result.usage.cacheWrite).toBe(0);
    expect(result.usage.cost).toBe(0);
    expect(result.usage.contextTokens).toBe(0);
    expect(result.usage.contextWindowTokens).toBeUndefined();
  });

  test("non-assistant messages do not affect usage", async () => {
    const piScript = `#!/bin/sh
${emitMessageEnd({
  role: "toolResult",
  content: [{ type: "text", text: "tool result" }],
  api: "fake",
  provider: "fake",
  model: "fake",
  usage: {
    input: 5,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 10,
    cost: { total: 0.1 },
  },
  timestamp: 0,
})}
${emitAgentEnd([])}
exit 0
`;
    const result = await runUsageTest(piScript);
    expect(result.exitCode).toBe(0);
    expect(result.usage.turns).toBe(0);
    expect(result.usage.input).toBe(0);
    expect(result.usage.output).toBe(0);
    expect(result.usage.cacheRead).toBe(0);
    expect(result.usage.cacheWrite).toBe(0);
    expect(result.usage.cost).toBe(0);
    expect(result.usage.contextTokens).toBe(0);
  });

  test("missing cost keeps cost at zero", async () => {
    const piScript = `#!/bin/sh
${emitMessageEnd({ role: "assistant", content: [{ type: "text", text: "no cost" }], api: "fake", provider: "fake", model: "fake", usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3 }, stopReason: "stop", timestamp: 0 })}
${emitAgentEnd([])}
exit 0
`;
    const result = await runUsageTest(piScript);
    expect(result.exitCode).toBe(0);
    expect(result.usage.turns).toBe(1);
    expect(result.usage.input).toBe(1);
    expect(result.usage.output).toBe(2);
    expect(result.usage.cost).toBe(0);
  });

  test("missing totalTokens keeps contextTokens at zero", async () => {
    const piScript = `#!/bin/sh
${emitMessageEnd({ role: "assistant", content: [{ type: "text", text: "no totalTokens" }], api: "fake", provider: "fake", model: "fake", usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop", timestamp: 0 })}
${emitAgentEnd([])}
exit 0
`;
    const result = await runUsageTest(piScript);
    expect(result.exitCode).toBe(0);
    expect(result.usage.contextTokens).toBe(0);
  });

  test("contextWindowTokens omitted when model not found", async () => {
    const piScript = `#!/bin/sh
${emitMessageEnd({ role: "assistant", content: [{ type: "text", text: "no context window" }], api: "fake", provider: "fake", model: "nonexistent", usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { total: 0 } }, stopReason: "stop", timestamp: 0 })}
${emitAgentEnd([])}
exit 0
`;
    const result = await runUsageTest(piScript);
    expect(result.exitCode).toBe(0);
    expect(result.usage.contextWindowTokens).toBeUndefined();
  });

  test("contextWindowTokens set from valid model provider and model", async () => {
    const piScript = `#!/bin/sh
${emitMessageEnd({ role: "assistant", content: [{ type: "text", text: "done" }], api: "fake", provider: "openai", model: "gpt-4.1", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } }, stopReason: "stop", timestamp: 0 })}
${emitAgentEnd([])}
exit 0
`;
    const result = await runUsageTest(piScript);
    expect(result.exitCode).toBe(0);
    expect(result.usage.contextWindowTokens).toBe(1_047_576);
  });

  test("tool-result message_end delivers the tool result message", async () => {
    const message = {
      role: "toolResult" as const,
      toolCallId: "tc-1",
      toolName: "bash",
      content: [{ type: "text" as const, text: "tool output" }],
      isError: false,
      timestamp: 0,
    };
    const piScript = `#!/bin/sh
${emitMessageEnd(message)}
${emitAgentEnd([])}
exit 0
`;
    const result = await runUsageTest(piScript);
    expect(result.exitCode).toBe(0);
    expect(result.messages).toContainEqual(message);
    expect(result.usage.turns).toBe(0);
  });
});

test("tool_execution_update event updates activity text", async () => {
  const piScript = `#!/bin/sh
${emitToolExecutionStart("tc-1", "subagent", { agent: "build" })}
printf '%s\\n' ${shellQuote(makeSubagentToolUpdateLine("bash: make build", { toolCallId: "tc-1" }))}
${emitToolExecutionEnd("tc-1", "subagent")}
${emitAgentEnd([])}
exit 0
`;
  const { cwd } = await setupTest({ piScript });
  const texts: string[] = [];
  const { result } = await runSingleAgent(
    cwd,
    [hangAgent],
    "hang",
    "task",
    undefined,
    (update) => {
      texts.push(update.content[0]?.text ?? "");
    },
    makeSubagentDetails,
    undefined,
    "off",
  );
  expect(result.exitCode).toBe(0);
  expect(texts).toContain("subagent: build - bash: make build");
  expect(result.progress?.activityText).toBeUndefined();
});

test("runSingleAgent emits unknown-event diagnostics when debugEventDiagnostics is enabled", async () => {
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
printf '%s\\n' 'not valid json'
printf '%s\\n' '{"type":"unknown_kind","payload":1}'
${emitMessageEnd(makeAssistantMessage("done"))}
${emitAgentEnd([])}
exit 0
`,
  });
  const stderrWrite = spyOn(process.stderr, "write").mockReturnValue(true);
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
    true,
  );
  expect(result.exitCode).toBe(0);
  expect(stderrWrite.mock.calls.map(([chunk]) => String(chunk))).toEqual([
    "[pi-subagent:unknown-event] malformed: not valid json\n",
    '[pi-subagent:unknown-event] unknown: {"type":"unknown_kind","payload":1}\n',
  ]);
});

test("throwing onChildUsageTree callbacks never disrupt child event handling", async () => {
  const sampleTree = { id: "nested-child", agent: "worker" };
  const endTree = { id: "nested-end", agent: "worker" };
  const received: unknown[] = [];
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
${emitToolExecutionStart("tc-end", "subagent")}
${emitChildRecord({
  type: "tool_execution_update",
  toolCallId: "tc-end",
  toolName: "subagent",
  partialResult: {
    content: [{ type: "text", text: "nested" }],
    details: {
      results: [],
      usageTree: sampleTree,
    },
  },
})}
${emitChildRecord({
  type: "tool_execution_end",
  toolCallId: "tc-end",
  toolName: "subagent",
  result: { content: [], details: { usageTree: endTree } },
  isError: false,
})}
${emitMessageEnd({ role: "assistant", content: [{ type: "text", text: "done" }] })}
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
    undefined,
    makeSubagentDetails,
    undefined,
    "off",
    false,
    {
      onChildUsageTree: (tree) => {
        received.push(tree);
        throw new Error("delivery sink failure");
      },
    },
  );
  expect(result.exitCode).toBe(0);
  expect(result.finalOutput).toBe("done");
  expect(received).toEqual([sampleTree, endTree]);
});

describe("stdout record framing", () => {
  function makeFramedChild(options?: {
    debug?: boolean;
    onChildUsageTree?: (usageTree: unknown) => void;
  }) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const state: SubagentState = {
      result: makeRuntimeResult(),
      runtimeLimits: getSubagentRuntimeLimits({}),
      wasAborted: false,
    };
    let updates = 0;
    const terminationReasons: string[] = [];
    setupChildProcess(
      Object.assign(new EventEmitter(), {
        stdout,
        stderr,
      }) as unknown as ChildProcess,
      state,
      () => {
        updates += 1;
      },
      async (reason) => {
        terminationReasons.push(reason);
      },
      options?.debug ?? false,
      options?.onChildUsageTree,
    );
    return {
      state,
      terminationReasons,
      updateCount: () => updates,
      write: (chunk: string | Buffer) => {
        stdout.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      },
      end: async () => {
        const ended = once(stdout, "end");
        stdout.end();
        await ended;
      },
    };
  }

  test("preserves a UTF-8 character split across reads", () => {
    const framed = makeFramedChild();
    const text = "héllo 😀 日本語";
    const record = serializeChildRecord({
      type: "message_end",
      message: makeAssistantMessage(text),
    });
    const bytes = Buffer.from(`${record}\n`, "utf8");
    const emojiStart = bytes.indexOf(Buffer.from("😀", "utf8"));
    expect(emojiStart).toBeGreaterThan(0);
    framed.write(bytes.subarray(0, emojiStart + 2));
    framed.write(bytes.subarray(emojiStart + 2));
    expect(framed.state.result.messages).toHaveLength(1);
    expect(framed.state.result.finalOutput).toBe(text);
    expect(framed.updateCount()).toBe(1);
  });

  test("preserves U+2028 and U+2029 inside one record", () => {
    const framed = makeFramedChild();
    const text = "line one\u2028line two\u2029line three";
    const record = serializeChildRecord({
      type: "message_end",
      message: makeAssistantMessage(text),
    });
    expect(record).toContain("\u2028");
    expect(record).toContain("\u2029");
    framed.write(`${record}\n`);
    expect(framed.state.result.messages).toHaveLength(1);
    expect(framed.state.result.finalOutput).toBe(text);
    expect(framed.updateCount()).toBe(1);
  });

  test("joins a CRLF terminator split across reads", () => {
    const framed = makeFramedChild();
    const first = serializeChildRecord({
      type: "message_end",
      message: makeAssistantMessage("first"),
    });
    const second = serializeChildRecord({
      type: "message_end",
      message: makeAssistantMessage("second"),
    });
    framed.write(`${first}\r`);
    framed.write(`\n${second}\r\n`);
    expect(framed.state.result.messages).toHaveLength(2);
    expect(framed.state.result.finalOutput).toBe("second");
    expect(framed.updateCount()).toBe(2);
  });

  test("does not split a record at a lone CR", () => {
    const framed = makeFramedChild();
    const record = serializeChildRecord({
      type: "message_end",
      message: makeAssistantMessage("lone CR"),
    }).replace(",", ",\r");
    const firstCr = record.indexOf("\r");
    expect(firstCr).toBeGreaterThan(0);
    framed.write(record.slice(0, firstCr + 1));
    framed.write(record.slice(firstCr + 1));
    framed.write("\n");
    expect(framed.state.result.messages).toHaveLength(1);
    expect(framed.state.result.finalOutput).toBe("lone CR");
    expect(framed.updateCount()).toBe(1);
  });

  test("skips malformed input before a valid record and keeps diagnostics", () => {
    const stderrWrite = spyOn(process.stderr, "write").mockReturnValue(true);
    const framed = makeFramedChild({ debug: true });
    const valid = serializeChildRecord({
      type: "message_end",
      message: makeAssistantMessage("recovered"),
    });
    framed.write("not valid json\r");
    framed.write(`\n${valid}\n`);
    expect(framed.state.result.messages).toHaveLength(1);
    expect(framed.state.result.finalOutput).toBe("recovered");
    expect(framed.updateCount()).toBe(1);
    expect(stderrWrite.mock.calls.map(([chunk]) => String(chunk))).toEqual([
      "[pi-subagent:unknown-event] malformed: not valid json\n",
    ]);
  });

  test("debug diagnostics skip pi events the parent ignores", () => {
    const stderrWrite = spyOn(process.stderr, "write").mockReturnValue(true);
    const framed = makeFramedChild({ debug: true });
    framed.write('{"type":"agent_end","messages":[]}\n');
    framed.write('{"type":"future_event"}\n');
    expect(stderrWrite.mock.calls.map(([chunk]) => String(chunk))).toEqual([
      '[pi-subagent:unknown-event] unknown: {"type":"future_event"}\n',
    ]);
  });

  test("ignores a message_end record without a message", () => {
    const framed = makeFramedChild();
    framed.write('{"type":"message_end"}\n');
    expect(framed.state.result.messages).toEqual([]);
    expect(framed.updateCount()).toBe(0);
  });

  test("requests no termination after repeated settlements once the grace timer clears", () => {
    jest.useFakeTimers();
    const framed = makeFramedChild();
    const { agentEndGraceMs } = framed.state.runtimeLimits;
    framed.write('{"type":"agent_settled"}\n');
    framed.write('{"type":"agent_settled"}\n');

    clearGraceTimer(framed.state);
    jest.advanceTimersByTime(agentEndGraceMs);

    expect(framed.terminationReasons).toEqual([]);
  });

  test("leaves the settlement grace timer unreferenced so it never holds the process open", () => {
    const framed = makeFramedChild();
    framed.write('{"type":"agent_settled"}\n');

    expect(framed.state.agentEndGraceTimer?.hasRef()).toBe(false);
    clearGraceTimer(framed.state);
  });

  test("delivers end usage during a sibling run and replaces delayed replay", () => {
    expect(
      registerRootInstance({
        id: "root-usage",
        agent: "planner",
        instanceName: "able-cedar",
        startedAt: 1_000,
      }).ok,
    ).toBe(true);
    const received: unknown[] = [];
    const framed = makeFramedChild({
      onChildUsageTree: (tree) => {
        received.push(tree);
        attachChildSubtree("root-usage", tree);
      },
    });
    const tree = {
      id: "child-end",
      agent: "worker",
      instanceName: "swift-fox",
      ordinal: 1,
      startedAt: 1_100,
      status: "success",
      durationMs: 25,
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

    framed.write(
      `${serializeChildRecord({
        type: "tool_execution_start",
        toolCallId: "call-a",
        toolName: "subagent",
        args: { agent: "worker" },
      })}\n`,
    );
    framed.write(
      `${serializeChildRecord({
        type: "tool_execution_start",
        toolCallId: "call-b",
        toolName: "subagent",
        args: { agent: "writer" },
      })}\n`,
    );
    framed.write(
      `${serializeChildRecord({
        type: "tool_execution_end",
        toolCallId: "call-a",
        toolName: "subagent",
        result: {
          content: [],
          details: { results: [], usageTree: tree },
        },
        isError: false,
        usageTree: { id: "spoofed" },
      })}\n`,
    );

    expect(received).toEqual([tree]);
    const afterEnd = queryRootRunUsage("root-usage");
    expect(afterEnd?.run.children.map((child) => child.id)).toEqual([
      "child-end",
    ]);
    expect(afterEnd?.rollup.instances).toBe(2);
    expect(afterEnd?.rollup.usage.input).toBe(5);

    framed.write(
      `${serializeChildRecord({
        type: "tool_execution_update",
        toolCallId: "call-b",
        toolName: "subagent",
        partialResult: { content: [], details: { results: [] } },
      })}\n`,
    );
    framed.write(
      `${serializeChildRecord({
        type: "tool_execution_end",
        toolCallId: "call-b",
        toolName: "subagent",
        result: { content: [], details: { results: [] } },
        isError: false,
      })}\n`,
    );
    framed.write(
      `${serializeChildRecord({
        type: "message_end",
        message: {
          role: "toolResult",
          toolCallId: "call-a",
          toolName: "subagent",
          content: [],
          details: { results: [], usageTree: tree },
          isError: false,
          timestamp: 0,
        },
      })}\n`,
    );

    expect(received).toEqual([tree, tree]);
    const afterReplay = queryRootRunUsage("root-usage");
    expect(afterReplay?.rollup).toEqual(afterEnd?.rollup);
    expect(afterReplay?.run.children).toHaveLength(1);
  });

  test("delivers end usage before emitting the end update", () => {
    const updatesAtDelivery: number[] = [];
    const framed = makeFramedChild({
      onChildUsageTree: () => updatesAtDelivery.push(framed.updateCount()),
    });

    framed.write(
      `${serializeChildRecord({
        type: "tool_execution_end",
        toolCallId: "call-a",
        toolName: "subagent",
        result: { content: [], details: { usageTree: { id: "child-end" } } },
        isError: false,
      })}\n`,
    );

    expect(updatesAtDelivery).toEqual([0]);
    expect(framed.updateCount()).toBe(1);
  });

  test("processes a final unterminated record once on stdout end", async () => {
    const framed = makeFramedChild();
    const text = "unterminated final record";
    const record = serializeChildRecord({
      type: "message_end",
      message: makeAssistantMessage(text),
    });
    framed.write(record);
    expect(framed.state.result.messages).toHaveLength(0);
    expect(framed.updateCount()).toBe(0);
    await framed.end();
    expect(framed.state.result.messages).toHaveLength(1);
    expect(framed.state.result.finalOutput).toBe(text);
    expect(framed.updateCount()).toBe(1);
  });
});
