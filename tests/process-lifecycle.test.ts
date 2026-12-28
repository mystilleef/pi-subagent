import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import type { AgentConfig } from "../src/agent/agents.js";
import {
  formatAgentFailure,
  MISSING_COMPLETE_REASON,
} from "../src/child/complete-outcome.js";
import {
  getAgentEndTimeoutExitCode,
  hasCompletedAgentOutput,
  runSingleAgent,
  waitForSubagentProcess,
} from "../src/child/process.js";
import { createSubagentError } from "../src/progress/result-details.js";
import {
  detectMessageError,
  hasSubagentFailed,
} from "../src/shared/message-utils.js";
import type { SingleResult } from "../src/shared/types.js";
import { TOOL_RESULT_FAILED_MESSAGE } from "../src/shared/types.js";
import {
  createAgentEndTimeoutScenarioRunner,
  emitAgentEnd,
  emitAgentSettled,
  emitDoneWithComplete,
  emitMessageEnd,
  HANG_PI_SCRIPT,
  hangAgent,
  makeAssistantMessage,
  makeRuntimeResult,
  makeSubagentDetails,
  serializeChildRecord,
  setupHooks,
  setupTest,
  shellQuote,
  waitForPath,
  withEnv,
} from "./helpers.js";

setupHooks();

const runAgentEndTimeoutScenario = createAgentEndTimeoutScenarioRunner();

const unknownAgentCases: {
  name: string;
  agents: AgentConfig[];
  expectedAvailable: string;
}[] = [
  {
    name: "lists the available agent names",
    agents: [hangAgent],
    expectedAvailable: '"hang"',
  },
  {
    name: "reports none when the agents list is empty",
    agents: [],
    expectedAvailable: "none",
  },
];

test.each(unknownAgentCases)(
  "runSingleAgent reports unknown agents and $name",
  async (row) => {
    const { result } = await runSingleAgent(
      "/tmp",
      row.agents,
      "missing",
      "task",
      undefined,
      undefined,
      makeSubagentDetails,
      undefined,
      "off",
    );
    expect(result.exitCode).toBe(1);
    expect(result.agentSource).toBe("unknown");
    expect(result.verdict).toBe("failed");
    expect(result.stderr).toBe(
      `Unknown agent: "missing". Available agents: ${row.expectedAvailable}.`,
    );
  },
);

test("runSingleAgent reports default depth limit with effective max depth", async () => {
  process.env.PI_SUBAGENT_DEPTH = "5";
  const { result } = await runSingleAgent(
    "/tmp",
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
  expect(result.verdict).toBe("failed");
  expect(result.stderr).toContain("depth 5/5");
});

test("runSingleAgent uses env-configured max depth", async () => {
  process.env.PI_SUBAGENT_DEPTH = "4";
  process.env.PI_SUBAGENT_MAX_DEPTH = "5";
  const { cwd } = await setupTest();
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
  expect(result.finalOutput).toBe("done");
});

test("runSingleAgent reports clamped env max depth", async () => {
  process.env.PI_SUBAGENT_DEPTH = "10";
  process.env.PI_SUBAGENT_MAX_DEPTH = "99";
  const { result } = await runSingleAgent(
    "/tmp",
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
  expect(result.stderr).toContain("depth 10/10");
});

test.each([
  {
    name: "runSingleAgent truncates stderr to env-configured byte cap",
    maxStderrBytes: "7",
    piScript: `#!/bin/sh
printf 'abcdefghij' >&2
${emitDoneWithComplete()}
${emitAgentEnd([])}
exit 0
`,
    expectedStderr: "abcdefg",
  },
  {
    name: "runSingleAgent keeps empty stderr under configured byte cap",
    maxStderrBytes: "1",
    piScript: `#!/bin/sh
${emitDoneWithComplete()}
${emitAgentEnd([])}
exit 0
`,
    expectedStderr: "",
  },
])("$name", async (row) => {
  process.env.PI_SUBAGENT_MAX_STDERR_BYTES = row.maxStderrBytes;
  const { cwd } = await setupTest({
    piScript: row.piScript,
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
  );
  expect(result.stderr).toBe(row.expectedStderr);
});

test("runSingleAgent truncates multibyte stderr at valid UTF-8 byte boundaries", async () => {
  process.env.PI_SUBAGENT_MAX_STDERR_BYTES = "7";
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
printf 'a😀b中c' >&2
${emitDoneWithComplete()}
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
  );
  expect(result.stderr).toBe("a😀b");
  expect(Buffer.byteLength(result.stderr, "utf-8")).toBeLessThanOrEqual(7);
  expect(result.stderr).not.toContain("�");
});

test("runSingleAgent caps spawn error stderr by configured byte limit", async () => {
  process.env.PI_SUBAGENT_MAX_STDERR_BYTES = "6";
  const { cwd } = await setupTest();
  const originalArgv1 = process.argv[1];
  const originalExecPath = process.execPath;
  process.argv[1] = "/non/existent/pi";
  process.execPath = "/non/existent/pi_exec";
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
    );
    expect(result.exitCode).toBe(1);
    expect(Buffer.byteLength(result.stderr, "utf-8")).toBeLessThanOrEqual(6);
    expect(result.stderr).not.toContain("�");
  } finally {
    if (originalArgv1 !== undefined) process.argv[1] = originalArgv1;
    process.execPath = originalExecPath;
  }
});

test("runSingleAgent preserves default stdout drain after agent_end", async () => {
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
${emitAgentEnd([])}
sleep 0.05
${emitMessageEnd(makeAssistantMessage("done after agent_end"))}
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
  );
  expect(result.exitCode).toBe(0);
  expect(result.finalOutput).toBe("done after agent_end");
});

test("runSingleAgent processes a final record lacking a line feed", async () => {
  const finalRecord = serializeChildRecord({
    type: "message_end",
    message: makeAssistantMessage("final record", {
      content: [
        { type: "text", text: "final record" },
        {
          type: "toolCall",
          id: "tc-complete",
          name: "complete",
          arguments: { outcome: "Success", status: "favorable" },
        },
      ],
    }),
  });
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
printf '%s' ${shellQuote(finalRecord)}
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
  );
  expect(result.exitCode).toBe(0);
  expect(result.finalOutput).toBe("final record");
  expect(result.outcome).toBe("Success");
});

test("runSingleAgent honors explicit lower agent-end grace", async () => {
  const { result, elapsedMs } = await runAgentEndTimeoutScenario();
  expect(elapsedMs).toBeLessThan(500);
  expect(result.termination?.cancelReason).toBe("agent_end_timeout");
});

test("runSingleAgent default agent-end grace allows natural delayed exit", async () => {
  delete process.env.PI_SUBAGENT_AGENT_END_GRACE_MS;
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
${emitDoneWithComplete()}
${emitAgentEnd([])}
${emitAgentSettled()}
sleep 0.3
${emitMessageEnd(makeAssistantMessage("late output"))}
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
  );
  expect(result.exitCode).toBe(0);
  expect(result.finalOutput).toBe("late output");
  expect(result.termination).toBeUndefined();
});

test("runSingleAgent clears pending grace timer when a settled child exits naturally", async () => {
  process.env.PI_SUBAGENT_AGENT_END_GRACE_MS = "25";
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
${emitDoneWithComplete()}
${emitAgentEnd([])}
${emitAgentSettled()}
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
  );
  expect(result.termination).toBeUndefined();
  await Bun.sleep(75);
  expect(result.termination).toBeUndefined();
});

test("runSingleAgent does not arm grace from agent_end after a valid report", async () => {
  process.env.PI_SUBAGENT_AGENT_END_GRACE_MS = "25";
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
${emitDoneWithComplete()}
${emitAgentEnd([])}
sleep 0.15
${emitMessageEnd(makeAssistantMessage("after agent_end"))}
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
  );
  expect(result.exitCode).toBe(0);
  expect(result.finalOutput).toBe("after agent_end");
  expect(result.termination).toBeUndefined();
});

test("runSingleAgent keeps a pre-settlement stall alive until host abort", async () => {
  process.env.PI_SUBAGENT_AGENT_END_GRACE_MS = "25";
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
trap 'exit 0' TERM
${emitDoneWithComplete()}
${emitAgentEnd([])}
sleep 0.1
printf 'stalled\\n' > stalled.txt
sleep 10 &
wait $!
`,
  });
  const controller = new AbortController();
  const promise = runSingleAgent(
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
  try {
    await waitForPath(path.join(cwd, "stalled.txt"), "pre-settlement stall");
    controller.abort("host abort during stall");
    const outcome = await promise;
    expect(outcome.kind).toBe("aborted");
    expect(outcome.result.termination?.cancelReason).toBe(
      "host abort during stall",
    );
  } finally {
    controller.abort("host abort during stall");
    await promise;
  }
});

test.each([
  { name: "null reason", reason: null },
  { name: "empty string reason", reason: "" },
  { name: "zero reason", reason: 0 },
  { name: "message-less Error reason", reason: new Error("") },
  { name: "whitespace-only string reason", reason: "   " },
])(
  "runSingleAgent cancels cleanly with nonstandard abort reason: $name",
  async (row) => {
    const { cwd } = await setupTest({
      piScript: HANG_PI_SCRIPT,
    });
    const controller = new AbortController();
    const promise = runSingleAgent(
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
    controller.abort(row.reason);
    const nonStandardOutcome = await promise;
    expect(nonStandardOutcome.kind).toBe("aborted");
    expect(nonStandardOutcome.result.termination?.cancelReason).toBe("abort");
  },
);

test("runSingleAgent propagates Error abort reason messages", async () => {
  const { cwd } = await setupTest({
    piScript: HANG_PI_SCRIPT,
  });
  const controller = new AbortController();
  const promise = runSingleAgent(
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
  controller.abort(new Error("host vetoed the run"));
  const outcome = await promise;
  expect(outcome.kind).toBe("aborted");
  expect(outcome.result.termination?.cancelReason).toBe("host vetoed the run");
});

test("runSingleAgent agent-end timeout with empty output returns exit code 1", async () => {
  process.env.PI_SUBAGENT_AGENT_END_GRACE_MS = "25";
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
trap 'exit 0' TERM
${emitAgentEnd([])}
${emitAgentSettled()}
sleep 10 &
wait $!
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
  );
  expect(result.exitCode).toBe(1);
  expect(result.finalOutput).toBe("");
  expect(result.termination?.cancelReason).toBe("agent_end_timeout");
});

test("runSingleAgent treats earlier assistant text as completed output after agent-end timeout", async () => {
  process.env.PI_SUBAGENT_AGENT_END_GRACE_MS = "25";
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
trap 'exit 0' TERM
${emitMessageEnd(makeAssistantMessage("earlier done"))}
${emitMessageEnd(makeAssistantMessage("bash pwd", { content: [{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "pwd" } }] }))}
${emitAgentEnd([])}
${emitAgentSettled()}
sleep 10 &
wait $!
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
  );
  expect(result.exitCode).toBe(0);
  expect(result.finalOutput).toBe("earlier done");
  expect(result.messages).toHaveLength(2);
  expect(result.termination?.cancelReason).toBe("agent_end_timeout");
  expect(result.errorMessage).toBe(formatAgentFailure(MISSING_COMPLETE_REASON));
});

describe("agent_end snapshot messages", () => {
  async function runSnapshotScript(lines: string[]): Promise<SingleResult> {
    const { cwd } = await setupTest({
      piScript: `#!/bin/sh
${lines.join("\n")}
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
    );
    return result;
  }

  test("non-empty agent_end messages neither restore missed output nor duplicate streamed usage", async () => {
    const streamed = makeAssistantMessage("streamed", {
      usage: {
        input: 1,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 3,
        cost: { total: 0.1 },
      },
    });
    const missed = makeAssistantMessage("missed final", {
      usage: {
        input: 3,
        output: 4,
        cacheRead: 1,
        cacheWrite: 2,
        totalTokens: 7,
        cost: { total: 0.2 },
      },
      stopReason: "error",
      errorMessage: "missed error",
    });
    const result = await runSnapshotScript([
      emitMessageEnd(streamed),
      emitAgentEnd([streamed, missed]),
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.finalOutput).toBe("streamed");
    expect(result.messages).toEqual([streamed] as unknown as Message[]);
    expect(result.usage.turns).toBe(1);
    expect(result.usage.input).toBe(1);
    expect(result.usage.output).toBe(2);
    expect(result.usage.cacheRead).toBe(0);
    expect(result.usage.cacheWrite).toBe(0);
    expect(result.usage.cost).toBeCloseTo(0.1);
    expect(result.stopReason).toBe("stop");
    expect(result.errorMessage).toBe(
      formatAgentFailure(MISSING_COMPLETE_REASON),
    );
  });

  test("empty agent_end messages preserve streamed state", async () => {
    const streamed = makeAssistantMessage("streamed only", {
      usage: {
        input: 5,
        output: 6,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 11,
        cost: { total: 0.4 },
      },
      stopReason: "stop",
    });
    const result = await runSnapshotScript([
      emitMessageEnd(streamed),
      emitAgentEnd([]),
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.finalOutput).toBe("streamed only");
    expect(result.messages).toHaveLength(1);
    expect(result.usage.input).toBe(5);
    expect(result.usage.output).toBe(6);
    expect(result.usage.cost).toBe(0.4);
    expect(result.stopReason).toBe("stop");
  });

  describe("when pi continues after agent_end", () => {
    const answer = makeAssistantMessage("the answer");
    const overloaded = makeAssistantMessage("", {
      content: [],
      stopReason: "error",
      errorMessage: "529 overloaded",
    });
    const report = makeAssistantMessage("", {
      content: [
        {
          type: "toolCall",
          id: "tc-1",
          name: "complete",
          arguments: { outcome: "Recovered", status: "favorable" },
        },
      ],
      stopReason: "toolUse",
    });
    const failedRun = [
      emitMessageEnd(answer),
      emitMessageEnd(overloaded),
      emitAgentEnd([answer, overloaded]),
    ];

    test("waits past the grace period and keeps earlier output and usage", async () => {
      process.env.PI_SUBAGENT_AGENT_END_GRACE_MS = "1";
      const result = await runSnapshotScript([
        ...failedRun,
        "sleep 0.05",
        emitMessageEnd(report),
        emitAgentEnd([report]),
      ]);
      expect(result.outcome).toBe("Recovered");
      expect(result.errorMessage).toBeUndefined();
      expect(result.finalOutput).toBe("the answer");
      expect(result.messages).toEqual([
        answer,
        overloaded,
        report,
      ] as unknown as Message[]);
      expect(result.usage.turns).toBe(3);
      expect(result.usage.input).toBe(3);
    });

    test("succeeds when the recovered child hangs after reporting", async () => {
      process.env.PI_SUBAGENT_AGENT_END_GRACE_MS = "25";
      const result = await runSnapshotScript([
        "trap 'exit 143' TERM",
        ...failedRun,
        emitMessageEnd(report),
        emitAgentEnd([report]),
        emitAgentSettled(),
        "sleep 10 &",
        "wait $!",
      ]);
      expect(result.termination?.cancelReason).toBe("agent_end_timeout");
      expect(result.exitCode).toBe(0);
      expect(hasSubagentFailed(result)).toBe(false);
      expect(result.outcome).toBe("Recovered");
      expect(result.finalOutput).toBe("the answer");
      expect(result.usage.turns).toBe(3);
      expect(result.usage.input).toBe(3);
    });

    test("fails with the provider error when every retry fails", async () => {
      const result = await runSnapshotScript([
        ...failedRun,
        emitMessageEnd(overloaded),
        emitAgentEnd([overloaded]),
        emitAgentSettled(),
      ]);
      expect(hasSubagentFailed(result)).toBe(true);
      expect(result.errorMessage).toBe("529 overloaded");
      expect(result.finalOutput).toBe("the answer");
    });
  });
});

test("pre-aborted signal triggers immediate termination", async () => {
  const piScript = `#!/bin/sh
sleep 10
exit 0
`;
  const { cwd } = await setupTest({ piScript });
  const controller = new AbortController();
  controller.abort("pre-aborted");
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
  expect(outcome.result.termination).toBeDefined();
  expect(outcome.result.termination?.cancelReason).toBe("pre-aborted");
});

test("runSingleAgent maps a signal-killed child null exit code to zero", async () => {
  // Without a TERM trap the child dies by signal, so `close` reports a null
  // exit code; runSingleAgent must still normalize it to a numeric value.
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
sleep 10
exit 0
`,
  });
  const controller = new AbortController();
  const promise = runSingleAgent(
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
  controller.abort("signal kill");
  const outcome = await promise;
  expect(outcome.result.exitCode).toBe(0);
  expect(outcome.result.termination?.cancelReason).toBe("signal kill");
});

test.each([
  {
    name: "runSingleAgent prefers toolResult details.outcome over assistant arguments.outcome",
    piScript: `#!/bin/sh
${emitMessageEnd({ role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "complete", arguments: { outcome: "Assistant outcome", status: "favorable" } }] })}
${emitMessageEnd({ role: "toolResult", toolCallId: "tc-1", details: { outcome: "Tool outcome beats assistant" } })}
${emitAgentEnd([])}
exit 0
`,
    expectedOutcome: "Assistant outcome",
  },
  {
    name: "runSingleAgent handles multiple complete calls, newer invalid/blank calls do not block older valid outcomes",
    piScript: `#!/bin/sh
${emitMessageEnd({ role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "complete", arguments: { outcome: "First valid", status: "favorable" } }] })}
${emitMessageEnd({ role: "toolResult", toolCallId: "tc-1", details: { outcome: "First valid" } })}
${emitMessageEnd({ role: "assistant", content: [{ type: "toolCall", id: "tc-2", name: "complete", arguments: { outcome: "   ", status: "favorable" } }] })}
${emitMessageEnd({ role: "toolResult", toolCallId: "tc-2", details: { outcome: "   " } })}
${emitAgentEnd([])}
exit 0
`,
    expectedOutcome: "First valid",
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

test("runSingleAgent ignores blank or malformed outcomes", async () => {
  const piScript = `#!/bin/sh
${emitMessageEnd({ role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "complete", arguments: { outcome: "   ", status: "favorable" } }] })}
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
  expect(result.errorMessage).toBe(formatAgentFailure(MISSING_COMPLETE_REASON));
});

test("runSingleAgent reads completion from arguments despite failed complete toolResult", async () => {
  const piScript = `#!/bin/sh
${emitMessageEnd({ role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "complete", arguments: { outcome: "Should be ignored", status: "favorable" } }] })}
${emitMessageEnd({ role: "toolResult", toolCallId: "tc-1", isError: true })}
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
  expect(result.outcome).toBe("Should be ignored");
});

test("runSingleAgent preserves outcome during agent-end timeout with no assistant text", async () => {
  process.env.PI_SUBAGENT_AGENT_END_GRACE_MS = "25";
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
trap 'exit 0' TERM
${emitMessageEnd({ role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "complete", arguments: { outcome: "Timed out outcome", status: "favorable" } }] })}
${emitMessageEnd({ role: "toolResult", toolCallId: "tc-1", details: { outcome: "Timed out outcome" } })}
${emitAgentEnd([])}
${emitAgentSettled()}
sleep 10 &
wait $!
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
  );
  expect(result.exitCode).toBe(0);
  expect(result.outcome).toBe("Timed out outcome");
  expect(result.termination?.cancelReason).toBe("agent_end_timeout");
});

test("runSingleAgent deletes extracted outcome when child exits non-zero", async () => {
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
${emitMessageEnd({ role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "complete", arguments: { outcome: "Should be deleted", status: "favorable" } }] })}
${emitMessageEnd({ role: "toolResult", toolCallId: "tc-1", details: { outcome: "Should be deleted" } })}
${emitAgentEnd([])}
exit 1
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
  );
  expect(result.exitCode).toBe(1);
  expect(result.outcome).toBeUndefined();
});

test("runSingleAgent deletes extracted outcome when host aborts after outcome", async () => {
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
trap 'exit 0' TERM
${emitMessageEnd({ role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "complete", arguments: { outcome: "Aborted outcome", status: "favorable" } }] })}
${emitMessageEnd({ role: "toolResult", toolCallId: "tc-1", details: { outcome: "Aborted outcome" } })}
${emitAgentEnd([])}
sleep 10 &
wait $!
`,
  });
  const controller = new AbortController();
  const promise = runSingleAgent(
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
  controller.abort("host abort after outcome");
  const outcome = await promise;
  expect(outcome.kind).toBe("aborted");
  expect(outcome.result.outcome).toBeUndefined();
  expect(outcome.result.termination?.cancelReason).toBe(
    "host abort after outcome",
  );
});

test("runSingleAgent clears accumulated stderr on aborted results", async () => {
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
trap 'exit 0' TERM
${emitMessageEnd(makeAssistantMessage("first"))}
printf 'noise from child\\n' >&2
${emitMessageEnd(makeAssistantMessage("second"))}
sleep 10 &
wait $!
`,
  });
  const updates = Promise.withResolvers<void>();
  let updateCount = 0;
  const controller = new AbortController();
  const promise = runSingleAgent(
    cwd,
    [hangAgent],
    "hang",
    "task",
    controller.signal,
    () => {
      updateCount += 1;
      if (updateCount === 2) updates.resolve();
    },
    makeSubagentDetails,
    undefined,
    "off",
  );
  await updates.promise;
  controller.abort("host stop");
  const outcome = await promise;
  expect(outcome.kind).toBe("aborted");
  expect(outcome.result.termination?.cancelReason).toBe("host stop");
  expect(outcome.result.stderr).toBe("");
});

describe("completion verdict precedence", () => {
  async function runScript(body: string, exitCode = 0): Promise<SingleResult> {
    const { cwd } = await setupTest({
      piScript: `#!/bin/sh
${body}
exit ${exitCode}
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
    );
    return result;
  }

  test.each(["favorable", "unfavorable"] as const)(
    "reported %s records outcome and verdict despite an unresolved tool error",
    async (status) => {
      const result = await runScript(`
${emitMessageEnd(makeAssistantMessage("working"))}
${emitMessageEnd(makeAssistantMessage("bash false", { content: [{ type: "toolCall", id: "tc-bash", name: "bash", arguments: { command: "false" } }], stopReason: "toolUse" }))}
${emitMessageEnd({ role: "toolResult", toolCallId: "tc-bash", isError: true, content: [{ type: "text", text: "error" }] })}
${emitMessageEnd(makeAssistantMessage("done", { content: [{ type: "toolCall", id: "tc-complete", name: "complete", arguments: { outcome: "recovered", status } }], stopReason: "toolUse" }))}
${emitAgentEnd([])}
`);
      expect(result.exitCode).toBe(0);
      expect(detectMessageError(result.messages ?? [])).toBe(true);
      expect(result.verdict).toBe(status);
      expect(result.outcome).toBe("recovered");
      expect(hasSubagentFailed(result)).toBe(false);
    },
  );

  test.each(["favorable", "unfavorable"] as const)(
    "reported %s overrides a stale provider error and stopReason error",
    async (status) => {
      const result = await runScript(`
${emitMessageEnd(makeAssistantMessage("attempt failed", { stopReason: "error", errorMessage: "stale provider error" }))}
${emitMessageEnd(makeAssistantMessage("done", { content: [{ type: "toolCall", id: "tc-complete", name: "complete", arguments: { outcome: "finished", status } }], stopReason: "error" }))}
${emitAgentEnd([])}
`);
      expect(result.exitCode).toBe(0);
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toBe("stale provider error");
      expect(result.verdict).toBe(status);
      expect(result.outcome).toBe("finished");
      expect(hasSubagentFailed(result)).toBe(false);
    },
  );

  test("reported failed sets errorMessage from the trimmed reason and does not record outcome", async () => {
    const result = await runScript(`
${emitMessageEnd(
  makeAssistantMessage("partial work", {
    content: [
      { type: "text", text: "partial work" },
      {
        type: "toolCall",
        id: "tc-complete",
        name: "complete",
        arguments: { outcome: "  missing required spec  ", status: "failed" },
      },
    ],
    stopReason: "toolUse",
  }),
)}
${emitAgentEnd([])}
`);
    expect(result.exitCode).toBe(0);
    expect(result.verdict).toBe("failed");
    expect(result.outcome).toBeUndefined();
    expect(result.errorMessage).toBe(
      formatAgentFailure("missing required spec"),
    );
    expect(hasSubagentFailed(result)).toBe(true);
    expect(createSubagentError(result).message).toBe(
      "Agent failed: missing required spec",
    );
  });

  test("reported failed keeps its reason despite an unresolved tool error", async () => {
    const result = await runScript(`
${emitMessageEnd(makeAssistantMessage("working"))}
${emitMessageEnd(makeAssistantMessage("bash false", { content: [{ type: "toolCall", id: "tc-bash", name: "bash", arguments: { command: "false" } }], stopReason: "toolUse" }))}
${emitMessageEnd({ role: "toolResult", toolCallId: "tc-bash", isError: true, content: [{ type: "text", text: "error" }] })}
${emitMessageEnd(makeAssistantMessage("done", { content: [{ type: "toolCall", id: "tc-complete", name: "complete", arguments: { outcome: "missing required spec", status: "failed" } }], stopReason: "toolUse" }))}
${emitAgentEnd([])}
`);
    expect(result.exitCode).toBe(0);
    expect(detectMessageError(result.messages ?? [])).toBe(true);
    expect(result.verdict).toBe("failed");
    expect(result.outcome).toBeUndefined();
    expect(result.errorMessage).toBe(
      formatAgentFailure("missing required spec"),
    );
    expect(hasSubagentFailed(result)).toBe(true);
    expect(createSubagentError(result).message).toBe(
      "Agent failed: missing required spec",
    );
  });

  test.each(["favorable", "unfavorable", "failed"] as const)(
    "non-zero exit keeps prior failure message regardless of reported %s",
    async (status) => {
      const result = await runScript(
        `
${emitMessageEnd(makeAssistantMessage("attempt", { content: [{ type: "toolCall", id: "tc-complete", name: "complete", arguments: { outcome: "Reported outcome", status } }], stopReason: "error", errorMessage: "prior provider failure" }))}
${emitAgentEnd([])}
`,
        1,
      );
      expect(result.exitCode).toBe(1);
      expect(result.verdict).toBe("failed");
      expect(result.outcome).toBeUndefined();
      expect(result.errorMessage).toBe("prior provider failure");
      expect(hasSubagentFailed(result)).toBe(true);
      expect(createSubagentError(result).message).toBe(
        "Agent error: prior provider failure",
      );
    },
  );

  test("existing provider errorMessage keeps prior failure text", async () => {
    const result = await runScript(`
${emitMessageEnd(makeAssistantMessage("error text", { stopReason: "error", errorMessage: "provider failed" }))}
${emitAgentEnd([])}
`);
    expect(result.exitCode).toBe(0);
    expect(result.verdict).toBe("failed");
    expect(result.outcome).toBeUndefined();
    expect(result.errorMessage).toBe("provider failed");
    expect(hasSubagentFailed(result)).toBe(true);
    expect(createSubagentError(result).message).toBe(
      "Agent error: provider failed",
    );
  });

  test.each([
    { name: "missing status", status: undefined },
    { name: "unknown status", status: "partial" },
    { name: "legacy success status", status: "success" },
    { name: "legacy failure status", status: "failure" },
  ])(
    "invalid complete call with $name fails as a missing report",
    async (row) => {
      const argumentsObject: Record<string, unknown> = {
        outcome: "incomplete",
        ...(row.status === undefined ? {} : { status: row.status }),
      };
      const result = await runScript(`
${emitMessageEnd(makeAssistantMessage("done", { content: [{ type: "toolCall", id: "tc-complete", name: "complete", arguments: argumentsObject }], stopReason: "toolUse" }))}
${emitAgentEnd([])}
`);
      expect(result.exitCode).toBe(0);
      expect(result.verdict).toBe("failed");
      expect(result.outcome).toBeUndefined();
      expect(result.errorMessage).toBe(
        formatAgentFailure(MISSING_COMPLETE_REASON),
      );
      expect(hasSubagentFailed(result)).toBe(true);
      expect(createSubagentError(result).message).toBe(
        `Agent failed: ${MISSING_COMPLETE_REASON}`,
      );
    },
  );

  test("clean run with text alone fails with the missing-report reason", async () => {
    const result = await runScript(`
${emitMessageEnd(makeAssistantMessage("finished text"))}
${emitAgentEnd([])}
`);
    expect(result.exitCode).toBe(0);
    expect(result.verdict).toBe("failed");
    expect(result.outcome).toBeUndefined();
    expect(result.errorMessage).toBe(
      "Agent failed: Subagent ended without calling complete.",
    );
    expect(hasSubagentFailed(result)).toBe(true);
    expect(createSubagentError(result).message).toBe(
      "Agent failed: Subagent ended without calling complete.",
    );
  });
});

describe("process cleanup", () => {
  test("runSingleAgent destroys idle streams when the child exits with an inherited open pipe", async () => {
    const { cwd } = await setupTest({
      piScript: `#!/bin/sh
${emitDoneWithComplete()}
${emitAgentEnd([])}
(sleep 0.5 &)
exit 0
`,
    });
    // Fixture teardown reaps the sleeper with the child's process group.
    const startedAt = Date.now();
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
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(50);
    expect(result.exitCode).toBe(0);
    expect(result.finalOutput).toBe("done");
  });

  test("waitForSubagentProcess destroys streams on the hard timer when data keeps arriving after exit", async () => {
    const hardMs = 250;
    const { binDir, cwd } = await setupTest({
      piScript: `#!/bin/sh
(while echo tick; do sleep 0.02; done) &
exit 0
`,
    });
    // The inherited writer keeps the pipes open and re-arms the idle timer,
    // so only the hard timer can settle the streams. It stops on its first
    // failed write, so it cannot outlive the reader even if teardown never runs.
    const startedAt = Date.now();
    const proc = spawn(path.join(binDir, "pi"), [], {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exitCode = await waitForSubagentProcess(proc, 100, hardMs);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(hardMs);
    expect(exitCode).toBe(0);
  });
});

test.each([
  { name: "LF Terminated lines", terminator: "Terminated\\n" },
  { name: "CRLF Terminated lines", terminator: "Terminated\\r\\n" },
])(
  "runSingleAgent strips leading $name from stderr on agent_end_timeout",
  async (row) => {
    process.env.PI_SUBAGENT_AGENT_END_GRACE_MS = "25";
    const { cwd } = await setupTest({
      piScript: `#!/bin/sh
printf '${row.terminator}other stderr\\n' >&2
${emitDoneWithComplete()}
${emitAgentEnd([])}
${emitAgentSettled()}
sleep 10 &
wait $!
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
    );
    expect(result.exitCode).toBe(0);
    expect(result.termination?.cancelReason).toBe("agent_end_timeout");
    expect(result.stderr).not.toContain("Terminated");
    expect(result.stderr).toContain("other stderr");
  },
);

test.each([
  {
    condition: "a toolResult error occurs",
    events: `
${emitMessageEnd(makeAssistantMessage("bash false", { content: [{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "false" } }] }))}
${emitMessageEnd({ role: "toolResult", toolCallId: "tc-1", isError: true, content: [{ type: "text", text: "error" }] })}`,
  },
  {
    condition: "a later successful tool result clears the provisional error",
    events: `
${emitMessageEnd(
  makeAssistantMessage("bash false", {
    content: [
      {
        type: "toolCall",
        id: "tc-1",
        name: "bash",
        arguments: { command: "false" },
      },
      {
        type: "toolCall",
        id: "tc-2",
        name: "read",
        arguments: { path: "README.md" },
      },
    ],
  }),
)}
${emitMessageEnd({ role: "toolResult", toolCallId: "tc-1", isError: true, content: [{ type: "text", text: "error" }] })}
${emitMessageEnd({ role: "toolResult", toolCallId: "tc-2", isError: false, content: [{ type: "text", text: "ok" }] })}`,
  },
])(
  "runSingleAgent sets errorMessage when $condition without a complete outcome",
  async ({ events }) => {
    const { cwd } = await setupTest({
      piScript: `#!/bin/sh
${events}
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
    );
    expect(result.exitCode).toBe(0);
    expect(result.outcome).toBeUndefined();
    expect(result.errorMessage).toBe(TOOL_RESULT_FAILED_MESSAGE);
  },
);

test("runSingleAgent preserves complete outcome when complete toolResult errors", async () => {
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
${emitMessageEnd(makeAssistantMessage("completed despite error", { content: [{ type: "toolCall", id: "tc-1", name: "complete", arguments: { outcome: "Completed despite error", status: "favorable" } }] }))}
${emitMessageEnd({ role: "toolResult", toolCallId: "tc-1", isError: true, details: { outcome: "Completed despite error" } })}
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
  );
  expect(result.exitCode).toBe(0);
  expect(result.outcome).toBe("Completed despite error");
  expect(result.errorMessage).toBe(TOOL_RESULT_FAILED_MESSAGE);
});

test.each([
  {
    name: "without an assistant errorMessage falls back to the generic message",
    assistantErrorMessage: undefined,
    expectedErrorMessage: TOOL_RESULT_FAILED_MESSAGE,
  },
  {
    name: "preserves a specific assistant errorMessage over the generic message",
    assistantErrorMessage: "specific error",
    expectedErrorMessage: "specific error",
  },
])("runSingleAgent propagates toolResult error $name", async (row) => {
  const assistant = makeAssistantMessage("used tool", {
    ...(row.assistantErrorMessage === undefined
      ? {}
      : { errorMessage: row.assistantErrorMessage }),
    content: [
      {
        type: "toolCall",
        id: "tc-1",
        name: "bash",
        arguments: { command: "false" },
      },
    ],
  });
  const toolError = {
    role: "toolResult",
    toolCallId: "tc-1",
    isError: true,
    content: [{ type: "text", text: "error" }],
  } as Record<string, unknown>;
  const { cwd } = await setupTest({
    piScript: `#!/bin/sh
${emitMessageEnd(assistant)}
${emitMessageEnd(toolError)}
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
  );
  expect(result.exitCode).toBe(0);
  expect(result.messages).toHaveLength(2);
  expect(result.errorMessage).toBe(row.expectedErrorMessage);
  expect(result.outcome).toBeUndefined();
});

describe("hasCompletedAgentOutput", () => {
  test("returns true when finalOutput has non-whitespace content", () => {
    const result = makeRuntimeResult({
      finalOutput: "some output",
      messages: [],
    });
    expect(hasCompletedAgentOutput(result)).toBe(true);
  });

  test("returns true when finalOutput is whitespace-only but outcome has content", () => {
    const result = makeRuntimeResult({
      finalOutput: "   \n  ",
      messages: [],
    });
    expect(hasCompletedAgentOutput(result, "completed successfully")).toBe(
      true,
    );
  });

  test("returns true when both finalOutput and outcome are empty but messages contain final output text", () => {
    const result = makeRuntimeResult({
      finalOutput: "",
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "real output" }],
        } as unknown as Message,
      ],
    });
    expect(hasCompletedAgentOutput(result)).toBe(true);
  });

  test("returns false when finalOutput is empty and outcome is undefined", () => {
    const result = makeRuntimeResult({
      finalOutput: "",
      messages: [],
    });
    expect(hasCompletedAgentOutput(result)).toBe(false);
  });

  test("returns false when finalOutput is only whitespace and outcome is empty", () => {
    const result = makeRuntimeResult({
      finalOutput: "   ",
      messages: [],
    });
    expect(hasCompletedAgentOutput(result, "   ")).toBe(false);
  });

  test("returns true when outcome has content regardless of finalOutput state", () => {
    const result = makeRuntimeResult({
      finalOutput: "",
      messages: [],
    });
    expect(hasCompletedAgentOutput(result, "all done")).toBe(true);
  });

  test("returns false when messages exist but have no assistant text", () => {
    const result = makeRuntimeResult({
      finalOutput: "",
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "hello" }],
        } as unknown as Message,
      ],
    });
    expect(hasCompletedAgentOutput(result)).toBe(false);
  });
});

describe("getAgentEndTimeoutExitCode", () => {
  test("returns undefined when termination cancelReason is not agent_end_timeout", () => {
    const result = makeRuntimeResult({
      finalOutput: "",
      messages: [],
    });
    result.termination = {
      cancelRequestedAt: Date.now(),
      escalated: false,
      processTreeKilled: false,
      target: "direct",
      cancelReason: "user_cancelled",
    };
    expect(
      getAgentEndTimeoutExitCode(result, undefined, undefined),
    ).toBeUndefined();
  });

  test("returns undefined when termination is absent", () => {
    const result = makeRuntimeResult({
      finalOutput: "",
      messages: [],
    });
    expect(
      getAgentEndTimeoutExitCode(result, undefined, undefined),
    ).toBeUndefined();
  });

  test("returns undefined when spawnError is present", () => {
    const result = makeRuntimeResult({
      finalOutput: "",
      messages: [],
    });
    result.termination = {
      cancelRequestedAt: Date.now(),
      escalated: false,
      processTreeKilled: false,
      target: "direct",
      cancelReason: "agent_end_timeout",
    };
    const spawnError = new Error("spawn failed");
    expect(
      getAgentEndTimeoutExitCode(result, spawnError, undefined),
    ).toBeUndefined();
  });

  test.each([
    { name: "returns undefined when stopReason is error", stopReason: "error" },
    {
      name: "returns undefined when stopReason is aborted",
      stopReason: "aborted",
    },
  ])("$name", (row) => {
    const result = makeRuntimeResult({
      finalOutput: "",
      messages: [],
      stopReason: row.stopReason,
    });
    result.termination = {
      cancelRequestedAt: Date.now(),
      escalated: false,
      processTreeKilled: false,
      target: "direct",
      cancelReason: "agent_end_timeout",
    };
    expect(
      getAgentEndTimeoutExitCode(result, undefined, undefined),
    ).toBeUndefined();
  });

  test("returns undefined when errorMessage has non-whitespace content", () => {
    const result = makeRuntimeResult({
      finalOutput: "",
      messages: [],
      errorMessage: "something went wrong",
    });
    result.termination = {
      cancelRequestedAt: Date.now(),
      escalated: false,
      processTreeKilled: false,
      target: "direct",
      cancelReason: "agent_end_timeout",
    };
    expect(
      getAgentEndTimeoutExitCode(result, undefined, undefined),
    ).toBeUndefined();
  });

  test("returns 1 when errorMessage is whitespace-only and no output", () => {
    const result = makeRuntimeResult({
      finalOutput: "",
      messages: [],
      errorMessage: "   ",
    });
    result.termination = {
      cancelRequestedAt: Date.now(),
      escalated: false,
      processTreeKilled: false,
      target: "direct",
      cancelReason: "agent_end_timeout",
    };
    expect(getAgentEndTimeoutExitCode(result, undefined, undefined)).toBe(1);
  });

  test.each([
    {
      name: "returns 0 when agent completed output and agent_end_timeout",
      finalOutput: "task completed",
      expectedExitCode: 0,
    },
    {
      name: "returns 1 when agent did not complete output and agent_end_timeout",
      finalOutput: "",
      expectedExitCode: 1,
    },
  ])("$name", (row) => {
    const result = makeRuntimeResult({
      finalOutput: row.finalOutput,
      messages: [],
    });
    result.termination = {
      cancelRequestedAt: Date.now(),
      escalated: false,
      processTreeKilled: false,
      target: "direct",
      cancelReason: "agent_end_timeout",
    };
    expect(getAgentEndTimeoutExitCode(result, undefined, undefined)).toBe(
      row.expectedExitCode,
    );
  });

  test("returns 0 when outcome provides content for agent_end_timeout", () => {
    const result = makeRuntimeResult({
      finalOutput: "",
      messages: [],
    });
    result.termination = {
      cancelRequestedAt: Date.now(),
      escalated: false,
      processTreeKilled: false,
      target: "direct",
      cancelReason: "agent_end_timeout",
    };
    expect(getAgentEndTimeoutExitCode(result, undefined, "done")).toBe(0);
  });

  test("returns 0 when messages contain output for agent_end_timeout with no finalOutput", () => {
    const result = makeRuntimeResult({
      finalOutput: "",
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "result text" }],
        } as unknown as Message,
      ],
    });
    result.termination = {
      cancelRequestedAt: Date.now(),
      escalated: false,
      processTreeKilled: false,
      target: "direct",
      cancelReason: "agent_end_timeout",
    };
    expect(getAgentEndTimeoutExitCode(result, undefined, undefined)).toBe(0);
  });
});

describe("verdict for unfavorable agent_end_timeout", () => {
  test("unfavorable child forced down after clean settlement keeps unfavorable verdict", async () => {
    await withEnv({ PI_SUBAGENT_AGENT_END_GRACE_MS: "25" }, async () => {
      const { cwd } = await setupTest({
        piScript: `#!/bin/sh
trap 'exit 1' TERM
${emitMessageEnd(
  makeAssistantMessage("review done", {
    content: [
      { type: "text", text: "review done" },
      {
        type: "toolCall",
        id: "tc-u",
        name: "complete",
        arguments: { outcome: "2 gaps", status: "unfavorable" },
      },
    ],
  }),
)}
${emitAgentEnd([])}
${emitAgentSettled()}
sleep 5
`,
      });
      const { result } = await runSingleAgent(
        cwd,
        [hangAgent],
        "hang",
        "review",
        undefined,
        undefined,
        makeSubagentDetails,
        undefined,
        "off",
      );
      expect(result.exitCode).toBe(0);
      expect(result.verdict).toBe("unfavorable");
      expect(result.outcome).toBe("2 gaps");
    });
  });

  test("unfavorable child forced down with unresolved error fails", async () => {
    await withEnv({ PI_SUBAGENT_AGENT_END_GRACE_MS: "25" }, async () => {
      const { cwd } = await setupTest({
        piScript: `#!/bin/sh
trap 'exit 1' TERM
${emitMessageEnd(makeAssistantMessage("failed", { stopReason: "error", errorMessage: "upstream boom", content: [{ type: "toolCall", id: "tc-u", name: "complete", arguments: { outcome: "2 gaps", status: "unfavorable" } }] }))}
${emitAgentEnd([])}
${emitAgentSettled()}
sleep 5
`,
      });
      const { result } = await runSingleAgent(
        cwd,
        [hangAgent],
        "hang",
        "review",
        undefined,
        undefined,
        makeSubagentDetails,
        undefined,
        "off",
      );
      expect(result.exitCode).toBe(1);
      expect(result.verdict).toBe("failed");
      expect(result.outcome).toBeUndefined();
    });
  });
});
