import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { TextContent } from "@earendil-works/pi-ai";
import type {
  AgentToolResult,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  formatAgentFailure,
  MISSING_COMPLETE_REASON,
} from "../src/child/complete-outcome.js";
import { SUBAGENT_RESULT_CONTRACT } from "../src/child/prompt-contract.js";
import { listRunJobs } from "../src/orchestration/run-registry.js";
import { queryInstanceUsage } from "../src/orchestration/usage-ledger.js";
import { getProgressState } from "../src/progress/progress.js";
import type { SubagentDetails } from "../src/shared/types.js";
import type { SendMessageArg } from "./helpers.js";
import {
  CAPTURE_PI_ARGS_SH,
  createDefaultFakeTheme,
  emitAgentEnd,
  emitAgentSettled,
  emitBashToolCall,
  emitChildRecord,
  emitDoneWithComplete,
  emitMessageEnd,
  flagValues,
  getSubagentTool,
  installFakePi,
  makeAssistantMessage,
  makeBareCtx,
  makeMessageRenderOptions,
  readCapturedArgs,
  requestIdOf,
  runTool,
  serializeChildRecord,
  setupFakePi,
  setupHooks,
  setupTest,
  shellQuote,
  waitForRunJobsCleared,
  waitForSentMessageCount,
  withEnv,
} from "./helpers.js";

setupHooks();

test("positive-depth subagent tool exposes debug details for stderr exit", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { binDir, cwd } = await setupFakePi();
  await installFakePi(
    binDir,
    `#!/bin/sh
printf '%s\n' 'boom from stderr' >&2
exit 7
`,
  );
  const tool = getSubagentTool({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  process.env.PI_SUBAGENT_DEPTH = "1";
  process.env.PI_SUBAGENT_DEBUG_ENABLED = "1";
  const result = await runTool(
    tool,
    { agent: "hang", task: "nested stderr", debug: true },
    makeBareCtx(cwd),
  );
  const resultText = (result.content[0] as TextContent).text;
  expect(resultText).toStartWith("(failed) ");
  expect(resultText).toContain("boom from stderr");
  expect(sentMessages).toHaveLength(2);
  const requestId = requestIdOf(sentMessages);
  const directDetails = result.details as SubagentDetails;
  expect(directDetails.results[0]?.exitCode).toBe(7);
  expect(directDetails.results[0]?.stderr).toContain("boom from stderr");
  expect(directDetails.results[0]?.messages).toHaveLength(0);
  expect(getProgressState(requestId)?.status).toBe("error");
  expect(getProgressState(requestId)?.errorText).toContain("boom from stderr");
  expect(listRunJobs()).toHaveLength(0);
});

test("subagent tool accepts omitted task", async () => {
  const { tool, cwd } = await setupTest({
    piScript: `#!/bin/sh
${CAPTURE_PI_ARGS_SH}
${emitDoneWithComplete()}
${emitAgentEnd([])}
exit 0
`,
  });
  await runTool(tool, { agent: "hang" }, makeBareCtx(cwd));
  await waitForRunJobsCleared();
  const args = await readCapturedArgs(cwd);
  const appends = flagValues(args, "--append-system-prompt");
  expect(appends).toHaveLength(2);
  expect(appends[0]).not.toBe(SUBAGENT_RESULT_CONTRACT);
  expect(appends.at(-1)).toBe(SUBAGENT_RESULT_CONTRACT);
  expect(args.at(-1)).toBe(
    "Run according to your system prompt. If no explicit task was provided, use the default context described there.",
  );
  expect(args.at(-1)).not.toContain("Task:");
  expect(args.at(-1)).not.toContain("Subagent Result Contract");
  const promptText = await Bun.file(path.join(cwd, "prompt.txt")).text();
  expect(promptText).toBe("Test agent prompt.");
});

test("subagent tool injects current result format", async () => {
  const { tool, cwd } = await setupTest({
    piScript: `#!/bin/sh
${CAPTURE_PI_ARGS_SH}
${emitDoneWithComplete()}
${emitAgentEnd([])}
exit 0
`,
  });
  await runTool(tool, { agent: "hang", task: "ship it" }, makeBareCtx(cwd));
  await waitForRunJobsCleared();
  const args = await readCapturedArgs(cwd);
  const appends = flagValues(args, "--append-system-prompt");
  expect(appends).toHaveLength(2);
  expect(appends[0]).not.toBe(SUBAGENT_RESULT_CONTRACT);
  expect(appends.at(-1)).toBe(SUBAGENT_RESULT_CONTRACT);
  expect(args.at(-1)).toBe("Task: ship it");
  expect(args.at(-1)).not.toContain("Subagent Result Contract");
  expect(args.join("\n")).not.toContain("Changed:");
  expect(args.join("\n")).not.toContain("Cause:");
  const promptText = await Bun.file(path.join(cwd, "prompt.txt")).text();
  expect(promptText).toBe("Test agent prompt.");
});

test("subagent tool with custom tools allows child to call complete", async () => {
  const sentMessages: SendMessageArg[] = [];
  const asstMessage = serializeChildRecord({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc-custom-complete",
          name: "complete",
          arguments: { outcome: "custom tools completed", status: "favorable" },
        },
      ],
    },
  });
  const toolResultMsg = serializeChildRecord({
    type: "message_end",
    message: {
      role: "toolResult",
      toolCallId: "tc-custom-complete",
      details: { outcome: "custom tools completed" },
    },
  });
  const agentEndMsg = serializeChildRecord({
    type: "agent_end",
    messages: [],
  });
  const { agentDir, tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
${CAPTURE_PI_ARGS_SH}
printf '%s\\n' ${shellQuote(asstMessage)}
printf '%s\\n' ${shellQuote(toolResultMsg)}
printf '%s\\n' ${shellQuote(agentEndMsg)}
exit 0
`,
  });
  await writeFile(
    path.join(agentDir, "agents", "custom-tools-complete.md"),
    `---
name: custom-tools-complete
description: Custom tools complete
tools: bash, read
---
Custom prompt.`,
  );
  process.env.PI_SUBAGENT_DEPTH = "1";
  const result = await runTool(
    tool,
    { agent: "custom-tools-complete", task: "custom tools task" },
    makeBareCtx(cwd),
  );
  await waitForRunJobsCleared();
  const args = await readCapturedArgs(cwd);
  expect(args.join(" ")).toContain("--tools bash,read,complete");
  expect(args.at(-1)).toBe("Task: custom tools task");
  expect((result.details as SubagentDetails).results[0]?.outcome).toBe(
    "custom tools completed",
  );
  expect((result.content[0] as TextContent).text).toBe(
    "(no result text) custom tools completed",
  );
});

test("subagent tool sends result card when fake pi exits normally", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  await runTool(tool, { agent: "hang", task: "normal" }, makeBareCtx(cwd));
  await waitForSentMessageCount(sentMessages, 2);
  expect(sentMessages.at(-1)?.content).toBe("done");
});

test("subagent tool sends result card when fake pi emits agent_settled but stays alive", async () => {
  process.env.PI_SUBAGENT_AGENT_END_GRACE_MS = "25";
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
${emitDoneWithComplete()}
${emitAgentEnd([])}
${emitAgentSettled()}
case "$*" in
  *agent-end-no-exit*) sleep 10 ;;
esac
exit 0
`,
  });
  process.env.PI_SUBAGENT_DEBUG_ENABLED = "1";
  await runTool(
    tool,
    { agent: "hang", task: "agent-end-no-exit", debug: true },
    makeBareCtx(cwd),
  );
  await waitForSentMessageCount(sentMessages, 2);
  expect(sentMessages.at(-1)?.content).toBe("done");
  const details = sentMessages.at(-1)?.details as SubagentDetails;
  expect(details.results[0]?.termination?.cancelReason).toBe(
    "agent_end_timeout",
  );
});

test("subagent tool hides agent_end_timeout metadata outside debug", async () => {
  process.env.PI_SUBAGENT_AGENT_END_GRACE_MS = "25";
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
${emitMessageEnd({
  role: "assistant",
  content: [
    {
      type: "text",
      text: "Outcome: completed after timeout",
    },
    {
      type: "toolCall",
      id: "tc-complete",
      name: "complete",
      arguments: {
        outcome: "Outcome: completed after timeout",
        status: "favorable",
      },
    },
  ],
  api: "fake",
  provider: "fake",
  model: "fake",
  usage: {
    input: 1,
    output: 1,
    totalTokens: 2,
    cost: {
      total: 0,
    },
  },
})}
${emitAgentEnd([])}
${emitAgentSettled()}
sleep 10
`,
  });
  await runTool(
    tool,
    { agent: "hang", task: "agent-end-no-exit" },
    makeBareCtx(cwd),
  );
  await waitForSentMessageCount(sentMessages, 2);
  const details = sentMessages.at(-1)?.details as SubagentDetails;
  expect(sentMessages.at(-1)?.content).toBe("Outcome: completed after timeout");
  expect(details.results[0]?.finalOutput).toBe(
    "Outcome: completed after timeout",
  );
  expect(details.results[0]?.messages).toBeUndefined();
  expect(details.results[0]?.termination).toBeUndefined();
  expect(details.results[0]?.stderr).toBe("");
  const requestId = requestIdOf(sentMessages);
  expect(getProgressState(requestId)?.status).toBe("success");
  expect(getProgressState(requestId)?.finalOutput).toBe(
    "outcome: completed after timeout",
  );
});

test("subagent tool ignores agent_end snapshot messages as a fallback", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { binDir, cwd } = await setupFakePi();
  await installFakePi(
    binDir,
    `#!/bin/sh
${emitChildRecord({
  type: "agent_end",
  messages: [
    {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "from agent_end",
        },
        {
          type: "toolCall",
          id: "tc-complete",
          name: "complete",
          arguments: {
            outcome: "Success",
            status: "favorable",
          },
        },
      ],
      usage: {
        input: 2,
        output: 3,
        totalTokens: 5,
        cost: {
          total: 0.01,
        },
      },
    },
  ],
})}
exit 0
`,
  );
  const tool = getSubagentTool({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  await runTool(tool, { agent: "hang", task: "test" }, makeBareCtx(cwd));
  await waitForSentMessageCount(sentMessages, 2);
  expect(sentMessages.at(-1)?.content).toBe(
    `(failed) ${formatAgentFailure(MISSING_COMPLETE_REASON)}`,
  );
  const details = sentMessages.at(-1)?.details as SubagentDetails;
  expect(details.results[0]?.finalOutput).toBe("");
  expect(details.results[0]?.outcome).toBeUndefined();
  expect(details.results[0]?.usage.input).toBe(0);
});

test("subagent tool keeps long semantic parent fields without truncation", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { binDir, cwd } = await setupFakePi();
  const longOutcome = `shipped ${"x".repeat(2_001)}`;
  const finalOutput = `${longOutcome}\nVerification: bun test\nNext: none`;
  const messageEnd = serializeChildRecord({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: finalOutput },
        {
          type: "toolCall",
          id: "tc-complete",
          name: "complete",
          arguments: { outcome: "Success", status: "favorable" },
        },
      ],
      usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0.001 } },
    },
  });
  await installFakePi(
    binDir,
    `#!/bin/sh
printf '%s\n' ${shellQuote(messageEnd)}
${emitAgentEnd()}
exit 0
`,
  );
  const tool = getSubagentTool({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  await runTool(tool, { agent: "hang", task: "test" }, makeBareCtx(cwd));
  await waitForSentMessageCount(sentMessages, 2);
  const content = sentMessages.at(-1)?.content as string;
  expect(content).toBe(`${longOutcome}\nVerification: bun test\nNext: none`);
  expect(content).not.toContain(
    "[truncated: full output available in details]",
  );
  const details = sentMessages.at(-1)?.details as SubagentDetails;
  expect(details.results[0]?.finalOutput).toBe(finalOutput);
});

test("subagent tool returns semantic parent text while preserving full details", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { binDir, cwd } = await setupFakePi();
  const finalOutput =
    "Migration applied to 3 tables.\nAll tests pass.\nNo rollback needed.\nExtra line.";
  const messageEnd = serializeChildRecord({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: finalOutput },
        {
          type: "toolCall",
          id: "tc-complete",
          name: "complete",
          arguments: { outcome: "Success", status: "favorable" },
        },
      ],
      model: "gpt-4",
      usage: { input: 3, output: 4, totalTokens: 7, cost: { total: 0.002 } },
    },
  });
  await installFakePi(
    binDir,
    `#!/bin/sh
printf '%s\n' ${shellQuote(messageEnd)}
${emitAgentEnd()}
exit 0
`,
  );
  const tool = getSubagentTool({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  await runTool(tool, { agent: "hang", task: "test" }, makeBareCtx(cwd));
  await waitForSentMessageCount(sentMessages, 2);
  expect(sentMessages.at(-1)?.content).toBe(
    "Migration applied to 3 tables.\nAll tests pass.\nNo rollback needed.\nExtra line.",
  );
  const details = sentMessages.at(-1)?.details as SubagentDetails;
  expect(details.results[0]?.finalOutput).toBe(finalOutput);
  expect(details.results[0]?.usage.input).toBe(3);
  expect(details.results[0]?.usage.output).toBe(4);
  expect(details.results[0]?.durationMs).toEqual(expect.any(Number));
  expect(details.results[0]?.stderr).toBe("");
  expect(details.results[0]?.errorMessage).toBeUndefined();
  expect(details.results[0]?.messages).toBeUndefined();
});

test("subagent tool failure sends error result via sent messages", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { binDir, cwd } = await setupFakePi();
  const finalOutput =
    "Outcome: failed at verify\nCause: parsed cause\nVerification: parsed verification\nNext: parsed next";
  const messageEnd = serializeChildRecord({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: finalOutput }],
    },
  });
  const toolResultMessageEnd = serializeChildRecord({
    type: "message_end",
    message: { role: "toolResult", content: [], isError: true },
  });
  await installFakePi(
    binDir,
    `#!/bin/sh
printf '%s\n' ${shellQuote(messageEnd)}
printf '%s\n' ${shellQuote(toolResultMessageEnd)}
${emitAgentEnd()}
exit 0
`,
  );
  const tool = getSubagentTool({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  await runTool(tool, { agent: "hang", task: "test" }, makeBareCtx(cwd));
  await waitForSentMessageCount(sentMessages, 2);
  expect(sentMessages.at(-1)?.customType).toBe("subagent-result");
  const failureStartDetails = sentMessages[0]?.details as {
    instanceName?: string;
    requestId?: string;
  };
  const failureDetails = sentMessages.at(-1)?.details as SubagentDetails;
  const requestId = requestIdOf(sentMessages);
  expect(failureDetails.results[0]?.instanceName).toBe(
    failureStartDetails.instanceName,
  );
  expect(getProgressState(requestId)?.status).toBe("error");
});

test("subagent tool errorMessage failure sends error result via sent messages", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { binDir, cwd } = await setupFakePi();
  const messageEnd = serializeChildRecord({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "looks successful" }],
      stopReason: "stop",
      errorMessage: "recorded child failure",
    },
  });
  await installFakePi(
    binDir,
    `#!/bin/sh
printf '%s\n' ${shellQuote(messageEnd)}
${emitAgentEnd()}
exit 0
`,
  );
  const tool = getSubagentTool({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  process.env.PI_SUBAGENT_DEPTH = "0";
  await runTool(tool, { agent: "hang", task: "test" }, makeBareCtx(cwd));
  await waitForSentMessageCount(sentMessages, 2);
  const requestId = requestIdOf(sentMessages);
  expect(getProgressState(requestId)?.status).toBe("error");
  expect(getProgressState(requestId)?.errorText).toContain(
    "recorded child failure",
  );
});

test("subagent tool leaves context window unknown for unknown metadata", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { binDir, cwd } = await setupFakePi();
  await installFakePi(
    binDir,
    `#!/bin/sh
${emitMessageEnd({
  role: "assistant",
  content: [
    {
      type: "text",
      text: "Outcome: hello",
    },
    {
      type: "toolCall",
      id: "tc-complete",
      name: "complete",
      arguments: {
        outcome: "Success",
        status: "favorable",
      },
    },
  ],
  provider: "unknown-provider",
  model: "unknown-model",
  usage: {
    input: 10,
    output: 20,
    totalTokens: 30,
    cost: {
      total: 0.001,
    },
  },
})}
${emitAgentEnd()}
exit 0
`,
  );
  const tool = getSubagentTool({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  await runTool(tool, { agent: "hang", task: "test" }, makeBareCtx(cwd));
  await waitForSentMessageCount(sentMessages, 2);
  const details = sentMessages.at(-1)?.details as SubagentDetails;
  expect(details.results[0]?.usage.contextWindowTokens).toBeUndefined();
});

test("subagent tool accumulates toolCount in progress state", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { binDir, cwd } = await setupFakePi();
  await installFakePi(
    binDir,
    `#!/bin/sh
${emitBashToolCall("1")}
${emitMessageEnd({
  role: "assistant",
  content: [
    {
      type: "toolCall",
      name: "read",
      id: "2",
      arguments: {
        path: "/tmp/x",
      },
    },
  ],
})}
${emitDoneWithComplete()}
${emitAgentEnd()}
exit 0
`,
  );
  const tool = getSubagentTool({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  await runTool(tool, { agent: "hang", task: "test" }, makeBareCtx(cwd));
  await waitForSentMessageCount(sentMessages, 2);
  const requestId = requestIdOf(sentMessages);
  expect(getProgressState(requestId)?.toolCount).toBe(3);
  expect(getProgressState(requestId)?.status).toBe("success");
});

test("subagent tool preserves stopReason error after agent_end timeout", async () => {
  process.env.PI_SUBAGENT_AGENT_END_GRACE_MS = "25";
  const sentMessages: SendMessageArg[] = [];
  process.env.PI_SUBAGENT_DEBUG_ENABLED = "1";
  const { binDir, cwd } = await setupFakePi();
  const messageEnd = serializeChildRecord({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "looks successful" }],
      stopReason: "error",
    },
  });
  await installFakePi(
    binDir,
    `#!/bin/sh
trap 'exit 0' TERM
printf '%s\n' ${shellQuote(messageEnd)}
${emitAgentEnd()}
${emitAgentSettled()}
sleep 10 &
wait $!
`,
  );
  const tool = getSubagentTool({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  await runTool(
    tool,
    { agent: "hang", task: "timeout", debug: true },
    makeBareCtx(cwd),
  );
  await waitForSentMessageCount(sentMessages, 2);
  const resultDetails = sentMessages.at(-1)?.details as SubagentDetails;
  expect(resultDetails.results[0]?.stopReason).toBe("error");
  expect(resultDetails.results[0]?.termination?.cancelReason).toBe(
    "agent_end_timeout",
  );
});

test("subagent tool fails agent_end timeout with tool-only transcript", async () => {
  process.env.PI_SUBAGENT_AGENT_END_GRACE_MS = "25";
  const sentMessages: SendMessageArg[] = [];
  process.env.PI_SUBAGENT_DEBUG_ENABLED = "1";
  const { binDir, cwd } = await setupFakePi();
  await installFakePi(
    binDir,
    `#!/bin/sh
trap 'exit 0' TERM
${emitBashToolCall("tc-1")}
${emitAgentEnd()}
${emitAgentSettled()}
sleep 10 &
wait $!
`,
  );
  const tool = getSubagentTool({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  await runTool(
    tool,
    { agent: "hang", task: "timeout", debug: true },
    makeBareCtx(cwd),
  );
  await waitForSentMessageCount(sentMessages, 2);
  const finalContent = sentMessages.at(-1)?.content;
  expect(finalContent).toStartWith("(failed) ");
  expect(finalContent).toContain("Agent failed:");
  expect(finalContent).not.toMatch(/\n\n/);
  const resultDetails = sentMessages.at(-1)?.details as SubagentDetails;
  expect(resultDetails.results[0]?.exitCode).toBe(1);
  expect(resultDetails.results[0]?.finalOutput).toBe("");
  expect(resultDetails.results[0]?.termination?.cancelReason).toBe(
    "agent_end_timeout",
  );
});

test("subagent tool reports stderr failures via sent messages", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { binDir, cwd } = await setupFakePi();
  await installFakePi(
    binDir,
    `#!/bin/sh
printf '%s\n' 'boom from stderr' >&2
exit 7
`,
  );
  const tool = getSubagentTool({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  await runTool(tool, { agent: "hang", task: "stderr" }, makeBareCtx(cwd));
  await waitForSentMessageCount(sentMessages, 2);
  const requestId = requestIdOf(sentMessages);
  expect(getProgressState(requestId)?.status).toBe("error");
  expect(getProgressState(requestId)?.errorText).toContain("boom from stderr");
});

test("subagent tool debug hygiene: child messages stay in details only for debug result", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { binDir, cwd } = await setupFakePi();
  await installFakePi(
    binDir,
    `#!/bin/sh
${emitMessageEnd({
  role: "assistant",
  content: [
    {
      type: "toolCall",
      name: "bash",
      id: "tc-1",
      arguments: {
        command: "SECRET_DEBUG",
      },
    },
  ],
})}
${emitMessageEnd({
  role: "assistant",
  content: [
    {
      type: "text",
      text: "Outcome: hello",
    },
    {
      type: "toolCall",
      id: "tc-complete",
      name: "complete",
      arguments: {
        outcome: "Success",
        status: "favorable",
      },
    },
  ],
  model: "gpt-4",
  usage: {
    input: 1,
    output: 1,
    totalTokens: 2,
    cost: {
      total: 0,
    },
  },
})}
${emitAgentEnd()}
printf '%s\n' 'STDERR_DEBUG' >&2
exit 0
`,
  );
  const tool = getSubagentTool({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  await runTool(tool, { agent: "hang", task: "test" }, makeBareCtx(cwd));
  await waitForSentMessageCount(sentMessages, 2);
  const normalDetails = sentMessages.at(-1)?.details as SubagentDetails;
  expect(normalDetails.results[0]?.messages).toBeUndefined();
  expect(normalDetails.results[0]?.termination).toBeUndefined();
  expect(normalDetails.results[0]?.stderr).toBe("");
  expect(sentMessages.at(-1)?.content).toBe("Outcome: hello");
  expect(sentMessages.at(-1)?.content).not.toContain("SECRET_DEBUG");
  const sentMessages2: SendMessageArg[] = [];
  const tool2 = getSubagentTool({
    sendMessage: (msg) => sentMessages2.push(msg),
  });
  await runTool(
    tool2,
    { agent: "hang", task: "test", debug: true },
    makeBareCtx(cwd),
  );
  await waitForSentMessageCount(sentMessages2, 2);
  const debugWithoutEnv = sentMessages2.at(-1)?.details as SubagentDetails;
  expect(debugWithoutEnv.results[0]?.messages).toBeUndefined();
  expect(debugWithoutEnv.results[0]?.termination).toBeUndefined();
  expect(debugWithoutEnv.results[0]?.stderr).toBe("");
  expect(JSON.stringify(debugWithoutEnv)).not.toContain("SECRET_DEBUG");
  const sentMessages3: SendMessageArg[] = [];
  const tool3 = getSubagentTool({
    sendMessage: (msg) => sentMessages3.push(msg),
  });
  process.env.PI_SUBAGENT_DEBUG_ENABLED = "1";
  await runTool(
    tool3,
    { agent: "hang", task: "test", debug: true },
    makeBareCtx(cwd),
  );
  await waitForSentMessageCount(sentMessages3, 2);
  const debugDetails = sentMessages3.at(-1)?.details as SubagentDetails;
  expect(debugDetails.results[0]?.messages).toHaveLength(2);
  expect(debugDetails.results[0]?.termination).toBeUndefined();
  expect(debugDetails.results[0]?.stderr).toContain("STDERR_DEBUG");
  expect(JSON.stringify(debugDetails.results[0]?.messages)).not.toContain(
    "SECRET_DEBUG",
  );
  expect(JSON.stringify(debugDetails.results[0]?.messages)).toContain(
    "[redacted]",
  );
  expect(sentMessages3.at(-1)?.content).not.toContain("SECRET_DEBUG");
});

test("subagent tool logs unknown event diagnostics only for authorized debug", async () => {
  const originalStderrWrite = process.stderr.write;
  const diagnostics: string[] = [];
  (
    process.stderr as unknown as {
      write: (chunk: string | Uint8Array) => boolean;
    }
  ).write = (chunk) => {
    diagnostics.push(chunk.toString());
    return true;
  };
  try {
    const { tool, cwd } = await setupTest({
      piScript: `#!/bin/sh
printf '%s\n' '{"type":"future_event","payload":1}'
printf '%s\n' '{ not json }'
printf '\n'
${emitMessageEnd({
  role: "assistant",
  content: [
    {
      type: "text",
      text: "Outcome: diagnostics",
    },
    {
      type: "toolCall",
      id: "tc-complete",
      name: "complete",
      arguments: {
        outcome: "Success",
        status: "favorable",
      },
    },
  ],
})}
${emitAgentEnd([])}
exit 0
`,
    });
    await runTool(
      tool,
      { agent: "hang", task: "test", debug: true },
      makeBareCtx(cwd),
    );
    await waitForRunJobsCleared();
    expect(diagnostics.join("")).not.toContain("[pi-subagent:unknown-event]");
    process.env.PI_SUBAGENT_DEBUG_ENABLED = "1";
    await runTool(tool, { agent: "hang", task: "test" }, makeBareCtx(cwd));
    await waitForRunJobsCleared();
    expect(diagnostics.join("")).not.toContain("[pi-subagent:unknown-event]");
    await runTool(
      tool,
      { agent: "hang", task: "test", debug: true },
      makeBareCtx(cwd),
    );
    await waitForRunJobsCleared();
  } finally {
    process.stderr.write = originalStderrWrite;
  }
  const output = diagnostics.join("");
  expect(output).toContain(
    '[pi-subagent:unknown-event] unknown: {"type":"future_event","payload":1}',
  );
  expect(output).toContain(
    "[pi-subagent:unknown-event] malformed: { not json }",
  );
  expect(output).toContain("[pi-subagent:unknown-event] blank");
});

test("final success result uses renderedByMessage to avoid duplicate rendering", async () => {
  const sentMessages: SendMessageArg[] = [];
  const partialUpdates: AgentToolResult<SubagentDetails>[] = [];
  const hostOnUpdate = (partial: AgentToolResult<SubagentDetails>) => {
    partialUpdates.push(partial);
  };
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  process.env.PI_SUBAGENT_DEPTH = "1";
  const result = await tool.execute(
    "test-tool-call",
    { agent: "hang", task: "test" },
    undefined,
    hostOnUpdate,
    makeBareCtx(cwd),
  );
  expect(partialUpdates.length).toBeGreaterThan(0);
  for (const partial of partialUpdates) {
    expect(partial.details.renderedByMessage).toBeUndefined();
  }
  expect(result.details.renderedByMessage).toBe(true);
  const resultMessage = sentMessages.find(
    (msg) => msg.customType === "subagent-result",
  );
  expect(resultMessage).toBeDefined();
  const resultMessageDetails = resultMessage?.details as SubagentDetails;
  expect(resultMessageDetails.renderedByMessage).toBeUndefined();
});

test("subagent tool successful run with complete tool preserves outcome in details without finalOutput mutation", async () => {
  const sentMessages: SendMessageArg[] = [];
  const asstMessage = serializeChildRecord({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Task completed successfully." },
        {
          type: "toolCall",
          id: "tc-complete-1",
          name: "complete",
          arguments: { outcome: "Successfully done", status: "favorable" },
        },
      ],
    },
  });
  const toolResultMsg = serializeChildRecord({
    type: "message_end",
    message: {
      role: "toolResult",
      toolCallId: "tc-complete-1",
      details: { outcome: "Successfully done" },
    },
  });
  const agentEndMsg = serializeChildRecord({
    type: "agent_end",
    messages: [],
  });

  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
printf '%s\\n' ${shellQuote(asstMessage)}
printf '%s\\n' ${shellQuote(toolResultMsg)}
printf '%s\\n' ${shellQuote(agentEndMsg)}
exit 0
`,
  });

  process.env.PI_SUBAGENT_DEPTH = "1";
  const result = await runTool(
    tool,
    { agent: "hang", task: "test outcome" },
    makeBareCtx(cwd),
  );

  // Parent details should expose results[0].outcome
  expect(result.details.results[0]?.outcome).toBe("Successfully done");

  // finalOutput contains only assistant text and remains unchanged
  expect(result.details.results[0]?.finalOutput).toBe(
    "Task completed successfully.",
  );

  // Result content does not synthesize the outcome text
  expect((result.content[0] as TextContent).text).toBe(
    "Task completed successfully.",
  );
});

test("subagent tool with tool-only complete preserves outcome with empty finalOutput", async () => {
  const sentMessages: SendMessageArg[] = [];
  const asstMessage = serializeChildRecord({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc-complete-2",
          name: "complete",
          arguments: {
            outcome: "Only completed without text",
            status: "favorable",
          },
        },
      ],
    },
  });
  const toolResultMsg = serializeChildRecord({
    type: "message_end",
    message: {
      role: "toolResult",
      toolCallId: "tc-complete-2",
      details: { outcome: "Only completed without text" },
    },
  });
  const agentEndMsg = serializeChildRecord({
    type: "agent_end",
    messages: [],
  });

  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
printf '%s\\n' ${shellQuote(asstMessage)}
printf '%s\\n' ${shellQuote(toolResultMsg)}
printf '%s\\n' ${shellQuote(agentEndMsg)}
exit 0
`,
  });

  process.env.PI_SUBAGENT_DEPTH = "1";
  const result = await runTool(
    tool,
    { agent: "hang", task: "tool-only outcome" },
    makeBareCtx(cwd),
  );

  expect(result.details.results[0]?.outcome).toBe(
    "Only completed without text",
  );
  expect(result.details.results[0]?.finalOutput).toBe("");
  expect((result.content[0] as TextContent).text).toBe(
    "(no result text) Only completed without text",
  );
});

test("subagent tool failure keeps existing content/error semantics with no outcome field", async () => {
  const sentMessages: SendMessageArg[] = [];
  const asstMessage = serializeChildRecord({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Failed with errors." },
        {
          type: "toolCall",
          id: "tc-complete-3",
          name: "complete",
          arguments: {
            outcome: "Failed outcome but it will be ignored",
            status: "favorable",
          },
        },
      ],
    },
  });
  const toolResultMsg = serializeChildRecord({
    type: "message_end",
    message: {
      role: "toolResult",
      toolCallId: "tc-complete-3",
      isError: true,
      details: { outcome: "Failed outcome but it will be ignored" },
    },
  });
  const agentEndMsg = serializeChildRecord({
    type: "agent_end",
    messages: [],
  });

  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
printf '%s\\n' ${shellQuote(asstMessage)}
printf '%s\\n' ${shellQuote(toolResultMsg)}
printf '%s\\n' ${shellQuote(agentEndMsg)}
exit 1
`,
  });

  process.env.PI_SUBAGENT_DEPTH = "1";
  const result = await runTool(
    tool,
    { agent: "hang", task: "failure outcome" },
    makeBareCtx(cwd),
  );

  // In case of non-zero exit code or semantic failure, outcome should be undefined
  expect(result.details.results[0]?.outcome).toBeUndefined();
  expect(result.details.results[0]?.finalOutput).toBe("Failed with errors.");
  const resultText = (result.content[0] as TextContent).text;
  expect(resultText).toStartWith("(failed) ");
  expect(resultText).toContain("Failed with errors.");
});

function notifyContext(
  cwd: string,
  notices: Array<{ message: string; level: string }>,
): ExtensionContext {
  return {
    ...makeBareCtx(cwd),
    ui: {
      notify: (message: string, level: string) =>
        notices.push({ message, level }),
    },
  } as unknown as ExtensionContext;
}

test("subagent tool reported failure notifies, sends parent text and agrees on error status", async () => {
  const notices: Array<{ message: string; level: string }> = [];
  const sentMessages: SendMessageArg[] = [];
  const appendEntries: Array<{ customType: string; data: unknown }> = [];
  const assistant = serializeChildRecord({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Partial work remains." },
        {
          type: "toolCall",
          id: "tc-fail",
          name: "complete",
          arguments: {
            outcome: "missing required spec",
            status: "failed",
          },
        },
      ],
      usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0 } },
    },
  });
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    appendEntry: (customType, data) => appendEntries.push({ customType, data }),
    piScript: `#!/bin/sh
printf '%s\\n' ${shellQuote(assistant)}
${emitAgentEnd([])}
exit 0
`,
  });
  await runTool(
    tool,
    { agent: "hang", task: "missing spec" },
    notifyContext(cwd, notices),
  );
  await waitForSentMessageCount(sentMessages, 2);
  const requestId = requestIdOf(sentMessages);
  expect(notices).toEqual([
    { message: "Agent failed: missing required spec", level: "error" },
  ]);
  const resultMessage = sentMessages.at(-1);
  expect(resultMessage?.customType).toBe("subagent-result");
  expect(resultMessage?.content).toBe(
    "(failed) Agent failed: missing required spec\n\nPartial work remains.",
  );
  const details = resultMessage?.details as SubagentDetails;
  expect(details.results[0]?.verdict).toBe("failed");
  expect(details.results[0]?.outcome).toBeUndefined();
  expect(details.results[0]?.errorMessage).toBe(
    "Agent failed: missing required spec",
  );
  expect(details.usageTree?.status).toBe("error");
  expect(queryInstanceUsage(requestId)?.instance.status).toBe("error");
  expect(getProgressState(requestId)?.status).toBe("error");
  expect(getProgressState(requestId)?.errorText).toBe(
    "Agent failed: missing required spec",
  );
  expect(appendEntries).toHaveLength(1);
  const persisted = appendEntries[0]?.data as {
    run?: { status?: string } | undefined;
  };
  expect(persisted.run?.status).toBe("error");
  const renderer = tool.registeredMessageRenderers.get("subagent-result");
  if (!renderer) throw new Error("subagent-result renderer missing");
  const rendered = renderer(
    resultMessage as Parameters<typeof renderer>[0],
    makeMessageRenderOptions(),
    createDefaultFakeTheme() as Parameters<typeof renderer>[2],
  ) as unknown as { render: (width: number) => string[] };
  const renderedText = rendered.render(200).join("\n");
  expect(renderedText).toContain("[error]✗[/error]");
  expect(renderedText).toContain("[toolErrorBg]");
});

test.each([
  {
    name: "with result text",
    assistantText: "Some result text.",
    expectedContent:
      "(failed) Agent failed: Subagent ended without calling complete.\n\nSome result text.",
  },
  {
    name: "without result text",
    assistantText: undefined,
    expectedContent:
      "(failed) Agent failed: Subagent ended without calling complete.",
  },
])(
  "subagent tool missing report notifies and sends parent text $name",
  async (row) => {
    const notices: Array<{ message: string; level: string }> = [];
    const sentMessages: SendMessageArg[] = [];
    const messageLine =
      row.assistantText === undefined
        ? `${emitAgentEnd([])}`
        : `${emitMessageEnd(makeAssistantMessage(row.assistantText))}\n${emitAgentEnd([])}`;
    const { tool, cwd } = await setupTest({
      sendMessage: (msg) => sentMessages.push(msg),
      piScript: `#!/bin/sh
${messageLine}
exit 0
`,
    });
    await runTool(
      tool,
      { agent: "hang", task: "no complete" },
      notifyContext(cwd, notices),
    );
    await waitForSentMessageCount(sentMessages, 2);
    const requestId = requestIdOf(sentMessages);
    expect(notices).toEqual([
      {
        message: formatAgentFailure(MISSING_COMPLETE_REASON),
        level: "error",
      },
    ]);
    const resultMessage = sentMessages.at(-1);
    expect(resultMessage?.content).toBe(row.expectedContent);
    const details = resultMessage?.details as SubagentDetails;
    expect(details.results[0]?.outcome).toBeUndefined();
    expect(details.results[0]?.errorMessage).toBe(
      formatAgentFailure(MISSING_COMPLETE_REASON),
    );
    expect(details.usageTree?.status).toBe("error");
    expect(queryInstanceUsage(requestId)?.instance.status).toBe("error");
    expect(getProgressState(requestId)?.status).toBe("error");
    expect(getProgressState(requestId)?.errorText).toBe(
      "Agent failed: Subagent ended without calling complete",
    );
    if (row.assistantText === undefined) {
      expect(resultMessage?.content).not.toContain("\n\n");
    }
  },
);

test.each([
  {
    verdict: "unfavorable" as const,
    expectedStatus: "unfavorable" as const,
    outcome: "criteria not met",
    body: "See sections 2 and 4 of the audit.",
  },
  {
    verdict: "favorable" as const,
    expectedStatus: "success" as const,
    outcome: "all checks passed",
    body: "Every requirement is satisfied.",
  },
])(
  "subagent tool root $verdict delivers verdict, content without outcome, and mapped statuses",
  async ({ verdict, expectedStatus, outcome, body }) => {
    const notices: Array<{ message: string; level: string }> = [];
    const sentMessages: SendMessageArg[] = [];
    const appendEntries: Array<{ customType: string; data: unknown }> = [];
    const assistant = serializeChildRecord({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: body },
          {
            type: "toolCall",
            id: "tc-verdict",
            name: "complete",
            arguments: { outcome, status: verdict },
          },
        ],
        usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0 } },
      },
    });
    const { tool, cwd } = await setupTest({
      sendMessage: (msg) => sentMessages.push(msg),
      appendEntry: (customType, data) =>
        appendEntries.push({ customType, data }),
      piScript: `#!/bin/sh
printf '%s\\n' ${shellQuote(assistant)}
${emitAgentEnd([])}
exit 0
`,
    });
    await runTool(
      tool,
      { agent: "hang", task: "review" },
      notifyContext(cwd, notices),
    );
    await waitForSentMessageCount(sentMessages, 2);
    const requestId = requestIdOf(sentMessages);
    expect(notices).toEqual([]);
    const resultMessage = sentMessages.at(-1);
    expect(resultMessage?.customType).toBe("subagent-result");
    expect(resultMessage?.content).toBe(body);
    const details = resultMessage?.details as SubagentDetails;
    expect(details.results[0]?.verdict).toBe(verdict);
    expect(details.results[0]?.outcome).toBe(outcome);
    expect(details.usageTree?.status).toBe(expectedStatus);
    expect(queryInstanceUsage(requestId)?.instance.status).toBe(expectedStatus);
    expect(getProgressState(requestId)?.status).toBe(expectedStatus);
    expect(appendEntries).toHaveLength(1);
    const persisted = appendEntries[0]?.data as {
      run?: { status?: string } | undefined;
    };
    expect(persisted.run?.status).toBe(expectedStatus);
  },
);

test.each(["favorable", "unfavorable"] as const)(
  "subagent tool nested %s delivers identical content and keeps verdict in details",
  async (verdict) => {
    const body = "Nested review body.";
    const outcome = `nested ${verdict} summary`;
    const notices: Array<{ message: string; level: string }> = [];
    const assistant = serializeChildRecord({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: body },
          {
            type: "toolCall",
            id: "tc-nested",
            name: "complete",
            arguments: { outcome, status: verdict },
          },
        ],
        usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0 } },
      },
    });
    await withEnv({ PI_SUBAGENT_DEPTH: "1" }, async () => {
      const { tool, cwd } = await setupTest({
        piScript: `#!/bin/sh
printf '%s\\n' ${shellQuote(assistant)}
${emitAgentEnd([])}
exit 0
`,
      });
      const result = await runTool(
        tool,
        { agent: "hang", task: "nested review" },
        notifyContext(cwd, notices),
      );
      expect(notices).toEqual([]);
      expect((result.content[0] as TextContent).text).toBe(body);
      expect(result.details.results[0]?.verdict).toBe(verdict);
      expect(result.details.results[0]?.outcome).toBe(outcome);
    });
  },
);

test("subagent tool aborted after child emits complete call records cancelled with no verdict", async () => {
  const sentMessages: SendMessageArg[] = [];
  const assistant = serializeChildRecord({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Done." },
        {
          type: "toolCall",
          id: "tc-done",
          name: "complete",
          arguments: { outcome: "finished", status: "favorable" },
        },
      ],
    },
  });
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
printf '%s\\n' ${shellQuote(assistant)}
sleep 10
`,
  });
  const controller = new AbortController();
  let sawCompleteCall = false;
  const result = await withEnv({ PI_SUBAGENT_DEPTH: "1" }, () =>
    tool.execute(
      "test-tool-call",
      { agent: "hang", task: "cancelled" },
      controller.signal,
      (partial) => {
        const hasComplete =
          partial.details.results[0]?.progress?.toolCalls.some(
            (call) => call.id === "tc-done",
          );
        if (hasComplete && !controller.signal.aborted) {
          sawCompleteCall = true;
          controller.abort("cancelled after complete");
        }
      },
      makeBareCtx(cwd),
    ),
  );
  expect(sawCompleteCall).toBe(true);
  expect((result.content[0] as TextContent).text).toBe("Canceled");
  expect(result.details.results[0]?.verdict).toBeUndefined();
  expect(result.details.usageTree?.status).toBe("cancelled");
  const requestId = requestIdOf(sentMessages);
  expect(getProgressState(requestId)?.status).toBe("cancelled");
});

test.each([
  {
    reported: "favorable",
    verdict: "favorable",
    status: "success",
    content: "Full report.",
  },
  {
    reported: "unfavorable",
    verdict: "unfavorable",
    status: "unfavorable",
    content: "Full report.",
  },
  {
    reported: "failed",
    verdict: undefined,
    status: "cancelled",
    content: "Canceled",
  },
] as const)(
  "subagent tool aborted after settling a $reported report ends $status",
  async ({ reported, verdict, status, content }) => {
    const sentMessages: SendMessageArg[] = [];
    const assistant = serializeChildRecord({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Full report." },
          {
            type: "toolCall",
            id: "tc-done",
            name: "complete",
            arguments: { outcome: "finished", status: reported },
          },
        ],
      },
    });
    const { tool, cwd } = await setupTest({
      sendMessage: (msg) => sentMessages.push(msg),
      piScript: `#!/bin/sh
printf '%s\\n' ${shellQuote(assistant)}
exit 0
`,
    });
    const controller = new AbortController();
    // Prompt cleanup runs after the child's verdict settles and before the
    // orchestrator reads it, so aborting there hits that gap every time.
    const unlink = fs.promises.unlink;
    const unlinkSpy = spyOn(fs.promises, "unlink").mockImplementation(
      (file) => {
        controller.abort("cancelled after settling");
        return unlink(file);
      },
    );
    let result: AgentToolResult<SubagentDetails>;
    try {
      result = await withEnv({ PI_SUBAGENT_DEPTH: "1" }, () =>
        runTool(
          tool,
          { agent: "hang", task: "late abort" },
          makeBareCtx(cwd),
          controller.signal,
        ),
      );
      expect(unlinkSpy).toHaveBeenCalledTimes(1);
    } finally {
      unlinkSpy.mockRestore();
    }
    expect((result.content[0] as TextContent).text).toBe(content);
    expect(result.details.results[0]?.verdict).toBe(verdict);
    expect(result.details.usageTree?.status).toBe(status);
    expect(getProgressState(requestIdOf(sentMessages))?.status).toBe(status);
  },
);
