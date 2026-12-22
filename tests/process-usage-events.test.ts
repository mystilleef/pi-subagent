import { describe, expect, spyOn, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import {
  type SubagentState,
  setupChildProcess,
} from "../src/child/event-stream.js";
import { runSingleAgent } from "../src/child/process.js";
import { getSubagentRuntimeLimits } from "../src/shared/limits.js";
import type { SingleResult } from "../src/shared/types.js";
import {
  emitAgentEnd,
  emitChildRecord,
  emitMessageEnd,
  hangAgent,
  makeAssistantMessage,
  makeRuntimeResult,
  makeSubagentDetails,
  serializeChildRecord,
  setupHooks,
  setupTest,
} from "./helpers.js";

setupHooks();

test("runSingleAgent writes unknown events to stderr when debug diagnostics enabled", async () => {
  const stderrWrite = process.stderr.write;
  const written: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
printf '%s\n' 'malformed json'
printf '%s\n' '{"type":"unknown_type","data":1}'
${emitMessageEnd(makeAssistantMessage("done"))}
${emitAgentEnd([])}
exit 0
`,
  });
  try {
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
    expect(written.some((w) => w.includes("malformed"))).toBe(true);
    expect(written.some((w) => w.includes("unknown"))).toBe(true);
  } finally {
    process.stderr.write = stderrWrite;
  }
});

describe("usage accumulation via runSingleAgent", () => {
  async function runUsageTest(
    piScript: string,
    options?: { debug?: boolean },
  ): Promise<SingleResult> {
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
      options?.debug,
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

  test.each([
    {
      name: "non-assistant messages do not affect usage",
      piScript: `#!/bin/sh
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
`,
      expectedTurns: 0,
      expectedInput: 0,
      expectedOutput: 0,
      expectedCacheRead: 0,
      expectedCacheWrite: 0,
      expectedCost: 0,
      expectedContextTokens: 0,
    },
    {
      name: "multiple assistant messages accumulate cache and cost correctly",
      piScript: `#!/bin/sh
${emitMessageEnd(makeAssistantMessage("first", { usage: { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, totalTokens: 150, cost: { total: 2.5 } } }))}
${emitMessageEnd(makeAssistantMessage("second", { usage: { input: 200, output: 100, cacheRead: 20, cacheWrite: 10, totalTokens: 300, cost: { total: 5.0 } } }))}
${emitMessageEnd(makeAssistantMessage("third", { usage: { input: 50, output: 25, cacheRead: 5, cacheWrite: 2, totalTokens: 75, cost: { total: 1.25 } } }))}
${emitAgentEnd([])}
exit 0
`,
      expectedTurns: 3,
      expectedInput: 350,
      expectedOutput: 175,
      expectedCacheRead: 35,
      expectedCacheWrite: 17,
      expectedCost: 8.75,
      expectedContextTokens: 75,
    },
  ])("$name", async (row) => {
    const piScript = row.piScript;
    const result = await runUsageTest(piScript);
    expect(result.exitCode).toBe(0);
    expect(result.usage.turns).toBe(row.expectedTurns);
    expect(result.usage.input).toBe(row.expectedInput);
    expect(result.usage.output).toBe(row.expectedOutput);
    expect(result.usage.cacheRead).toBe(row.expectedCacheRead);
    expect(result.usage.cacheWrite).toBe(row.expectedCacheWrite);
    expect(result.usage.cost).toBe(row.expectedCost);
    expect(result.usage.contextTokens).toBe(row.expectedContextTokens);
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

  test("model and stopReason set from last assistant message", async () => {
    const piScript = `#!/bin/sh
${emitMessageEnd(makeAssistantMessage("first", { model: "model-a", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } } }))}
${emitMessageEnd(makeAssistantMessage("second", { model: "model-b", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } }, stopReason: "length" }))}
${emitAgentEnd([])}
exit 0
`;
    const result = await runUsageTest(piScript);
    expect(result.exitCode).toBe(0);
    expect(result.model).toBe("off");
    expect(result.stopReason).toBe("length");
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
${emitChildRecord({ type: "tool_execution_update", toolName: "bash", partialResult: { content: [], details: {} } })}
${emitAgentEnd([])}
exit 0
`;
  const { cwd } = await setupTest({ piScript });
  let lastUpdate: unknown;
  const { result } = await runSingleAgent(
    cwd,
    [hangAgent],
    "hang",
    "task",
    undefined,
    (update) => {
      lastUpdate = update;
    },
    makeSubagentDetails,
    undefined,
    "off",
  );
  expect(result.exitCode).toBe(0);
  expect(lastUpdate).toBeDefined();
});

test.each([
  {
    name: "debug event diagnostics logs malformed JSON",
    piScript: `#!/bin/sh
printf '%s\n' 'not valid json'
${emitAgentEnd([])}
exit 0
`,
    expectedStderrChunk: "[pi-subagent:unknown-event] malformed:",
  },
  {
    name: "debug event diagnostics logs unknown event types",
    piScript: `#!/bin/sh
printf '%s\n' '{"type":"unknown_type","data":"test"}'
${emitAgentEnd([])}
exit 0
`,
    expectedStderrChunk: "[pi-subagent:unknown-event] unknown:",
  },
])("$name", async (row) => {
  const piScript = row.piScript;
  const { cwd } = await setupTest({ piScript });
  const stderrChunks: string[] = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(typeof chunk === "string" ? chunk : chunk.toString());
    return true;
  }) as typeof process.stderr.write;
  try {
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
    expect(
      stderrChunks.some((chunk) => chunk.includes(row.expectedStderrChunk)),
    ).toBe(true);
  } finally {
    process.stderr.write = originalWrite;
  }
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
  const stderrChunks: string[] = [];
  const writeSpy = spyOn(process.stderr, "write").mockImplementation(((
    chunk: string | Uint8Array,
  ) => {
    stderrChunks.push(typeof chunk === "string" ? chunk : chunk.toString());
    return true;
  }) as typeof process.stderr.write);
  try {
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
    const diagnostic = stderrChunks.join("");
    expect(diagnostic).toContain("[pi-subagent:unknown-event]");
    expect(diagnostic).toContain("malformed:");
    expect(diagnostic).toContain("unknown:");
  } finally {
    writeSpy.mockRestore();
  }
});

test("throwing onChildUsageTree callbacks never disrupt child event handling", async () => {
  const sampleTree = { id: "nested-child", agent: "worker" };
  const received: unknown[] = [];
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
${emitChildRecord({
  type: "tool_execution_update",
  toolName: "subagent",
  partialResult: {
    content: [{ type: "text", text: "nested" }],
    details: {
      results: [],
      usageTree: { id: "nested-child", agent: "worker" },
    },
  },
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
  expect(received).toEqual([sampleTree]);
});

describe("stdout record framing", () => {
  function makeFramedChild(options?: { debug?: boolean }) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const state: SubagentState = {
      result: makeRuntimeResult(),
      runtimeLimits: getSubagentRuntimeLimits({}),
      wasAborted: false,
    };
    let updates = 0;
    setupChildProcess(
      Object.assign(new EventEmitter(), {
        stdout,
        stderr,
      }) as unknown as ChildProcess,
      state,
      () => {
        updates += 1;
      },
      async () => {},
      options?.debug ?? false,
    );
    return {
      state,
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
    const written: string[] = [];
    const stderrWrite = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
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
      expect(written.join("")).toBe(
        "[pi-subagent:unknown-event] malformed: not valid json\n",
      );
    } finally {
      process.stderr.write = stderrWrite;
    }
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
