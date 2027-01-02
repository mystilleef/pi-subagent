import { expect, jest, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DefaultResourceLoader,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { getCachedAgentDiscovery } from "../src/agent/agent-cache.js";
import { resetAgentCache } from "../src/index.js";
import { appendQueuedTask } from "../src/orchestration/run-queue.js";
import {
  cancelRunJob,
  getRunJob,
  listRunJobs,
  resetRunRegistry,
} from "../src/orchestration/run-registry.js";
import { queryInstanceUsage } from "../src/orchestration/usage-ledger.js";
import {
  createProgressState,
  getProgressState,
  patchProgressState,
} from "../src/progress/progress.js";
import { getLatestBatchProgressSnapshot } from "../src/progress/progress-state.js";
import { waitForNextTick } from "./fixtures.js";
import {
  CAPTURE_ARGS_PI_SCRIPT,
  CAPTURE_PI_ARGS_SH,
  captureStdout,
  createDefaultFakeTheme,
  emitAgentEnd,
  emitBashToolCall,
  emitDoneWithComplete,
  emitMessageEnd,
  emitSessionShutdown,
  emitSessionStart,
  flagValues,
  HANG_PI_SCRIPT,
  makeAssistantMessage,
  makeBareCtx,
  makeMessageRenderOptions,
  type RegisteredMessageRenderer,
  readCapturedArgs,
  registryFixture,
  requestIdOf,
  runTool,
  type SendMessageArg,
  setupHooks,
  setupTest,
  shellQuote,
  waitFor,
  waitForPath,
  waitForRunJobCount,
  waitForRunJobsCleared,
  waitForSentMessage,
  waitForSentMessageCount,
  withEnv,
} from "./helpers.js";

setupHooks();

test("/run handler resolves before child completion and cancel command reaches active job", async () => {
  resetRunRegistry();
  const { cancelCommand, cwd, notices, runCommand, sentMessages } =
    await setupHangSession();
  await runCommand?.handler("hang task", {
    cwd,
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionCommandContext);
  expect(sentMessages).toHaveLength(1);
  const requestId = requestIdOf(sentMessages);
  expect(getRunJob(requestId)?.agentName).toBe("hang");
  cancelCommand?.handler(requestId, {
    cwd,
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionCommandContext);
  expect(getRunJob(requestId)?.cancelReason).toBe(
    "Cancelled by /cancel-subagent",
  );
  await waitForRunJobsCleared();
  expect(getProgressState(requestId)?.status).toBe("cancelled");
  expect(notices).toEqual([`Cancelled /run job ${requestId}.`]);
});

test("/run startup reuses completion discovery cache", async () => {
  resetRunRegistry();
  const notices: string[] = [];
  const { tool, cwd } = await setupTest();
  const runCommand = tool.registeredCommands.get("run");
  await emitSessionStart(tool, cwd);
  expect(await runCommand?.getArgumentCompletions?.("hang")).toEqual([
    { value: "hang", label: "hang" },
  ]);
  const projectAgentsDir = path.join(cwd, ".pi", "agents");
  await Bun.$`mkdir -p ${projectAgentsDir}`;
  await Bun.write(
    path.join(projectAgentsDir, "fresh.md"),
    `---
name: fresh
description: Fresh project agent
---
Fresh prompt`,
  );
  await runCommand?.handler("fresh task", {
    cwd,
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionCommandContext);
  expect(notices).toEqual(["Unknown agent: fresh"]);
  expect(listRunJobs()).toEqual([]);
});

test("/run registry registers active job and removes it after internal cancellation", async () => {
  resetRunRegistry();
  const { cwd, runCommand, sentMessages } = await setupHangSession();
  const promise = runCommand?.handler("hang task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessage(sentMessages);
  const requestId = requestIdOf(sentMessages);
  const active = listRunJobs();
  expect(active.map((job) => job.requestId)).toContain(requestId);
  expect(active.find((job) => job.requestId === requestId)?.agentName).toBe(
    "hang",
  );
  expect(cancelRunJob(requestId, "test cancel")).toBe(true);
  expect(cancelRunJob(requestId, "test cancel again")).toBe(true);
  await promise;
  await waitForRunJobsCleared();
  expect(listRunJobs()).toHaveLength(0);
  expect(getProgressState(requestId)?.status).toBe("cancelled");
});

test("/run registry removes job after host signal cancellation", async () => {
  resetRunRegistry();
  const controller = new AbortController();
  const { cwd, notices, runCommand } = await setupHangSession();
  const promise = runCommand?.handler("hang task", {
    cwd,
    signal: controller.signal,
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionCommandContext);
  await waitForRunJobCount(1);
  controller.abort();
  await promise;
  await waitForRunJobsCleared();
  expect(listRunJobs()).toHaveLength(0);
  expect(notices).toHaveLength(0);
});

test("/cancel-subagent no-args opens interactive selector and cancels selected agent", async () => {
  resetRunRegistry();
  const { cancelCommand, cwd, notices, runCommand } = await setupHangSession();
  const promise = runCommand?.handler("hang task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForRunJobCount(1);
  const requestId = listRunJobs()[0]?.requestId;
  if (!requestId) throw new Error("requestId missing");
  const job = getRunJob(requestId);
  await cancelCommand?.handler("", {
    cwd,
    ui: {
      notify: (message: string) => notices.push(message),
      select: async (_title: string, options: string[]) => {
        expect(options[0]).toBe(`hang ${job?.instanceName} (${requestId})`);
        return options[0];
      },
    },
  } as unknown as ExtensionCommandContext);
  expect(notices).toEqual([`Cancelled /run job ${requestId}.`]);
  expect(getRunJob(requestId)?.cancelReason).toBe(
    "Cancelled by /cancel-subagent",
  );
  await promise;
  await waitForRunJobsCleared();
});

test("/cancel-subagent dismiss selector performs no cancellation", async () => {
  resetRunRegistry();
  const { cancelCommand, cwd, notices, runCommand } = await setupHangSession();
  const promise = runCommand?.handler("hang task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForRunJobCount(1);
  const requestId = listRunJobs()[0]?.requestId;
  if (!requestId) throw new Error("requestId missing");
  await cancelCommand?.handler("", {
    cwd,
    ui: {
      notify: (message: string) => notices.push(message),
      select: async (_title: string, _options: string[]) => undefined,
    },
  } as unknown as ExtensionCommandContext);
  expect(notices).toEqual([]);
  expect(getRunJob(requestId)?.cancelReason).toBeUndefined();
  cancelRunJob(requestId, "cleanup");
  await promise;
  await waitForRunJobsCleared();
});

test("/cancel-subagent selector all cancels every active job", async () => {
  resetRunRegistry();
  const { cancelCommand, cwd, notices, runCommand } = await setupHangSession();
  const first = runCommand?.handler("hang one", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  const second = runCommand?.handler("hang two", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForRunJobCount(2);
  await cancelCommand?.handler("", {
    cwd,
    ui: {
      notify: (message: string) => notices.push(message),
      select: async (_title: string, _options: string[]) =>
        "All running subagents",
    },
  } as unknown as ExtensionCommandContext);
  expect(notices).toEqual(["Cancelled 2 /run jobs."]);
  await Promise.all([first, second]);
  await waitForRunJobsCleared();
});

test.each([
  {
    name: "/cancel-subagent no-args with no jobs notifies without opening selector",
    args: "",
  },
  {
    name: "/cancel-subagent whitespace args with no jobs notifies without opening selector",
    args: "   ",
  },
])("$name", async (row) => {
  resetRunRegistry();
  const notices: string[] = [];
  let selectCalled = false;
  const { tool, cwd } = await setupTest();
  const cancelCommand = tool.registeredCommands.get("cancel-subagent");
  await cancelCommand?.handler(row.args, {
    cwd,
    ui: {
      notify: (message: string) => notices.push(message),
      select: async (_title: string, _options: string[]) => {
        selectCalled = true;
        return undefined;
      },
    },
  } as unknown as ExtensionCommandContext);
  expect(notices).toEqual(["No active /run jobs."]);
  expect(selectCalled).toBe(false);
});

test.each([
  { host: "no host signal", signal: undefined },
  { host: "a live host signal", signal: new AbortController().signal },
])(
  "/cancel-subagent cancels matching request id with reason under $host",
  async ({ signal }) => {
    resetRunRegistry();
    const { cancelCommand, cwd, notices, runCommand } =
      await setupHangSession();
    const promise = runCommand?.handler("hang task", {
      cwd,
      signal,
      ui: { notify: () => {} },
    } as unknown as ExtensionCommandContext);
    await waitForRunJobCount(1);
    const requestId = listRunJobs()[0]?.requestId ?? "";
    cancelCommand?.handler(requestId, {
      cwd,
      ui: { notify: (message: string) => notices.push(message) },
    } as unknown as ExtensionCommandContext);
    expect(getRunJob(requestId)?.cancelReason).toBe(
      "Cancelled by /cancel-subagent",
    );
    await promise;
    await waitForRunJobsCleared();
    const state = getProgressState(requestId);
    expect(notices).toEqual([`Cancelled /run job ${requestId}.`]);
    expect(state?.status).toBe("cancelled");
    expect(state?.errorText).toBe("Cancelled by /cancel-subagent");
    expect(state?.lastToolPreview).toBeUndefined();
    expect(listRunJobs()).toHaveLength(0);
  },
);

test("/cancel-subagent all cancels every active job", async () => {
  resetRunRegistry();
  const { cancelCommand, cwd, notices, runCommand } = await setupHangSession();
  const first = runCommand?.handler("hang one", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  const second = runCommand?.handler("hang two", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForRunJobCount(2);
  cancelCommand?.handler("all", {
    cwd,
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionCommandContext);
  await Promise.all([first, second]);
  await waitForRunJobsCleared();
  expect(notices).toEqual(["Cancelled 2 /run jobs."]);
  expect(listRunJobs()).toHaveLength(0);
});

test("/cancel-subagent reports missing and already-finished jobs", async () => {
  resetRunRegistry();
  const notices: string[] = [];
  const { tool, cwd } = await setupTest();
  const runCommand = tool.registeredCommands.get("run");
  const cancelCommand = tool.registeredCommands.get("cancel-subagent");
  cancelCommand?.handler("missing", {
    cwd,
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionCommandContext);
  await runCommand?.handler("hang done", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForRunJobsCleared();
  const requestId =
    [...(getProgressState("missing") ? ["missing"] : [])][0] ?? "finished";
  cancelCommand?.handler(requestId, {
    cwd,
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionCommandContext);
  cancelCommand?.handler("all", {
    cwd,
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionCommandContext);
  expect(notices).toEqual([
    "No active /run job missing.",
    `No active /run job ${requestId}.`,
    "No active /run jobs.",
  ]);
});

test("/cancel-subagent lists no jobs when called without a target", async () => {
  resetRunRegistry();
  const notices: string[] = [];
  const { tool, cwd } = await setupTest();
  const cancelCommand = tool.registeredCommands.get("cancel-subagent");
  cancelCommand?.handler("   ", {
    cwd,
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionCommandContext);
  expect(notices).toEqual(["No active /run jobs."]);
});

test.each([
  {
    name: "/run without args reports usage without starting a job",
    args: "   ",
    expectedNotice: "Usage: /run <agent> [task]",
  },
  {
    name: "/run unknown agent reports an error without starting a job",
    args: "missing task",
    expectedNotice: "Unknown agent: missing",
  },
])("$name", async (row) => {
  resetRunRegistry();
  const notices: string[] = [];
  const { tool, cwd } = await setupTest();
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler(row.args, {
    cwd,
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionCommandContext);
  expect(notices).toEqual([row.expectedNotice]);
  expect(listRunJobs()).toHaveLength(0);
});

test("/run pre-aborted host signal cancels before worker starts", async () => {
  resetRunRegistry();
  const notices: string[] = [];
  const sentMessages: SendMessageArg[] = [];
  const controller = new AbortController();
  controller.abort("already cancelled");
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
printf '%s\n' worker-ran > worker-ran.txt
exit 0
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang task", {
    cwd,
    signal: controller.signal,
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionCommandContext);
  await waitForRunJobsCleared();
  expect(sentMessages).toHaveLength(0);
  expect(await Bun.file(path.join(cwd, "worker-ran.txt")).exists()).toBe(false);
  expect(notices).toEqual(["Cancelled"]);
  expect(listRunJobs()).toHaveLength(0);
});

test("/run worker launch waits for a macrotask turn", async () => {
  resetRunRegistry();
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
printf '%s\n' worker-ran > worker-ran.txt
exit 0
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await Promise.resolve();
  expect(await Bun.file(path.join(cwd, "worker-ran.txt")).exists()).toBe(false);
  expect(sentMessages.map((msg) => msg.customType)).toEqual([
    "subagent-progress",
  ]);
  await waitForSentMessageCount(sentMessages, 2);
  expect(await Bun.file(path.join(cwd, "worker-ran.txt")).exists()).toBe(true);
  expect(sentMessages.map((msg) => msg.customType)).toEqual([
    "subagent-progress",
    "subagent-result",
  ]);
});

test("run slash command sends one subagent-progress message and one final result", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
while [ ! -f release-child ]; do sleep 0.01; done
${emitDoneWithComplete()}
${emitAgentEnd([])}
exit 0
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  expect(runCommand).toBeDefined();
  const handlerPromise = runCommand?.handler("hang test task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 1);
  const messagesSentBeforeChildExit = sentMessages.length;
  await Bun.write(path.join(cwd, "release-child"), "");
  await handlerPromise;
  await waitForSentMessageCount(sentMessages, 2);
  expect(sentMessages).toHaveLength(2);
  expect(sentMessages[0]?.customType).toBe("subagent-progress");
  expect(sentMessages[0]?.display).toBe(true);
  const details = sentMessages[0]?.details as
    | { agent?: unknown; instanceName?: unknown; requestId?: unknown }
    | undefined;
  if (typeof details?.requestId !== "string")
    throw new Error("progress request id missing");
  expect(details.requestId.length).toBeGreaterThan(0);
  expect(details.agent).toBe("hang");
  expect(details.instanceName).toMatch(/^[a-z]+-[a-z]+$/);
  expect(Object.keys(details)).toEqual(["agent", "instanceName", "requestId"]);
  expect(messagesSentBeforeChildExit).toBe(1);
});

test("run slash command patches context window into progress state", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
${emitMessageEnd({ role: "assistant", content: [{ type: "text", text: "done" }], provider: "openai", model: "gpt-4o-mini", usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { total: 0 } } })}
${emitAgentEnd([])}
exit 0
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 2);
  const details = sentMessages[0]?.details as
    | { requestId?: string }
    | undefined;
  const requestId = details?.requestId;
  if (!requestId) throw new Error("progress request id missing");
  const state = getProgressState(requestId);
  expect(state?.contextTokens).toBe(30);
  expect(state?.contextWindowTokens).toBe(128000);
});

test("run slash command keeps context window unknown without metadata", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
${emitMessageEnd({ role: "assistant", content: [{ type: "text", text: "done" }], usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { total: 0 } } })}
${emitAgentEnd([])}
exit 0
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 2);
  const details = sentMessages[0]?.details as
    | { requestId?: string }
    | undefined;
  const requestId = details?.requestId;
  if (!requestId) throw new Error("progress request id missing");
  const state = getProgressState(requestId);
  expect(state?.contextTokens).toBe(30);
  expect(state?.contextWindowTokens).toBeUndefined();
});

test("patchProgressState missing usage fields keeps existing context window", () => {
  const requestId = "manual-progress-context-window";
  createProgressState(requestId, "agent", "task");
  patchProgressState(requestId, { contextWindowTokens: 128000 });
  patchProgressState(requestId, { inputTokens: 10 });
  expect(getProgressState(requestId)?.contextWindowTokens).toBe(128000);
});

test("run slash command does not append progress refresh messages", async () => {
  const resultSent = Promise.withResolvers<void>();
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => {
      sentMessages.push(msg);
      if (msg.customType === "subagent-result") resultSent.resolve();
    },
    piScript: `#!/bin/sh
${emitDoneWithComplete()}
${emitAgentEnd([])}
exit 0
`,
  });
  jest.useFakeTimers();
  try {
    let refreshTickRenders = 0;
    let advancingClock = false;
    let advancedClock = false;
    const runCommand = tool.registeredCommands.get("run");
    await runCommand?.handler("hang test task", {
      cwd,
      ui: {
        notify: () => {},
        setStatus: (key: string) => {
          if (advancingClock && key.startsWith("subagent-progress:")) {
            refreshTickRenders += 1;
          }
          if (!advancedClock) {
            // Controlled timers execute the real 500ms refresh interval
            // mid-run in place of the former child-side 0.6s delay.
            advancedClock = true;
            advancingClock = true;
            jest.advanceTimersByTime(600);
            advancingClock = false;
          }
        },
      },
    } as unknown as ExtensionCommandContext);
    await resultSent.promise;
    expect(refreshTickRenders).toBeGreaterThan(0);
    const progressMessages = sentMessages.filter(
      (msg) => msg.customType === "subagent-progress",
    );
    expect(progressMessages).toHaveLength(1);
    for (const message of progressMessages) {
      expect(message.content).toBe("");
      expect(
        Object.keys((message.details as Record<string, unknown>) ?? {}),
      ).toEqual(["agent", "instanceName", "requestId"]);
    }
    expect(sentMessages.at(-1)?.customType).toBe("subagent-result");
  } finally {
    jest.useRealTimers();
  }
});

test("/run without task sends an agent-default prompt instead of empty Task label", async () => {
  const { tool, cwd } = await setupTest({
    piScript: CAPTURE_ARGS_PI_SCRIPT,
  });
  const runCommand = tool.registeredCommands.get("run");
  const runPromise = runCommand?.handler("hang", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await runPromise;
  await waitForRunJobsCleared();
  const args = await readCapturedArgs(cwd);
  const argsText = args.join(" ");
  expect(argsText).not.toContain("Task:");
  expect(argsText).toContain("Run according to your system prompt");
});

test("/run with task preserves Task label", async () => {
  const { tool, cwd } = await setupTest({
    piScript: CAPTURE_ARGS_PI_SCRIPT,
  });
  const runCommand = tool.registeredCommands.get("run");
  const runPromise = runCommand?.handler("hang explicit task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await runPromise;
  await waitForRunJobsCleared();
  const args = await readCapturedArgs(cwd);
  expect(args.join(" ")).toContain("Task: explicit task");
});

test("getArgumentCompletions returns matching active workspace suggestions", async () => {
  const { tool, cwd } = await setupTest();
  const runCommand = tool.registeredCommands.get("run");
  expect(runCommand?.getArgumentCompletions).toBeDefined();
  const projectAgentsDir = path.join(cwd, ".pi", "agents");
  await Bun.$`mkdir -p ${projectAgentsDir}`;
  await Bun.write(
    path.join(projectAgentsDir, "test-agent.md"),
    `---\nname: test-agent\ndescription: test\n---\nPrompt`,
  );
  const originalCwd = process.cwd;
  process.cwd = () => path.dirname(cwd);
  try {
    await emitSessionStart(tool, cwd);
    expect(await runCommand?.getArgumentCompletions?.("te")).toEqual([
      { value: "test-agent", label: "test-agent" },
    ]);
    expect(await runCommand?.getArgumentCompletions?.("x")).toEqual([]);
  } finally {
    process.cwd = originalCwd;
  }
});

test("getArgumentCompletions returns empty without valid active workspace", async () => {
  const { tool, cwd } = await setupTest();
  const runCommand = tool.registeredCommands.get("run");
  expect(await runCommand?.getArgumentCompletions?.("hang")).toEqual([]);
  await emitSessionStart(tool, path.join(cwd, "missing"));
  expect(await runCommand?.getArgumentCompletions?.("hang")).toEqual([]);
});

test("/run progress onUpdate mutates state without refresh messages", async () => {
  const sentMessages: SendMessageArg[] = [];
  const statusUpdates: [string, string | undefined][] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
${emitBashToolCall("tc-1")}
${emitDoneWithComplete()}
${emitAgentEnd()}
exit 0
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  expect(runCommand).toBeDefined();
  await runCommand?.handler("hang test task", {
    cwd,
    ui: {
      notify: () => {},
      setStatus: (key: string, text: string | undefined) =>
        statusUpdates.push([key, text]),
    },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 2);
  expect(sentMessages).toHaveLength(2);
  const requestId = requestIdOf(sentMessages);
  const state = getProgressState(requestId);
  expect(state?.toolCount).toBeGreaterThan(0);
  expect(statusUpdates.length).toBeGreaterThan(0);
  expect(statusUpdates.some(([, text]) => text === undefined)).toBe(true);
});

test("/run non-debug progress consumes derived data without raw messages", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
${emitMessageEnd({ role: "assistant", content: [{ type: "toolCall", name: "bash", id: "tc-1", arguments: { command: "ls" } }], provider: "openai", model: "gpt-4o-mini", usage: { input: 2, output: 3, totalTokens: 5, cost: { total: 0 } } })}
${emitMessageEnd({
  role: "assistant",
  content: [
    {
      type: "toolCall",
      name: "read",
      id: "tc-2",
      arguments: { path: "/tmp/foo" },
    },
    {
      type: "toolCall",
      name: "read",
      id: "tc-2",
      arguments: { path: "/tmp/foo" },
    },
  ],
  provider: "openai",
  model: "gpt-4o-mini",
  usage: { input: 4, output: 5, totalTokens: 9, cost: { total: 0 } },
})}
${emitMessageEnd({
  role: "assistant",
  content: [
    { type: "text", text: "Feedback:\\nLooks good.\\n\\nOutcome: shipped fix" },
    {
      type: "toolCall",
      id: "tc-complete",
      name: "complete",
      arguments: { outcome: "Looks good.", status: "favorable" },
    },
  ],
  provider: "openai",
  model: "gpt-4o-mini",
  usage: { input: 6, output: 7, totalTokens: 13, cost: { total: 0 } },
})}
${emitAgentEnd()}
exit 0
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 2);
  const progressDetails = sentMessages[0]?.details as { requestId?: string };
  expect(Object.keys(progressDetails)).toEqual([
    "agent",
    "instanceName",
    "requestId",
  ]);
  const requestId = progressDetails.requestId;
  if (!requestId) throw new Error("requestId missing");
  const state = getProgressState(requestId);
  expect(state?.toolCount).toBe(3);
  expect(state?.inputTokens).toBe(12);
  expect(state?.outputTokens).toBe(15);
  expect(state?.contextTokens).toBe(13);
  expect(state?.contextWindowTokens).toBe(128000);
  expect(state?.finalOutput).toBe("looks good");
  expect(state?.lastToolPreview).toBeUndefined();
  const resultDetails = sentMessages[1]?.details as {
    results?: { messages?: unknown }[];
  };
  expect(resultDetails.results?.[0]?.messages).toBeUndefined();
});

test("/run progress refresh does not emit fallback notifications", async () => {
  const notifyCalls: string[] = [];
  const { tool, cwd } = await setupTest({
    piScript: `#!/bin/sh
${emitBashToolCall("tc-1")}
${emitMessageEnd({ role: "assistant", content: [{ type: "toolCall", name: "read", id: "tc-2", arguments: { path: "/tmp/x" } }] })}
${emitDoneWithComplete()}
${emitAgentEnd()}
exit 0
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    hasUI: true,
    ui: {
      notify: (msg: string) => notifyCalls.push(msg),
    },
  } as unknown as ExtensionCommandContext);
  await waitForRunJobsCleared();
  expect(notifyCalls).toHaveLength(0);
});

test("/run fallback is silent when hasUI is false", async () => {
  const notifyCalls: string[] = [];
  const { tool, cwd } = await setupTest({
    piScript: `#!/bin/sh
${emitBashToolCall("tc-1")}
${emitDoneWithComplete()}
${emitAgentEnd()}
exit 0
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    hasUI: false,
    ui: {
      notify: (msg: string) => notifyCalls.push(msg),
    },
  } as unknown as ExtensionCommandContext);
  await waitForRunJobsCleared();
  expect(notifyCalls).toHaveLength(0);
});

test("/run success marks state success with trimmed finalOutput and clears transient fields", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 2);
  expect(sentMessages).toHaveLength(2);
  expect(sentMessages.at(-1)?.customType).toBe("subagent-result");
  expect(sentMessages.at(-1)?.content).toBe("done");
  const requestId = requestIdOf(sentMessages);
  const state = getProgressState(requestId);
  expect(state?.status).toBe("success");
  expect(state?.finalOutput).toBe("completed task");
  expect(state?.lastToolPreview).toBeUndefined();
});

test.each([
  { name: "a status-only", outcome: "Success", summary: "completed task" },
  {
    name: "a multi-sentence",
    outcome: "Tests pass. Docs remain stale.",
    summary: "tests pass. docs remain stale",
  },
])(
  "/run whitespace-only output sends (no result text) outcome while progress keeps its summary for $name outcome",
  async ({ outcome, summary }) => {
    const sentMessages: SendMessageArg[] = [];
    const { tool, cwd } = await setupTest({
      sendMessage: (msg) => sentMessages.push(msg),
      piScript: `#!/bin/sh
${emitMessageEnd({
  role: "assistant",
  content: [
    { type: "text", text: "   " },
    {
      type: "toolCall",
      id: "tc-complete",
      name: "complete",
      arguments: { outcome, status: "favorable" },
    },
  ],
  usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0 } },
})}
${emitAgentEnd()}
exit 0
`,
    });
    const runCommand = tool.registeredCommands.get("run");
    await runCommand?.handler("hang test task", {
      cwd,
      ui: { notify: () => {} },
    } as unknown as ExtensionCommandContext);
    await waitForSentMessageCount(sentMessages, 2);
    expect(sentMessages).toHaveLength(2);
    expect(sentMessages.at(-1)?.customType).toBe("subagent-result");
    expect(sentMessages.at(-1)?.content).toBe(`(no result text) ${outcome}`);
    const requestId = requestIdOf(sentMessages);
    const state = getProgressState(requestId);
    expect(state?.status).toBe("success");
    expect(state?.finalOutput).toBe(summary);
    expect(state?.lastToolPreview).toBeUndefined();
  },
);

test("/run child failure marks state error with concise error text and clears transient fields", async () => {
  const notices: string[] = [];
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
printf '%s\n' 'child exploded' >&2
exit 7
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionCommandContext);
  await waitForRunJobsCleared();
  expect(sentMessages).toHaveLength(2);
  expect(sentMessages[0]?.customType).toBe("subagent-progress");
  expect(sentMessages.at(-1)?.customType).toBe("subagent-result");
  const requestId = requestIdOf(sentMessages);
  const state = getProgressState(requestId);
  expect(state?.status).toBe("error");
  expect(state?.errorText).toBeTruthy();
  expect(state?.lastToolPreview).toBeUndefined();
  expect(notices.length).toBeGreaterThanOrEqual(1);
  expect(notices[0]).toContain("child exploded");
  if (notices.length > 1) {
    expect(notices[1]).toContain("✗");
  }
});

test("/run final result send failure marks state error and sends fallback", async () => {
  resetRunRegistry();
  const notices: string[] = [];
  const sentMessages: SendMessageArg[] = [];
  let failNextResult = true;
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => {
      if (msg.customType === "subagent-result" && failNextResult) {
        failNextResult = false;
        throw new Error("send failed");
      }
      sentMessages.push(msg);
    },
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    ui: { notify: (message: string) => notices.push(message) },
  } as unknown as ExtensionCommandContext);
  await waitForRunJobsCleared();
  expect(sentMessages).toHaveLength(2);
  expect(sentMessages[0]?.customType).toBe("subagent-progress");
  expect(sentMessages.at(-1)?.customType).toBe("subagent-result");
  expect(sentMessages.at(-1)?.content).toBe("send failed");
  const requestId = requestIdOf(sentMessages);
  const state = getProgressState(requestId);
  expect(state?.status).toBe("error");
  expect(state?.errorText).toBe("send failed");
  expect(notices.length).toBeGreaterThanOrEqual(1);
  expect(notices[0]).toBe("send failed");
  if (notices.length > 1) {
    expect(notices[1]).toContain("✗");
  }
  expect(listRunJobs()).toHaveLength(0);
});

test("/run project-agent confirmation failure cancels job and propagates error", async () => {
  resetRunRegistry();
  const { cwd } = await setupTest();
  const projectAgentsDir = path.join(cwd, ".pi", "agents");
  await Bun.$`mkdir -p ${projectAgentsDir}`;
  await Bun.write(
    path.join(projectAgentsDir, "proj-agent.md"),
    `---
name: proj-agent
description: Project agent
---
Prompt`,
  );
  const sentMessages: SendMessageArg[] = [];
  const { tool } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  const runCommand = tool.registeredCommands.get("run");
  await expect(
    runCommand?.handler("proj-agent task", {
      cwd,
      hasUI: true,
      ui: {
        notify: () => {},
        confirm: async () => {
          throw new Error("confirm failed hard");
        },
      },
    } as unknown as ExtensionCommandContext),
  ).rejects.toThrow("confirm failed hard");
  await waitForRunJobsCleared();
  expect(sentMessages).toHaveLength(0);
  expect(listRunJobs()).toHaveLength(0);
});

test("/run project-agent denial creates no side effects", async () => {
  resetRunRegistry();
  const notices: string[] = [];
  const { cwd } = await setupTest();
  const projectAgentsDir = path.join(cwd, ".pi", "agents");
  await Bun.$`mkdir -p ${projectAgentsDir}`;
  await Bun.write(
    path.join(projectAgentsDir, "proj-agent.md"),
    `---
name: proj-agent
description: Project agent
---
Prompt`,
  );
  const sentMessages: SendMessageArg[] = [];
  const { tool } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("proj-agent task", {
    cwd,
    hasUI: true,
    ui: {
      notify: (message: string) => notices.push(message),
      confirm: async () => false,
    },
  } as unknown as ExtensionCommandContext);
  await waitForRunJobsCleared();
  expect(sentMessages).toHaveLength(0);
  expect(notices).toEqual(["Cancelled"]);
  expect(listRunJobs()).toHaveLength(0);
});

test("/run result dumps subagent summary and feedback keeps semantic one-liner", async () => {
  const sentMessages: SendMessageArg[] = [];
  const finalOutput =
    "Outcome: Updated src/index.ts from raw final output.\nAll tests pass.";
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
${emitMessageEnd({ role: "assistant", content: [{ type: "toolCall", name: "bash", id: "tc-1", arguments: { command: "SECRET_COMMAND" } }] })}
${emitMessageEnd({
  role: "assistant",
  content: [
    { type: "text", text: finalOutput },
    {
      type: "toolCall",
      id: "tc-complete",
      name: "complete",
      arguments: {
        outcome: "Outcome: Updated src/index.ts from raw final output",
        status: "favorable",
      },
    },
  ],
  usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0 } },
})}
${emitAgentEnd()}
exit 0
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 2);
  const resultMessage = sentMessages.at(-1);
  expect(resultMessage?.content).toBe(finalOutput);
  expect(resultMessage?.content).toContain("All tests pass");
  expect(resultMessage?.content).not.toContain("SECRET_COMMAND");
  const details = resultMessage?.details as {
    results?: { finalOutput?: string }[];
  };
  expect(details.results?.[0]?.finalOutput).toBe(finalOutput);
  const requestId = requestIdOf(sentMessages);
  expect(getProgressState(requestId)?.finalOutput).toBe(
    "outcome: updated src/index.ts from raw final output",
  );
});

test("/run debug includes child messages in final details", async () => {
  const sentMessages: SendMessageArg[] = [];
  process.env.PI_SUBAGENT_DEBUG_ENABLED = "1";
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
${emitMessageEnd({ role: "assistant", content: [{ type: "toolCall", name: "bash", id: "tc-1", arguments: { command: "DEBUG_COMMAND", token: "password-value" } }] })}
${emitMessageEnd({ role: "assistant", content: [{ type: "text", text: "benign preface token=abc benign suffix" }] })}
${emitMessageEnd({ role: "assistant", content: [{ type: "text", text: "Outcome: done" }], usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0 } } })}
${emitAgentEnd()}
exit 0
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("--debug hang test task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 2);
  const details = sentMessages.at(-1)?.details as {
    results?: { messages?: unknown[] }[];
  };
  expect(details.results?.[0]?.messages).toHaveLength(3);
  const messageJson = JSON.stringify(details.results?.[0]?.messages);
  expect(messageJson).toContain("DEBUG_COMMAND");
  expect(messageJson).toContain("benign preface");
  expect(messageJson).toContain("benign suffix");
  expect(messageJson).not.toContain("password-value");
  expect(messageJson).not.toContain("token=abc");
  expect(messageJson).toContain("[redacted]");
});

test("/run debug without env opt-in uses non-debug details", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
printf '%s\n' 'STDERR_SECRET' >&2
${emitMessageEnd({ role: "assistant", content: [{ type: "toolCall", name: "bash", id: "tc-1", arguments: { command: "DEBUG_COMMAND", token: "password-value" } }] })}
${emitMessageEnd({ role: "assistant", content: [{ type: "text", text: "Outcome: done" }], usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0 } } })}
${emitAgentEnd()}
exit 0
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("--debug hang test task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 2);
  const details = sentMessages.at(-1)?.details as {
    results?: {
      messages?: unknown[];
      stderr?: string;
      termination?: unknown;
    }[];
  };
  expect(details.results?.[0]?.messages).toBeUndefined();
  expect(details.results?.[0]?.termination).toBeUndefined();
  expect(details.results?.[0]?.stderr).toBe("");
  expect(JSON.stringify(details)).not.toContain("password-value");
  expect(JSON.stringify(details)).not.toContain("STDERR_SECRET");
});

test("/run context hygiene: sent message content excludes child internals", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
printf '%s' 'STDERR_SECRET' >&2
${emitMessageEnd({
  role: "assistant",
  content: [
    {
      type: "toolCall",
      name: "bash",
      id: "tc-1",
      arguments: { command: "TOOL_SECRET" },
    },
  ],
})}
${emitMessageEnd({
  role: "toolResult",
  content: [{ type: "text", text: "TOOL_RESULT_SECRET" }],
})}
${emitDoneWithComplete()}
${emitAgentEnd()}
exit 0
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 2);
  expect(sentMessages).toHaveLength(2);
  for (const message of sentMessages) {
    const content = String(message.content ?? "");
    expect(content).not.toContain("TOOL_SECRET");
    expect(content).not.toContain("TOOL_RESULT_SECRET");
    expect(content).not.toContain("STDERR_SECRET");
    expect(content).not.toContain("toolCall");
    expect(content).not.toContain("requestId");
  }
  expect(sentMessages[0]?.content).toBe("");
  expect(sentMessages[0]?.details).toMatchObject({
    agent: "hang",
    instanceName: expect.stringMatching(/^[a-z]+-[a-z]+$/),
    requestId: requestIdOf(sentMessages),
  });
  expect(sentMessages.at(-1)?.content).toBe("done");
  const requestId = requestIdOf(sentMessages);
  expect(getProgressState(requestId)?.finalOutput).toBe("completed task");
  const resultDetails = JSON.stringify(sentMessages.at(-1)?.details ?? {});
  expect(resultDetails).not.toContain("TOOL_SECRET");
  expect(resultDetails).not.toContain("TOOL_RESULT_SECRET");
  expect(resultDetails).not.toContain("STDERR_SECRET");
  expect(resultDetails).not.toContain('"messages"');
});

test("/run context hygiene: sendMessage details has only requestId and progress state has no raw child data", async () => {
  const sentMessages: SendMessageArg[] = [];
  const longArgs = { command: "A".repeat(80), secret: "SECRET_VALUE" };
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
${emitMessageEnd({
  role: "assistant",
  content: [
    { type: "toolCall", name: "bash", id: "tc-1", arguments: longArgs },
  ],
})}
${emitMessageEnd({
  role: "assistant",
  content: [{ type: "text", text: "done" }],
  usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0 } },
})}
${emitAgentEnd()}
exit 0
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 2);
  expect(sentMessages).toHaveLength(2);
  const msgDetails = sentMessages[0]?.details as Record<string, unknown>;
  expect(Object.keys(msgDetails)).toEqual([
    "agent",
    "instanceName",
    "requestId",
  ]);
  const requestId = msgDetails["requestId"] as string;
  const state = getProgressState(requestId);
  expect(state).toBeDefined();
  const stateStr = JSON.stringify(state);
  expect(stateStr).not.toContain('"messages"');
  expect(stateStr).not.toContain("SECRET_VALUE");
});

test("/run error hygiene: errorText is concise when child stderr is large", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
node -e "process.stderr.write('E'.repeat(5000));process.exit(7);"
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 2);
  const requestId = requestIdOf(sentMessages);
  const state = getProgressState(requestId);
  expect(state?.status).toBe("error");
  expect((state?.errorText ?? "").length).toBeLessThanOrEqual(300);
});

test("/run accumulates toolCount across multiple distinct tool calls", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
${emitBashToolCall("tc-1")}
${emitMessageEnd({ role: "assistant", content: [{ type: "toolCall", name: "read", id: "tc-2", arguments: { path: "/tmp/x" } }] })}
${emitMessageEnd({ role: "assistant", content: [{ type: "toolCall", name: "write", id: "tc-3", arguments: { path: "/tmp/y" } }] })}
${emitDoneWithComplete()}
${emitAgentEnd()}
exit 0
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 2);
  expect(sentMessages).toHaveLength(2);
  const requestId = requestIdOf(sentMessages);
  const state = getProgressState(requestId);
  expect(state?.toolCount).toBe(4);
  expect(state?.status).toBe("success");
});

test("/run retains progress state after terminal transition", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 2);
  const requestId = requestIdOf(sentMessages);
  const state = getProgressState(requestId);
  expect(state).toBeDefined();
  expect(state?.status).toBe("success");
  const stateAgain = getProgressState(requestId);
  expect(stateAgain).toBeDefined();
  expect(stateAgain?.requestId).toBe(requestId);
});

test("/run abort marks state cancelled with signal from ctx", async () => {
  const controller = new AbortController();
  const { cwd, runCommand, sentMessages } = await setupHangSession();
  const promise = runCommand?.handler("hang task", {
    cwd,
    signal: controller.signal,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessage(sentMessages);
  controller.abort();
  await promise;
  await waitForRunJobsCleared();
  const requestId = requestIdOf(sentMessages);
  const state = getProgressState(requestId);
  expect(state?.status).toBe("cancelled");
});

test("/run abort after child starts records aborted worker failure as cancellation", async () => {
  const controller = new AbortController();
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
printf '%s\n' started > started.txt
trap 'exit 0' TERM
sleep 10 &
wait $!
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang task", {
    cwd,
    signal: controller.signal,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessage(sentMessages);
  await waitForPath(path.join(cwd, "started.txt"), "child process start");
  controller.abort("host stopped");
  await waitForRunJobsCleared();
  const requestId = requestIdOf(sentMessages);
  const state = getProgressState(requestId);
  expect(state?.status).toBe("cancelled");
  expect(state?.errorText).toBe("host stopped");
});

test.each([
  {
    source: "host abort",
    cancel: (controller: AbortController) => controller.abort("host stopped"),
    expected: "Aborted",
  },
  {
    source: "job cancellation",
    cancel: (_controller: AbortController, requestId: string) =>
      cancelRunJob(requestId, "user stopped"),
    expected: "user stopped",
  },
])(
  "/run $source during skill discovery records failed result as cancellation",
  async ({ cancel, expected }) => {
    const controller = new AbortController();
    const sentMessages: SendMessageArg[] = [];
    const originalReload = DefaultResourceLoader.prototype.reload;
    let releaseReload!: () => void;
    let enteredReload!: () => void;
    const reloadEntered = new Promise<void>((resolve) => {
      enteredReload = resolve;
    });
    const reloadRelease = new Promise<void>((resolve) => {
      releaseReload = resolve;
    });
    const { tool, cwd, agentDir } = await setupTest({
      sendMessage: (msg) => sentMessages.push(msg),
    });
    await Bun.write(
      path.join(agentDir, "agents", "badskill.md"),
      `---
name: badskill
description: Bad skill
skills: missing-skill
---
Prompt`,
    );
    DefaultResourceLoader.prototype.reload = async function delayedReload() {
      enteredReload();
      await reloadRelease;
      return originalReload.call(this);
    };
    const runCommand = tool.registeredCommands.get("run");
    try {
      await runCommand?.handler("badskill task", {
        cwd,
        signal: controller.signal,
        ui: { notify: () => {} },
      } as unknown as ExtensionCommandContext);
      await reloadEntered;
      cancel(controller, requestIdOf(sentMessages));
      releaseReload();
      await waitForRunJobsCleared();
    } finally {
      DefaultResourceLoader.prototype.reload = originalReload;
    }
    const requestId = requestIdOf(sentMessages);
    const state = getProgressState(requestId);
    expect(state?.status).toBe("cancelled");
    expect(state?.errorText).toBe(expected);
    expect(sentMessages).toHaveLength(1);
  },
);

test("/run success sends final result message with raw subagent summary", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 2);
  expect(sentMessages).toHaveLength(2);
  expect(sentMessages.at(-1)?.customType).toBe("subagent-result");
  expect(sentMessages.at(-1)?.content).toBe("done");
});

test("/run final result message renderer shows header and keeps success background", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 2);
  const renderer = tool.registeredMessageRenderers.get("subagent-result");
  if (!renderer) throw new Error("subagent-result renderer missing");
  const fakeTheme = createDefaultFakeTheme();
  const rendered = renderer(
    sentMessages.at(-1) as Parameters<RegisteredMessageRenderer>[0],
    makeMessageRenderOptions(),
    fakeTheme as Parameters<RegisteredMessageRenderer>[2],
  ) as unknown as { render: (width: number) => string[] };
  const renderedText = rendered.render(10000).join("\n");
  expect(renderedText).toContain("[success]✓[/success]");
  expect(renderedText).toContain(
    "[success]✓[/success] [toolTitle]*hang*[/toolTitle]",
  );
  expect(renderedText).toContain("[toolOutput]done");
  expect(renderedText).toContain("[/toolOutput]");
  expect(
    rendered
      .render(120)
      .every(
        (line) =>
          line.startsWith("[toolSuccessBg]") &&
          line.endsWith("[/toolSuccessBg]"),
      ),
  ).toBe(true);
});

test("/run collision: project agent with same-named user agent emits warning", async () => {
  resetRunRegistry();
  const sentMessages: SendMessageArg[] = [];
  const { tool, agentDir, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  const projectAgentsDir = path.join(cwd, ".pi", "agents");
  await Bun.$`mkdir -p ${projectAgentsDir}`;
  await Bun.write(
    path.join(projectAgentsDir, "reviewer.md"),
    `---\nname: reviewer\ndescription: Project reviewer\n---\nProject prompt.`,
  );
  await Bun.write(
    path.join(agentDir, "agents", "reviewer.md"),
    `---\nname: reviewer\ndescription: User reviewer\n---\nUser prompt.`,
  );
  resetAgentCache();
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("reviewer task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForRunJobsCleared();
  const collisionMsg = sentMessages.find(
    (msg) =>
      msg.customType === "subagent-progress" &&
      typeof msg.content === "string" &&
      msg.content.includes("Using project agent"),
  );
  expect(collisionMsg).toBeDefined();
  expect(collisionMsg?.content).toContain(
    'Using project agent "reviewer"; user agent with same name also exists.',
  );
  expect(sentMessages.some((msg) => msg.customType === "subagent-result")).toBe(
    true,
  );
});

test("/run collision uses cached user discovery", async () => {
  resetRunRegistry();
  const sentMessages: SendMessageArg[] = [];
  const { tool, agentDir, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  const projectAgentsDir = path.join(cwd, ".pi", "agents");
  const userAgentPath = path.join(agentDir, "agents", "cached-reviewer.md");
  await Bun.$`mkdir -p ${projectAgentsDir}`;
  await Bun.write(
    path.join(projectAgentsDir, "cached-reviewer.md"),
    `---\nname: cached-reviewer\ndescription: Project reviewer\n---\nProject prompt.`,
  );
  await Bun.write(
    userAgentPath,
    `---\nname: cached-reviewer\ndescription: User reviewer\n---\nUser prompt.`,
  );
  resetAgentCache();
  const cachedUserDiscovery = await getCachedAgentDiscovery(cwd, "user");
  expect(
    cachedUserDiscovery.agents.some((a) => a.name === "cached-reviewer"),
  ).toBe(true);
  await Bun.write(
    userAgentPath,
    `---\nname: renamed-reviewer\ndescription: User reviewer\n---\nUser prompt.`,
  );
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("cached-reviewer task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForRunJobsCleared();
  const collisionMsg = sentMessages.find(
    (msg) =>
      msg.customType === "subagent-progress" &&
      typeof msg.content === "string" &&
      msg.content.includes("Using project agent"),
  );
  expect(collisionMsg?.content).toBe(
    'Using project agent "cached-reviewer"; user agent with same name also exists.',
  );
  expect(sentMessages.indexOf(collisionMsg as SendMessageArg)).toBe(0);
});

test("/run no collision when only project agent exists", async () => {
  resetRunRegistry();
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  const projectAgentsDir = path.join(cwd, ".pi", "agents");
  await Bun.$`mkdir -p ${projectAgentsDir}`;
  await Bun.write(
    path.join(projectAgentsDir, "only-project.md"),
    `---\nname: only-project\ndescription: Only project\n---\nPrompt.`,
  );
  resetAgentCache();
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("only-project task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForRunJobsCleared();
  const collisionMsg = sentMessages.find(
    (msg) =>
      msg.customType === "subagent-progress" &&
      typeof msg.content === "string" &&
      msg.content.includes("Using project agent"),
  );
  expect(collisionMsg).toBeUndefined();
  expect(sentMessages.some((msg) => msg.customType === "subagent-result")).toBe(
    true,
  );
});

test("/run collision reuses derived user cache from completion", async () => {
  resetRunRegistry();
  const sentMessages: SendMessageArg[] = [];
  const { tool, agentDir, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  const projectAgentsDir = path.join(cwd, ".pi", "agents");
  const userAgentPath = path.join(agentDir, "agents", "derived-reviewer.md");
  await Bun.$`mkdir -p ${projectAgentsDir}`;
  await Bun.write(
    path.join(projectAgentsDir, "derived-reviewer.md"),
    `---\nname: derived-reviewer\ndescription: Project reviewer\n---\nProject prompt.`,
  );
  await Bun.write(
    userAgentPath,
    `---\nname: derived-reviewer\ndescription: User reviewer\n---\nUser prompt.`,
  );
  resetAgentCache();
  await emitSessionStart(tool, cwd);
  const runCommand = tool.registeredCommands.get("run");
  const completions = await runCommand?.getArgumentCompletions?.("derived");
  expect(completions).toEqual([
    { value: "derived-reviewer", label: "derived-reviewer" },
  ]);
  await Bun.write(
    userAgentPath,
    `---\nname: renamed-reviewer\ndescription: User reviewer\n---\nUser prompt.`,
  );
  await runCommand?.handler("derived-reviewer task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForRunJobsCleared();
  const collisionMsg = sentMessages.find(
    (msg) =>
      msg.customType === "subagent-progress" &&
      typeof msg.content === "string" &&
      msg.content.includes("Using project agent"),
  );
  expect(collisionMsg?.content).toBe(
    'Using project agent "derived-reviewer"; user agent with same name also exists.',
  );
  expect(sentMessages.indexOf(collisionMsg as SendMessageArg)).toBe(0);
});

test("/run final result renders raw summary and feedback uses semantic content", async () => {
  const sentMessages: SendMessageArg[] = [];
  const finalOutput =
    "Hello! I can help.\nError: noisy stack line\nOutcome: Updated semantic summary";
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
${emitMessageEnd({
  role: "assistant",
  content: [
    { type: "text", text: finalOutput },
    {
      type: "toolCall",
      id: "tc-complete",
      name: "complete",
      arguments: { outcome: "noisy stack line", status: "favorable" },
    },
  ],
  usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0 } },
})}
${emitAgentEnd()}
exit 0
`,
  });
  const runCommand = tool.registeredCommands.get("run");
  await runCommand?.handler("hang test task", {
    cwd,
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext);
  await waitForSentMessageCount(sentMessages, 2);
  const renderer = tool.registeredMessageRenderers.get("subagent-result");
  if (!renderer) throw new Error("subagent-result renderer missing");
  const fakeTheme = createDefaultFakeTheme();
  const rendered = renderer(
    sentMessages.at(-1) as Parameters<RegisteredMessageRenderer>[0],
    makeMessageRenderOptions(),
    fakeTheme as Parameters<RegisteredMessageRenderer>[2],
  ) as unknown as { render: (width: number) => string[] };
  const renderedText = rendered.render(10000).join("\n");
  expect(sentMessages.at(-1)?.content).toBe(finalOutput);
  expect(renderedText).toContain("Hello! I can help.");
  expect(renderedText).toContain("Error: noisy stack line");
  expect(renderedText).toContain("Outcome: Updated semantic summary");
  const requestId = requestIdOf(sentMessages);
  expect(getProgressState(requestId)?.finalOutput).toBe("noisy stack line");
});

test("resources_discover event sets active workspace root for completion", async () => {
  resetRunRegistry();
  const { tool, cwd } = await setupTest();
  const projectAgentsDir = path.join(cwd, ".pi", "agents");
  await Bun.$`mkdir -p ${projectAgentsDir}`;
  await Bun.write(
    path.join(projectAgentsDir, "resource-agent.md"),
    `---\nname: resource-agent\ndescription: Resource agent\n---\nResource prompt`,
  );
  resetAgentCache();
  const resourcesHandlers =
    tool.registeredEventHandlers.get("resources_discover") ?? [];
  for (const handler of resourcesHandlers) {
    await handler({ type: "resources_discover", cwd: undefined }, {
      cwd,
    } as ExtensionCommandContext);
  }
  const runCommand = tool.registeredCommands.get("run");
  const completions = await runCommand?.getArgumentCompletions?.("resource");
  expect(completions).toEqual([
    { value: "resource-agent", label: "resource-agent" },
  ]);
});

type CommandNotice = { message: string; level: string | undefined };

type CommandCtxHandle = {
  ctx: ExtensionCommandContext;
  notices: CommandNotice[];
  setModel(next: { provider: string; id: string } | undefined): void;
};

async function setupHangSession() {
  const notices: string[] = [];
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd, agentDir } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: HANG_PI_SCRIPT,
  });
  return {
    agentDir,
    cwd,
    notices,
    sentMessages,
    tool,
    runCommand: tool.registeredCommands.get("run"),
    cancelCommand: tool.registeredCommands.get("cancel-subagent"),
  };
}

function makeCommandCtxHandle(options: {
  cwd: string;
  notices?: CommandNotice[];
  hasUI?: boolean;
  signal?: AbortSignal;
  confirm?: (title: string, message: string) => Promise<boolean>;
  model?: { provider: string; id: string };
}): CommandCtxHandle {
  const notices = options.notices ?? [];
  const cwd = options.cwd;
  let model = options.model;
  const ctx = {
    get cwd() {
      return cwd;
    },
    get model() {
      return model;
    },
    hasUI: options.hasUI ?? false,
    modelRegistry: registryFixture([]),
    signal: options.signal,
    ui: {
      notify: (message: string, level?: string) => {
        notices.push({ message, level });
      },
      confirm: async (title: string, message: string) =>
        options.confirm ? options.confirm(title, message) : true,
    },
  } as unknown as ExtensionCommandContext;
  return {
    ctx,
    notices,
    setModel(next) {
      model = next;
    },
  };
}

function requireCommand(
  tool: Awaited<ReturnType<typeof setupTest>>["tool"],
  name: string,
) {
  const command = tool.registeredCommands.get(name);
  if (!command) throw new Error(`${name} command was not registered`);
  return command;
}

function progressRequestId(message: SendMessageArg | undefined): string {
  const details = message?.details as { requestId?: unknown } | undefined;
  if (typeof details?.requestId !== "string") {
    throw new Error("progress requestId missing");
  }
  return details.requestId;
}

async function queueNotice(
  tool: Awaited<ReturnType<typeof setupTest>>["tool"],
  cwd: string,
): Promise<CommandNotice> {
  const observer = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run-queue").handler("", observer.ctx);
  const notice = observer.notices[0];
  if (!notice) throw new Error("queue notice missing");
  return notice;
}

type PiOutcome = "success" | "unfavorable" | "failure" | "missing" | "nonzero";

const REPORTED_PI_OUTCOMES = {
  success: { status: "favorable", text: "Success" },
  unfavorable: { status: "unfavorable", text: "Review found blocking gaps" },
  failure: { status: "failed", text: "missing required spec" },
} as const;

function piOutcomeScript(
  outcome: PiOutcome,
  options: { captureArgs?: boolean } = {},
): string {
  if (outcome === "nonzero") {
    return `printf '%s\\n' 'child exploded' >&2
exit 7
`;
  }
  const capture = options.captureArgs ? `${CAPTURE_PI_ARGS_SH}\n` : "";
  if (outcome === "missing") {
    return `${capture}${emitMessageEnd(makeAssistantMessage("Some result text."))}
${emitAgentEnd([])}
exit 0
`;
  }
  const { status, text: outcomeText } = REPORTED_PI_OUTCOMES[outcome];
  return `${capture}${emitMessageEnd(
    makeAssistantMessage("done", {
      content: [
        { type: "text", text: "done" },
        {
          type: "toolCall",
          id: "tc-complete",
          name: "complete",
          arguments: { outcome: outcomeText, status },
        },
      ],
    }),
  )}
${emitAgentEnd([])}
exit 0
`;
}

function gatedScript(
  gateTokens: Record<string, string>,
  outcome: PiOutcome,
  options: { captureArgs?: boolean; outcomes?: Record<string, PiOutcome> } = {},
): string {
  const body = piOutcomeScript(outcome, options);
  const entries = Object.entries(gateTokens);
  const outcomeEntries = Object.entries(options.outcomes ?? {});
  if (entries.length === 0 && outcomeEntries.length === 0) {
    return `#!/bin/sh\n${body}`;
  }
  const gateBranches = entries
    .map(([token, gate]) => `  *${token}*) gate=${shellQuote(gate)} ;;`)
    .join("\n");
  const outcomeBranches = outcomeEntries
    .map(
      ([token, tokenOutcome]) =>
        `  *${token}*)\n${piOutcomeScript(tokenOutcome, options)} ;;`,
    )
    .join("\n");
  const outcomeDispatch =
    outcomeEntries.length === 0
      ? body
      : `case "$*" in\n${outcomeBranches}\n  *)\n${body} ;;\nesac`;
  return `#!/bin/sh
gate=""
case "$*" in
${gateBranches}
esac
if [ -n "$gate" ]; then read -r _ < "$gate"; fi
${outcomeDispatch}`;
}

function gatePath(cwd: string, name: string): string {
  return path.join(cwd, name);
}

async function createGate(cwd: string, name: string): Promise<void> {
  const created = Bun.spawnSync(["mkfifo", gatePath(cwd, name)]);
  if (created.exitCode !== 0) {
    throw new Error(`mkfifo ${name} failed: ${created.stderr}`);
  }
}

async function releaseGate(cwd: string, name: string): Promise<void> {
  await writeFile(gatePath(cwd, name), "");
}

async function writeUserAgent(agentDir: string, name: string): Promise<void> {
  await Bun.write(
    path.join(agentDir, "agents", `${name}.md`),
    `---\nname: ${name}\ndescription: ${name} agent\n---\n${name} prompt.`,
  );
}

async function writeProjectAgent(cwd: string, name: string): Promise<string> {
  const projectAgentsDir = path.join(cwd, ".pi", "agents");
  await Bun.$`mkdir -p ${projectAgentsDir}`;
  await Bun.write(
    path.join(projectAgentsDir, `${name}.md`),
    `---\nname: ${name}\ndescription: ${name} project agent\n---\n${name} prompt.`,
  );
  return projectAgentsDir;
}

test("/run-after idle launches immediately like /run", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  const handle = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run-after").handler(
    "hang immediate task",
    handle.ctx,
  );
  await waitForSentMessageCount(sentMessages, 2);
  expect(sentMessages.map((msg) => msg.customType)).toEqual([
    "subagent-progress",
    "subagent-result",
  ]);
  expect(sentMessages.at(-1)?.content).toBe("done");
  expect(handle.notices).toEqual([]);
  const requestId = progressRequestId(sentMessages[0]);
  expect(getProgressState(requestId)?.status).toBe("success");
  await waitForRunJobsCleared();
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );
});

test("/run-after idle launch honors the host signal", async () => {
  const controller = new AbortController();
  const { cwd, sentMessages, tool } = await setupHangSession();
  const handle = makeCommandCtxHandle({ cwd, signal: controller.signal });
  await requireCommand(tool, "run-after").handler(
    "hang hosted task",
    handle.ctx,
  );
  await waitForRunJobCount(1);
  expect(sentMessages).toHaveLength(1);
  const requestId = progressRequestId(sentMessages[0]);
  expect(getProgressState(requestId)?.status).toBe("running");
  controller.abort("stop");
  await waitForRunJobsCleared();
  expect(getProgressState(requestId)?.status).toBe("cancelled");
  expect(handle.notices).toEqual([]);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );
});

test("/run-after idle project agent prompts once and completes", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  const projectAgentsDir = await writeProjectAgent(cwd, "proj-idle");
  const confirmMessages: string[] = [];
  const handle = makeCommandCtxHandle({
    cwd,
    hasUI: true,
    confirm: async (_title, message) => {
      confirmMessages.push(message);
      return true;
    },
  });
  await requireCommand(tool, "run-after").handler(
    "proj-idle idle project task",
    handle.ctx,
  );
  await waitForSentMessageCount(sentMessages, 2);
  expect(confirmMessages).toHaveLength(1);
  expect(confirmMessages[0]).toContain(`Source: ${projectAgentsDir}`);
  expect(sentMessages.map((msg) => msg.customType)).toEqual([
    "subagent-progress",
    "subagent-result",
  ]);
  expect(sentMessages.at(-1)?.content).toBe("done");
  const details = sentMessages.at(-1)?.details as {
    results?: { agentSource?: string }[];
  };
  expect(details.results?.[0]?.agentSource).toBe("project");
  expect(getProgressState(progressRequestId(sentMessages[0]))?.status).toBe(
    "success",
  );
  expect(handle.notices).toEqual([]);
  await waitForRunJobsCleared();
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );
});

test.each([
  {
    name: "missing agent reports /run-after usage",
    args: "",
    expected: "Usage: /run-after <agent> [task]",
  },
  {
    name: "whitespace args report /run-after usage",
    args: "   ",
    expected: "Usage: /run-after <agent> [task]",
  },
  {
    name: "unknown agent reports an error",
    args: "missing task",
    expected: "Unknown agent: missing",
  },
])("/run-after validation: $name", async (row) => {
  const { tool, cwd } = await setupTest();
  const handle = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run-after").handler(row.args, handle.ctx);
  expect(handle.notices).toEqual([{ message: row.expected, level: "error" }]);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );
  expect(listRunJobs()).toEqual([]);
});

test("/run-after busy queues without starting and /cancel-subagent excludes queued tasks", async () => {
  const { agentDir, cwd, sentMessages, tool } = await setupHangSession();
  await writeUserAgent(agentDir, "queued-agent");
  const handle = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run").handler("hang root task", handle.ctx);
  await waitForRunJobCount(1);
  expect(sentMessages).toHaveLength(1);
  const rootRequestId = progressRequestId(sentMessages[0]);

  const runAfter = requireCommand(tool, "run-after");
  await runAfter.handler("queued-agent queued task one", handle.ctx);
  await runAfter.handler("queued-agent queued task two", handle.ctx);
  await runAfter.handler("missing task", handle.ctx);
  expect(handle.notices).toEqual([
    { message: "Queued queued-agent (position 1).", level: "info" },
    { message: "Queued queued-agent (position 2).", level: "info" },
    { message: "Unknown agent: missing", level: "error" },
  ]);
  expect(listRunJobs().map((job) => job.requestId)).toEqual([rootRequestId]);
  expect(sentMessages).toHaveLength(1);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "1. queued-agent queued task one\n2. queued-agent queued task two",
  );

  const selections: string[][] = [];
  await requireCommand(tool, "cancel-subagent").handler("", {
    cwd,
    ui: {
      notify: (message: string, level?: string) =>
        handle.notices.push({ message, level }),
      select: async (_title: string, options: string[]) => {
        selections.push(options);
        return undefined;
      },
    },
  } as unknown as ExtensionCommandContext);
  expect(selections).toHaveLength(1);
  expect(selections[0]).toHaveLength(2);
  expect(selections[0]?.[0]).toContain("hang ");
  expect(selections[0]?.[1]).toBe("All running subagents");
  expect(selections[0]?.join("\n")).not.toContain("queued-agent");
  expect(handle.notices).toHaveLength(3);

  await requireCommand(tool, "run-queue").handler("clear", handle.ctx);
  await requireCommand(tool, "cancel-subagent").handler(
    rootRequestId,
    handle.ctx,
  );
  await waitForRunJobsCleared();
});

test("/run-after queues --debug and applies the debug gate at launch", async () => {
  await withEnv({ PI_SUBAGENT_DEBUG_ENABLED: "1" }, async () => {
    const sentMessages: SendMessageArg[] = [];
    const { tool, cwd } = await setupTest({
      sendMessage: (msg) => sentMessages.push(msg),
      piScript: `#!/bin/sh
gate=""
case "$*" in
  *gate-root*) gate="gate-root" ;;
esac
if [ -n "$gate" ]; then read -r _ < "$gate"; fi
${emitMessageEnd({ role: "assistant", content: [{ type: "toolCall", name: "bash", id: "tc-1", arguments: { command: "DEBUG_COMMAND" } }] })}
${emitDoneWithComplete()}
${emitAgentEnd()}
exit 0
`,
    });
    await createGate(cwd, "gate-root");
    const handle = makeCommandCtxHandle({ cwd });
    await requireCommand(tool, "run").handler("hang gate-root", handle.ctx);
    await waitForRunJobCount(1);
    await requireCommand(tool, "run-after").handler(
      "--debug hang debug-task",
      handle.ctx,
    );
    expect((await queueNotice(tool, cwd)).message).toBe("1. hang debug-task");
    await releaseGate(cwd, "gate-root");
    await waitForSentMessageCount(sentMessages, 4);
    const details = sentMessages.at(-1)?.details as {
      results?: { messages?: unknown[] }[];
    };
    expect(details.results?.[0]?.messages).toHaveLength(2);
    expect(JSON.stringify(details)).toContain("DEBUG_COMMAND");
  });
});

test("/run-after project agent prompts at enqueue and reuses approval at drain launch", async () => {
  const sentMessages: SendMessageArg[] = [];
  let queuedPendingCount: number | undefined;
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => {
      sentMessages.push(msg);
      const details = msg.details as { agent?: unknown } | undefined;
      if (
        msg.customType === "subagent-progress" &&
        msg.content === "" &&
        details?.agent === "proj-reuse"
      ) {
        queuedPendingCount = getLatestBatchProgressSnapshot()?.pendingCount;
      }
    },
    piScript: gatedScript({ "gate-root": "gate-root" }, "success"),
  });
  const projectAgentsDir = await writeProjectAgent(cwd, "proj-reuse");
  await createGate(cwd, "gate-root");
  const confirmMessages: string[] = [];
  const handle = makeCommandCtxHandle({
    cwd,
    hasUI: true,
    confirm: async (_title, message) => {
      confirmMessages.push(message);
      return true;
    },
  });
  await requireCommand(tool, "run").handler("hang gate-root", handle.ctx);
  await waitForRunJobCount(1);
  await requireCommand(tool, "run-after").handler(
    "proj-reuse queued task",
    handle.ctx,
  );
  expect(confirmMessages).toHaveLength(1);
  expect(confirmMessages[0]).toContain(`Source: ${projectAgentsDir}`);
  expect(handle.notices).toEqual([
    { message: "Queued proj-reuse (position 1).", level: "info" },
  ]);
  await releaseGate(cwd, "gate-root");
  await waitForSentMessageCount(sentMessages, 4);
  expect(confirmMessages).toHaveLength(1);
  expect(queuedPendingCount).toBe(0);
  const details = sentMessages.at(-1)?.details as {
    results?: { agentSource?: string }[];
  };
  expect(details.results?.[0]?.agentSource).toBe("project");
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );
  await waitForRunJobsCleared();
});

test("/run-after project decline leaves the queue untouched", async () => {
  const { cwd, sentMessages, tool } = await setupHangSession();
  await writeProjectAgent(cwd, "proj-decline");
  const notices: CommandNotice[] = [];
  const handle = makeCommandCtxHandle({ cwd, notices });
  await requireCommand(tool, "run").handler("hang root", handle.ctx);
  await waitForRunJobCount(1);
  const rootRequestId = progressRequestId(sentMessages[0]);
  await requireCommand(tool, "run-after").handler(
    "hang existing task",
    handle.ctx,
  );
  let confirmCalls = 0;
  const declineHandle = makeCommandCtxHandle({
    cwd,
    notices,
    hasUI: true,
    confirm: async () => {
      confirmCalls += 1;
      return false;
    },
  });
  await requireCommand(tool, "run-after").handler(
    "proj-decline declined task",
    declineHandle.ctx,
  );
  expect(confirmCalls).toBe(1);
  expect(notices).toEqual([
    { message: "Queued hang (position 1).", level: "info" },
    { message: "Cancelled", level: "info" },
  ]);
  expect((await queueNotice(tool, cwd)).message).toBe("1. hang existing task");
  expect(sentMessages).toHaveLength(1);
  expect(listRunJobs().map((job) => job.requestId)).toEqual([rootRequestId]);
  await requireCommand(tool, "run-queue").handler("clear", handle.ctx);
  await requireCommand(tool, "cancel-subagent").handler(
    rootRequestId,
    handle.ctx,
  );
  await waitForRunJobsCleared();
});

test.each([
  {
    name: "declines the re-prompt",
    respond: async () => false,
    outcomeNotice: { message: "Cancelled", level: "info" },
  },
  {
    name: "throws from the re-prompt",
    respond: async () => {
      throw new Error("confirm failed hard");
    },
    outcomeNotice: { message: "confirm failed hard", level: "error" },
  },
])(
  "/run-after changed project agents directory $name and drops remaining tasks",
  async (row) => {
    const sentMessages: SendMessageArg[] = [];
    const { tool, cwd } = await setupTest({
      sendMessage: (msg) => sentMessages.push(msg),
      piScript: gatedScript({ "gate-root": "gate-root" }, "success"),
    });
    const dirA = await writeProjectAgent(path.dirname(cwd), "proj-move");
    await createGate(cwd, "gate-root");
    const notices: CommandNotice[] = [];
    const rootHandle = makeCommandCtxHandle({ cwd, notices });
    await requireCommand(tool, "run").handler("hang gate-root", rootHandle.ctx);
    await waitForRunJobCount(1);
    const confirmMessages: string[] = [];
    let confirmCalls = 0;
    const enqueueHandle = makeCommandCtxHandle({
      cwd,
      notices,
      hasUI: true,
      confirm: async (_title, message) => {
        confirmMessages.push(message);
        confirmCalls += 1;
        return confirmCalls === 1 ? true : row.respond();
      },
    });
    await requireCommand(tool, "run-after").handler(
      "proj-move moved task",
      enqueueHandle.ctx,
    );
    await requireCommand(tool, "run-after").handler(
      "hang later task",
      enqueueHandle.ctx,
    );
    const dirB = await writeProjectAgent(cwd, "proj-move");
    await releaseGate(cwd, "gate-root");
    await waitFor(
      () => notices.find((notice) => notice.message.startsWith("Dropped")),
      "drop warning after re-prompt failure",
    );
    expect(confirmMessages).toHaveLength(2);
    expect(confirmMessages[0]).toContain(`Source: ${dirA}`);
    expect(confirmMessages[1]).toContain(`Source: ${dirB}`);
    expect(notices).toEqual([
      { message: "Queued proj-move (position 1).", level: "info" },
      { message: "Queued hang (position 2).", level: "info" },
      row.outcomeNotice,
      {
        message:
          "Dropped 1 queued task after proj-move failed to launch: hang.",
        level: "warning",
      },
    ]);
    expect(sentMessages).toHaveLength(2);
    expect(listRunJobs()).toEqual([]);
    expect((await queueNotice(tool, cwd)).message).toBe(
      "No queued /run-after tasks.",
    );
  },
);

test("/run-after project agent shadowing a user agent prompts at drain", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: gatedScript({ "gate-root": "gate-root" }, "success"),
  });
  await createGate(cwd, "gate-root");
  const confirmMessages: string[] = [];
  const handle = makeCommandCtxHandle({
    cwd,
    hasUI: true,
    confirm: async (_title, message) => {
      confirmMessages.push(message);
      return true;
    },
  });
  await requireCommand(tool, "run").handler("hang gate-root", handle.ctx);
  await waitForRunJobCount(1);
  await requireCommand(tool, "run-after").handler(
    "hang queued shadow",
    handle.ctx,
  );
  expect(confirmMessages).toHaveLength(0);
  const projectAgentsDir = await writeProjectAgent(cwd, "hang");
  await releaseGate(cwd, "gate-root");
  await waitForSentMessageCount(sentMessages, 5);
  expect(confirmMessages).toHaveLength(1);
  expect(confirmMessages[0]).toContain(`Source: ${projectAgentsDir}`);
  expect(sentMessages[2]?.content).toBe(
    'Using project agent "hang"; user agent with same name also exists.',
  );
  const details = sentMessages.at(-1)?.details as {
    results?: { agentSource?: string }[];
  };
  expect(details.results?.[0]?.agentSource).toBe("project");
  expect(getProgressState(progressRequestId(sentMessages[3]))?.status).toBe(
    "success",
  );
  await waitForRunJobsCleared();
});

test("/run-after counts a drained task as waiting while its project approval is pending", async () => {
  const { tool, cwd } = await setupTest({
    piScript: gatedScript({ "gate-root": "gate-root" }, "success"),
  });
  await createGate(cwd, "gate-root");
  const prompted = Promise.withResolvers<void>();
  const approval = Promise.withResolvers<boolean>();
  const handle = makeCommandCtxHandle({
    cwd,
    hasUI: true,
    confirm: () => {
      prompted.resolve();
      return approval.promise;
    },
  });
  await requireCommand(tool, "run").handler("hang gate-root", handle.ctx);
  await waitForRunJobCount(1);
  await requireCommand(tool, "run-after").handler(
    "hang queued approval",
    handle.ctx,
  );
  await writeProjectAgent(cwd, "hang");
  await releaseGate(cwd, "gate-root");
  await prompted.promise;

  expect(getLatestBatchProgressSnapshot()?.pendingCount).toBe(1);

  approval.resolve(false);
  await waitFor(
    () => handle.notices.find((notice) => notice.message === "Cancelled"),
    "declined approval notice",
  );
});

test("/run-after queues behind a drained task awaiting project approval", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd, agentDir } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: gatedScript({ "gate-root": "gate-root" }, "success"),
  });
  await writeUserAgent(agentDir, "second-agent");
  await createGate(cwd, "gate-root");
  const prompted = Promise.withResolvers<void>();
  const approval = Promise.withResolvers<boolean>();
  const handle = makeCommandCtxHandle({
    cwd,
    hasUI: true,
    confirm: () => {
      prompted.resolve();
      return approval.promise;
    },
  });
  await requireCommand(tool, "run").handler("hang gate-root", handle.ctx);
  await waitForRunJobCount(1);
  await requireCommand(tool, "run-after").handler("hang first", handle.ctx);
  await writeProjectAgent(cwd, "hang");
  await releaseGate(cwd, "gate-root");
  await prompted.promise;

  await requireCommand(tool, "run-after").handler(
    "second-agent second",
    handle.ctx,
  );

  expect(listRunJobs()).toEqual([]);
  expect((await queueNotice(tool, cwd)).message).toBe("1. second-agent second");

  approval.resolve(true);
  const launchedAgents = () =>
    sentMessages.flatMap(
      ({ details }) => (details as { agent?: string } | undefined)?.agent ?? [],
    );
  await waitFor(() => launchedAgents().length === 3, "three launches");
  expect(launchedAgents()).toEqual(["hang", "hang", "second-agent"]);
  await waitForRunJobsCleared();
});

test("/run-after drain launch resolves fresh collisions without replacing /run cache", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd, agentDir } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: gatedScript({ "gate-root": "gate-root" }, "success"),
  });
  const projectAgentsDir = await writeProjectAgent(cwd, "proj-cache");
  await createGate(cwd, "gate-root");
  const confirmMessages: string[] = [];
  const handle = makeCommandCtxHandle({
    cwd,
    hasUI: true,
    confirm: async (_title, message) => {
      confirmMessages.push(message);
      return true;
    },
  });
  await requireCommand(tool, "run").handler("hang gate-root", handle.ctx);
  await waitForRunJobCount(1);
  await requireCommand(tool, "run-after").handler(
    "proj-cache queued project",
    handle.ctx,
  );
  await writeUserAgent(agentDir, "proj-cache");
  await writeUserAgent(agentDir, "post-enqueue");
  await releaseGate(cwd, "gate-root");
  await waitForSentMessageCount(sentMessages, 5);
  expect(confirmMessages).toHaveLength(1);
  expect(confirmMessages[0]).toContain(`Source: ${projectAgentsDir}`);
  expect(sentMessages[2]?.customType).toBe("subagent-progress");
  expect(sentMessages[2]?.content).toBe(
    'Using project agent "proj-cache"; user agent with same name also exists.',
  );
  expect(getProgressState(progressRequestId(sentMessages[3]))?.status).toBe(
    "success",
  );
  await waitForRunJobsCleared();
  await requireCommand(tool, "run").handler("post-enqueue direct", handle.ctx);
  expect(handle.notices).toEqual([
    { message: "Queued proj-cache (position 1).", level: "info" },
    { message: "Unknown agent: post-enqueue", level: "error" },
  ]);
});

test("/run-queue lists, trims clear, and handles an agent named clear", async () => {
  const { agentDir, cwd, tool } = await setupHangSession();
  await writeUserAgent(agentDir, "clear");
  const handle = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run").handler("hang root", handle.ctx);
  await waitForRunJobCount(1);
  const rootRequestId = listRunJobs()[0]?.requestId;
  if (!rootRequestId) throw new Error("root requestId missing");
  await requireCommand(tool, "run-after").handler(
    "clear fix build",
    handle.ctx,
  );
  await requireCommand(tool, "run-after").handler("hang", handle.ctx);
  const runQueue = requireCommand(tool, "run-queue");
  await runQueue.handler("", handle.ctx);
  await runQueue.handler("status", handle.ctx);
  await runQueue.handler(" clear ", handle.ctx);
  await runQueue.handler("", handle.ctx);
  await runQueue.handler("clear", handle.ctx);
  await requireCommand(tool, "run-after").handler(
    "hang single task",
    handle.ctx,
  );
  await runQueue.handler("clear", handle.ctx);
  expect(handle.notices).toEqual([
    { message: "Queued clear (position 1).", level: "info" },
    { message: "Queued hang (position 2).", level: "info" },
    { message: "1. clear fix build\n2. hang", level: "info" },
    { message: "1. clear fix build\n2. hang", level: "info" },
    { message: "Cleared 2 queued tasks.", level: "info" },
    { message: "No queued /run-after tasks.", level: "info" },
    { message: "No queued /run-after tasks.", level: "info" },
    { message: "Queued hang (position 1).", level: "info" },
    { message: "Cleared 1 queued task.", level: "info" },
  ]);
  await requireCommand(tool, "cancel-subagent").handler(
    rootRequestId,
    handle.ctx,
  );
  await waitForRunJobsCleared();
});

test("/run-after gates two queued tasks behind two roots and launches one per drain in FIFO order", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd, agentDir } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: gatedScript(
      {
        "root-one": "gate-root-one",
        "root-two": "gate-root-two",
        "gate-a": "gate-a",
        "gate-b": "gate-b",
      },
      "success",
    ),
  });
  await writeUserAgent(agentDir, "first-agent");
  await writeUserAgent(agentDir, "second-agent");
  for (const gate of ["gate-root-one", "gate-root-two", "gate-a", "gate-b"]) {
    await createGate(cwd, gate);
  }
  const handle = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run").handler("hang root-one", handle.ctx);
  await waitForRunJobCount(1);
  await requireCommand(tool, "run-after").handler(
    "first-agent gate-a",
    handle.ctx,
  );
  await requireCommand(tool, "run-after").handler(
    "second-agent gate-b",
    handle.ctx,
  );
  await runTool(tool, { agent: "hang", task: "root-two" }, makeBareCtx(cwd));
  await waitForRunJobCount(2);
  expect(sentMessages).toHaveLength(2);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "1. first-agent gate-a\n2. second-agent gate-b",
  );
  await releaseGate(cwd, "gate-root-one");
  await waitForSentMessageCount(sentMessages, 3);
  expect(listRunJobs()).toHaveLength(1);
  expect(sentMessages).toHaveLength(3);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "1. first-agent gate-a\n2. second-agent gate-b",
  );
  await releaseGate(cwd, "gate-root-two");
  await waitForSentMessageCount(sentMessages, 5);
  expect(
    (sentMessages[4]?.details as { agent?: string } | undefined)?.agent,
  ).toBe("first-agent");
  expect(listRunJobs()).toHaveLength(1);
  expect((await queueNotice(tool, cwd)).message).toBe("1. second-agent gate-b");
  await releaseGate(cwd, "gate-a");
  await waitForSentMessageCount(sentMessages, 7);
  expect(
    (sentMessages[6]?.details as { agent?: string } | undefined)?.agent,
  ).toBe("second-agent");
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );
  await releaseGate(cwd, "gate-b");
  await waitForSentMessageCount(sentMessages, 8);
  await waitForRunJobsCleared();
  expect(handle.notices).toEqual([
    { message: "Queued first-agent (position 1).", level: "info" },
    { message: "Queued second-agent (position 2).", level: "info" },
  ]);
});

test.each([
  {
    name: "non-zero exit",
    outcome: "nonzero" as const,
    queued: ["first-queued", "second-queued"],
    reason: "errored",
    terminalStatus: "error" as const,
  },
  {
    name: "reported failure",
    outcome: "failure" as const,
    queued: ["solo-queued"],
    reason: "errored",
    terminalStatus: "error" as const,
  },
  {
    name: "missing report",
    outcome: "missing" as const,
    queued: ["solo-queued"],
    reason: "errored",
    terminalStatus: "error" as const,
  },
  {
    name: "unfavorable result",
    outcome: "unfavorable" as const,
    queued: ["first-queued", "second-queued"],
    reason: "returned an unfavorable result",
    terminalStatus: "unfavorable" as const,
  },
])("/run-after drops the queue on root $name", async (row) => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd, agentDir } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: gatedScript({ "gate-root": "gate-root" }, row.outcome),
  });
  for (const agentName of row.queued) {
    await writeUserAgent(agentDir, agentName);
  }
  await createGate(cwd, "gate-root");
  const handle = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run").handler("hang gate-root", handle.ctx);
  await waitForRunJobCount(1);
  for (const agentName of row.queued) {
    await requireCommand(tool, "run-after").handler(
      `${agentName} queued task`,
      handle.ctx,
    );
  }
  await releaseGate(cwd, "gate-root");
  const count = row.queued.length;
  const noun = count === 1 ? "task" : "tasks";
  const expectedWarning = `Dropped ${count} queued ${noun} after hang ${row.reason}: ${row.queued.join(", ")}.`;
  await waitFor(
    () => handle.notices.find((notice) => notice.message === expectedWarning),
    "drop warning",
  );
  expect(handle.notices.at(-1)).toEqual({
    message: expectedWarning,
    level: "warning",
  });
  expect(
    handle.notices.filter((notice) => notice.message.startsWith("Dropped")),
  ).toHaveLength(1);
  await waitForSentMessageCount(sentMessages, 2);
  expect(sentMessages).toHaveLength(2);
  expect(getProgressState(progressRequestId(sentMessages[0]))?.status).toBe(
    row.terminalStatus,
  );
  expect(listRunJobs()).toEqual([]);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );
});

test("/run-after drops the queue immediately on an unfavorable root while another root keeps running", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd, agentDir } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: gatedScript(
      { "root-one": "gate-root-one", "root-two": "gate-root-two" },
      "success",
      { outcomes: { "root-one": "unfavorable" } },
    ),
  });
  await writeUserAgent(agentDir, "first-queued");
  await writeUserAgent(agentDir, "second-queued");
  await createGate(cwd, "gate-root-one");
  await createGate(cwd, "gate-root-two");
  const handle = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run").handler("hang root-one", handle.ctx);
  await runTool(tool, { agent: "hang", task: "root-two" }, makeBareCtx(cwd));
  await waitForRunJobCount(2);
  const rootOneRequestId = progressRequestId(sentMessages[0]);
  const rootTwoRequestId = progressRequestId(sentMessages[1]);
  await requireCommand(tool, "run-after").handler(
    "first-queued task one",
    handle.ctx,
  );
  await requireCommand(tool, "run-after").handler(
    "second-queued task two",
    handle.ctx,
  );

  await releaseGate(cwd, "gate-root-one");
  const expectedWarning =
    "Dropped 2 queued tasks after hang returned an unfavorable result: first-queued, second-queued.";
  await waitFor(
    () => handle.notices.find((notice) => notice.message === expectedWarning),
    "unfavorable drop warning",
  );
  expect(getProgressState(rootOneRequestId)?.status).toBe("unfavorable");
  expect(listRunJobs().map((job) => job.requestId)).toEqual([rootTwoRequestId]);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );

  await releaseGate(cwd, "gate-root-two");
  await waitForSentMessageCount(sentMessages, 4);
  await waitForRunJobsCleared();
  await waitForNextTick();
  expect(getProgressState(rootTwoRequestId)?.status).toBe("success");
  expect(sentMessages).toHaveLength(4);
  expect(
    handle.notices.filter((notice) => notice.message.startsWith("Dropped")),
  ).toEqual([{ message: expectedWarning, level: "warning" }]);
});

test("/run-after holds queued tasks after a favorable root then drops when the parallel root returns unfavorable", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd, agentDir } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: gatedScript(
      { "root-one": "gate-root-one", "root-two": "gate-root-two" },
      "success",
      { outcomes: { "root-two": "unfavorable" } },
    ),
  });
  await writeUserAgent(agentDir, "first-queued");
  await writeUserAgent(agentDir, "second-queued");
  await createGate(cwd, "gate-root-one");
  await createGate(cwd, "gate-root-two");
  const handle = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run").handler("hang root-one", handle.ctx);
  await requireCommand(tool, "run").handler("hang root-two", handle.ctx);
  await waitForRunJobCount(2);
  const rootOneRequestId = progressRequestId(sentMessages[0]);
  const rootTwoRequestId = progressRequestId(sentMessages[1]);
  await requireCommand(tool, "run-after").handler(
    "first-queued task one",
    handle.ctx,
  );
  await requireCommand(tool, "run-after").handler(
    "second-queued task two",
    handle.ctx,
  );

  await releaseGate(cwd, "gate-root-one");
  await waitForSentMessageCount(sentMessages, 3);
  expect(getProgressState(rootOneRequestId)?.status).toBe("success");
  expect(listRunJobs().map((job) => job.requestId)).toEqual([rootTwoRequestId]);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "1. first-queued task one\n2. second-queued task two",
  );
  expect(
    handle.notices.filter((notice) => notice.message.startsWith("Dropped")),
  ).toEqual([]);

  await releaseGate(cwd, "gate-root-two");
  const expectedWarning =
    "Dropped 2 queued tasks after hang returned an unfavorable result: first-queued, second-queued.";
  await waitFor(
    () => handle.notices.find((notice) => notice.message === expectedWarning),
    "second-root unfavorable drop warning",
  );
  await waitForSentMessageCount(sentMessages, 4);
  await waitForRunJobsCleared();
  expect(getProgressState(rootTwoRequestId)?.status).toBe("unfavorable");
  expect(sentMessages).toHaveLength(4);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );
});

test("/run-after drops tasks behind a queued review returning unfavorable and launches a later idle task immediately", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd, agentDir } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: gatedScript({ "gate-root": "gate-root" }, "success", {
      outcomes: { "review-task": "unfavorable" },
    }),
  });
  await writeUserAgent(agentDir, "review");
  await writeUserAgent(agentDir, "after-review");
  await createGate(cwd, "gate-root");
  const handle = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run").handler("hang gate-root", handle.ctx);
  await waitForRunJobCount(1);
  await requireCommand(tool, "run-after").handler(
    "review review-task",
    handle.ctx,
  );
  await requireCommand(tool, "run-after").handler(
    "after-review follow-up",
    handle.ctx,
  );

  await releaseGate(cwd, "gate-root");
  const expectedWarning =
    "Dropped 1 queued task after review returned an unfavorable result: after-review.";
  await waitFor(
    () => handle.notices.find((notice) => notice.message === expectedWarning),
    "queued review unfavorable drop warning",
  );
  await waitForSentMessageCount(sentMessages, 4);
  await waitForRunJobsCleared();
  expect(getProgressState(progressRequestId(sentMessages[2]))?.status).toBe(
    "unfavorable",
  );
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );

  await requireCommand(tool, "run-after").handler(
    "hang idle-after-drop",
    handle.ctx,
  );
  await waitForSentMessageCount(sentMessages, 6);
  await waitForRunJobsCleared();
  expect(getProgressState(progressRequestId(sentMessages[4]))?.status).toBe(
    "success",
  );
  expect(
    sentMessages.some(
      (msg) =>
        (msg.details as { agent?: string } | undefined)?.agent ===
        "after-review",
    ),
  ).toBe(false);
  expect(handle.notices).toEqual([
    { message: "Queued review (position 1).", level: "info" },
    { message: "Queued after-review (position 2).", level: "info" },
    { message: expectedWarning, level: "warning" },
  ]);
});

test("/run-after drops the queue when the active root is cancelled", async () => {
  const { cwd, sentMessages, tool } = await setupHangSession();
  const handle = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run").handler("hang root", handle.ctx);
  await waitForRunJobCount(1);
  const rootRequestId = progressRequestId(sentMessages[0]);
  await requireCommand(tool, "run-after").handler("hang queued", handle.ctx);
  await requireCommand(tool, "cancel-subagent").handler(
    rootRequestId,
    handle.ctx,
  );
  await waitForRunJobsCleared();
  await waitFor(
    () => handle.notices.find((notice) => notice.message.startsWith("Dropped")),
    "cancelled drop warning",
  );
  expect(handle.notices).toEqual([
    { message: "Queued hang (position 1).", level: "info" },
    { message: `Cancelled /run job ${rootRequestId}.`, level: undefined },
    {
      message: "Dropped 1 queued task after hang cancelled: hang.",
      level: "warning",
    },
  ]);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );
});

test("/run-after drops the queue when /cancel-subagent all cancels every root", async () => {
  const { cwd, sentMessages, tool } = await setupHangSession();
  const handle = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run").handler("hang root one", handle.ctx);
  await requireCommand(tool, "run").handler("hang root two", handle.ctx);
  await waitForRunJobCount(2);
  await requireCommand(tool, "run-after").handler("hang queued", handle.ctx);
  await requireCommand(tool, "cancel-subagent").handler("all", handle.ctx);
  await waitForRunJobsCleared();
  await waitFor(
    () => handle.notices.find((notice) => notice.message.startsWith("Dropped")),
    "cancelled drop warning",
  );
  const warnings = handle.notices.filter((notice) =>
    notice.message.startsWith("Dropped"),
  );
  expect(warnings).toEqual([
    {
      message: "Dropped 1 queued task after hang cancelled: hang.",
      level: "warning",
    },
  ]);
  expect(handle.notices.map((notice) => notice.message)).toContain(
    "Cancelled 2 /run jobs.",
  );
  expect(sentMessages).toHaveLength(2);
});

test("/run-after drops the queue when a /run host signal aborts before worker launch", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
case "$*" in
  *aborted-root*) printf '%s\\n' ran > aborted-ran.txt ;;
esac
trap 'exit 0' TERM
sleep 10 &
wait $!
`,
  });
  const handle = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run").handler("hang root", handle.ctx);
  await waitForRunJobCount(1);
  const rootRequestId = progressRequestId(sentMessages[0]);
  await requireCommand(tool, "run-after").handler("hang queued", handle.ctx);
  const controller = new AbortController();
  const abortedHandle = makeCommandCtxHandle({
    cwd,
    notices: handle.notices,
    signal: controller.signal,
  });
  await requireCommand(tool, "run").handler(
    "hang aborted-root",
    abortedHandle.ctx,
  );
  expect(sentMessages).toHaveLength(2);
  const abortedRequestId = progressRequestId(sentMessages[1]);
  controller.abort("host stopped");
  await waitFor(
    () => handle.notices.find((notice) => notice.message.startsWith("Dropped")),
    "host abort drop warning",
  );
  expect(handle.notices.at(-1)).toEqual({
    message: "Dropped 1 queued task after hang cancelled: hang.",
    level: "warning",
  });
  expect(getProgressState(abortedRequestId)?.status).toBe("cancelled");
  expect(await Bun.file(path.join(cwd, "aborted-ran.txt")).exists()).toBe(
    false,
  );
  expect(listRunJobs().map((job) => job.requestId)).toEqual([rootRequestId]);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );
  await requireCommand(tool, "cancel-subagent").handler(
    rootRequestId,
    handle.ctx,
  );
  await waitForRunJobsCleared();
});

test.each(["run", "run-after"])(
  "/run-after leaves the queue intact when a /%s host signal is already aborted",
  async (command) => {
    const { cwd, sentMessages, tool } = await setupHangSession();
    const handle = makeCommandCtxHandle({ cwd });
    await requireCommand(tool, "run").handler("hang root", handle.ctx);
    await waitForRunJobCount(1);
    const rootRequestId = progressRequestId(sentMessages[0]);
    await requireCommand(tool, "run-after").handler("hang queued", handle.ctx);
    const preAborted = new AbortController();
    preAborted.abort("already cancelled");
    const abortedHandle = makeCommandCtxHandle({
      cwd,
      notices: handle.notices,
      signal: preAborted.signal,
    });
    await requireCommand(tool, command).handler(
      "hang early",
      abortedHandle.ctx,
    );
    expect(handle.notices).toEqual([
      { message: "Queued hang (position 1).", level: "info" },
      { message: "Cancelled", level: "info" },
    ]);
    expect(sentMessages).toHaveLength(1);
    expect(listRunJobs().map((job) => job.requestId)).toEqual([rootRequestId]);
    expect((await queueNotice(tool, cwd)).message).toBe("1. hang queued");
    await requireCommand(tool, "run-queue").handler("clear", handle.ctx);
    await requireCommand(tool, "cancel-subagent").handler(
      rootRequestId,
      handle.ctx,
    );
    await waitForRunJobsCleared();
  },
);

test("/run-after drain launch reports a removed queued agent and drops remaining tasks", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd, agentDir } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: gatedScript({ "gate-root": "gate-root" }, "success"),
  });
  await writeUserAgent(agentDir, "temp-agent");
  await writeUserAgent(agentDir, "later-agent");
  await createGate(cwd, "gate-root");
  const handle = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run").handler("hang gate-root", handle.ctx);
  await waitForRunJobCount(1);
  const rootRequestId = progressRequestId(sentMessages[0]);
  await requireCommand(tool, "run-after").handler(
    "temp-agent first queued",
    handle.ctx,
  );
  await requireCommand(tool, "run-after").handler(
    "later-agent second queued",
    handle.ctx,
  );
  await rm(path.join(agentDir, "agents", "temp-agent.md"));
  await releaseGate(cwd, "gate-root");
  await waitFor(
    () => handle.notices.find((notice) => notice.message.startsWith("Dropped")),
    "removed-agent drop warning",
  );
  expect(handle.notices).toEqual([
    { message: "Queued temp-agent (position 1).", level: "info" },
    { message: "Queued later-agent (position 2).", level: "info" },
    { message: "Unknown agent: temp-agent", level: "error" },
    {
      message:
        "Dropped 1 queued task after temp-agent failed to launch: later-agent.",
      level: "warning",
    },
  ]);
  expect(sentMessages).toHaveLength(2);
  expect(getProgressState(rootRequestId)?.status).toBe("success");
  expect(listRunJobs()).toEqual([]);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );
});

test("/run-after cleans up a failed drain launch and starts a subsequent idle request immediately", async () => {
  const sentMessages: SendMessageArg[] = [];
  let failedRequestId: string | undefined;
  const { tool, cwd, agentDir } = await setupTest({
    sendMessage: (msg) => {
      const details = msg.details as
        | { agent?: unknown; requestId?: unknown }
        | undefined;
      if (
        msg.customType === "subagent-progress" &&
        details?.agent === "temp-agent"
      ) {
        if (typeof details.requestId !== "string") {
          throw new Error("queued request id missing");
        }
        failedRequestId = details.requestId;
        throw new Error("progress delivery failed");
      }
      sentMessages.push(msg);
    },
    piScript: gatedScript({ "gate-root": "gate-root" }, "success"),
  });
  await writeUserAgent(agentDir, "temp-agent");
  await writeUserAgent(agentDir, "later-agent");
  await createGate(cwd, "gate-root");
  const handle = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run").handler("hang gate-root", handle.ctx);
  await waitForRunJobCount(1);
  const rootRequestId = progressRequestId(sentMessages[0]);
  await requireCommand(tool, "run-after").handler(
    "temp-agent first queued",
    handle.ctx,
  );
  await requireCommand(tool, "run-after").handler(
    "later-agent second queued",
    handle.ctx,
  );
  await releaseGate(cwd, "gate-root");
  await waitFor(
    () => handle.notices.find((notice) => notice.message.startsWith("Dropped")),
    "failed-launch drop warning",
  );

  expect(sentMessages).toHaveLength(2);
  expect(sentMessages[0]?.customType).toBe("subagent-progress");
  expect(sentMessages[1]?.customType).toBe("subagent-result");
  expect(sentMessages[1]?.content).toBe("done");
  expect(getProgressState(rootRequestId)?.status).toBe("success");

  if (failedRequestId === undefined) {
    throw new Error("failed request id missing");
  }
  expect(getProgressState(failedRequestId)?.status).toBe("error");
  expect(getProgressState(failedRequestId)?.errorText).toBe(
    "progress delivery failed",
  );
  expect(queryInstanceUsage(failedRequestId)?.instance.status).toBe("error");
  expect(listRunJobs()).toEqual([]);
  expect(handle.notices).toEqual([
    { message: "Queued temp-agent (position 1).", level: "info" },
    { message: "Queued later-agent (position 2).", level: "info" },
    { message: "progress delivery failed", level: "error" },
    {
      message:
        "Dropped 1 queued task after temp-agent failed to launch: later-agent.",
      level: "warning",
    },
  ]);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );

  await requireCommand(tool, "run-after").handler("hang retry", handle.ctx);
  expect(handle.notices).toHaveLength(4);
  expect(sentMessages).toHaveLength(3);
  expect(sentMessages[2]?.customType).toBe("subagent-progress");
  const retryRequestId = progressRequestId(sentMessages[2]);
  expect(retryRequestId).not.toBe(rootRequestId);
  await waitForSentMessageCount(sentMessages, 4);
  await waitForRunJobsCleared();
  expect(getProgressState(retryRequestId)?.status).toBe("success");
  expect(sentMessages[3]?.customType).toBe("subagent-result");
  expect(listRunJobs()).toEqual([]);
});

test("/run-after drops the queue when a /run launch fails before worker handoff", async () => {
  const sentMessages: SendMessageArg[] = [];
  let failedRequestId: string | undefined;
  const { tool, cwd, agentDir } = await setupTest({
    sendMessage: (msg) => {
      const details = msg.details as
        | { agent?: unknown; requestId?: unknown }
        | undefined;
      if (
        msg.customType === "subagent-progress" &&
        details?.agent === "fail-agent"
      ) {
        if (typeof details.requestId !== "string") {
          throw new Error("failed request id missing");
        }
        failedRequestId = details.requestId;
        throw new Error("progress delivery failed");
      }
      sentMessages.push(msg);
    },
    piScript: gatedScript({ "gate-root": "gate-root" }, "success"),
  });
  await writeUserAgent(agentDir, "fail-agent");
  await writeUserAgent(agentDir, "later-agent");
  await createGate(cwd, "gate-root");
  const handle = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run").handler("hang gate-root", handle.ctx);
  await waitForRunJobCount(1);
  const rootRequestId = progressRequestId(sentMessages[0]);
  await requireCommand(tool, "run-after").handler(
    "later-agent queued",
    handle.ctx,
  );
  await expect(
    requireCommand(tool, "run").handler("fail-agent direct", handle.ctx),
  ).rejects.toThrow("progress delivery failed");
  if (failedRequestId === undefined) {
    throw new Error("failed request id missing");
  }
  expect(handle.notices).toEqual([
    { message: "Queued later-agent (position 1).", level: "info" },
    {
      message: "Dropped 1 queued task after fail-agent errored: later-agent.",
      level: "warning",
    },
  ]);
  expect(getProgressState(failedRequestId)?.status).toBe("error");
  expect(getProgressState(failedRequestId)?.errorText).toBe(
    "progress delivery failed",
  );
  expect(listRunJobs().map((job) => job.requestId)).toEqual([rootRequestId]);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );
  await releaseGate(cwd, "gate-root");
  await waitForSentMessageCount(sentMessages, 2);
  await waitForRunJobsCleared();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(sentMessages).toHaveLength(2);
  expect(sentMessages[1]?.customType).toBe("subagent-result");
  expect(sentMessages[1]?.content).toBe("done");
  expect(getProgressState(rootRequestId)?.status).toBe("success");
  expect(handle.notices).toHaveLength(2);
});

test("/run-after drain launch does not pass either turn's host signal and uses live parent defaults", async () => {
  let thinkingLevel = "off";
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd, agentDir } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    thinkingLevel: () => thinkingLevel,
    piScript: gatedScript({ "gate-root": "gate-root" }, "success", {
      captureArgs: true,
    }),
  });
  await writeUserAgent(agentDir, "live-agent");
  await createGate(cwd, "gate-root");
  const rootController = new AbortController();
  const rootHandle = makeCommandCtxHandle({
    cwd,
    signal: rootController.signal,
  });
  await requireCommand(tool, "run").handler("hang gate-root", rootHandle.ctx);
  await waitForRunJobCount(1);
  const enqueueController = new AbortController();
  const enqueueHandle = makeCommandCtxHandle({
    cwd,
    signal: enqueueController.signal,
    model: { provider: "old-provider", id: "old-model" },
  });
  await requireCommand(tool, "run-after").handler(
    "live-agent queued-live",
    enqueueHandle.ctx,
  );
  enqueueController.abort("enqueue turn done");
  thinkingLevel = "high";
  enqueueHandle.setModel({ provider: "launch-provider", id: "launch-model" });
  await releaseGate(cwd, "gate-root");
  await waitForSentMessageCount(sentMessages, 2);
  rootController.abort("drain turn done");
  await waitForSentMessageCount(sentMessages, 4);
  const args = await readCapturedArgs(cwd);
  expect(flagValues(args, "--thinking")).toEqual(["high"]);
  expect(flagValues(args, "--provider")).toEqual(["launch-provider"]);
  expect(flagValues(args, "--model")).toEqual(["launch-model"]);
  expect(getProgressState(progressRequestId(sentMessages[2]))?.status).toBe(
    "success",
  );
  expect(enqueueHandle.notices).toEqual([
    { message: "Queued live-agent (position 1).", level: "info" },
  ]);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );
  await waitForRunJobsCleared();
});

test("/run-after drain-launched task cancels normally through /cancel-subagent", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: gatedScript(
      { "gate-root": "gate-root", "gate-queued": "gate-queued" },
      "success",
    ),
  });
  await createGate(cwd, "gate-root");
  await createGate(cwd, "gate-queued");
  const handle = makeCommandCtxHandle({ cwd });
  await requireCommand(tool, "run").handler("hang gate-root", handle.ctx);
  await waitForRunJobCount(1);
  await requireCommand(tool, "run-after").handler(
    "hang gate-queued",
    handle.ctx,
  );
  await releaseGate(cwd, "gate-root");
  await waitForSentMessageCount(sentMessages, 3);
  const queuedRequestId = progressRequestId(sentMessages[2]);
  await requireCommand(tool, "cancel-subagent").handler(
    queuedRequestId,
    handle.ctx,
  );
  await waitForRunJobsCleared();
  expect(getProgressState(queuedRequestId)?.status).toBe("cancelled");
  expect(handle.notices.map((notice) => notice.message)).toEqual([
    "Queued hang (position 1).",
    `Cancelled /run job ${queuedRequestId}.`,
  ]);
  expect(sentMessages).toHaveLength(3);
});

test("/run-after session_shutdown clears the queue and later completion is silent", async () => {
  const { cwd, sentMessages, tool } = await setupHangSession();
  const controller = new AbortController();
  const handle = makeCommandCtxHandle({ cwd, signal: controller.signal });
  await requireCommand(tool, "run").handler("hang root", handle.ctx);
  await waitForRunJobCount(1);
  const rootRequestId = progressRequestId(sentMessages[0]);
  await requireCommand(tool, "run-after").handler("hang queued", handle.ctx);
  await emitSessionShutdown(tool);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "No queued /run-after tasks.",
  );
  expect(listRunJobs()).toHaveLength(1);
  expect(getProgressState(rootRequestId)?.status).toBe("running");
  expect(handle.notices).toEqual([
    { message: "Queued hang (position 1).", level: "info" },
  ]);
  controller.abort("session ended");
  await waitForRunJobsCleared();
  expect(handle.notices).toEqual([
    { message: "Queued hang (position 1).", level: "info" },
  ]);
  expect(sentMessages).toHaveLength(1);
});

test("/run-after drain launching a queued task still writes the batch bell on TTY", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
    piScript: `#!/bin/sh
case "$*" in
  *queued-bell*)
    trap 'exit 0' TERM
    sleep 10 &
    wait $!
    exit 0
    ;;
esac
read -r _ < gate-root
${emitDoneWithComplete()}
${emitAgentEnd()}
exit 0
`,
  });
  await createGate(cwd, "gate-root");
  const handle = makeCommandCtxHandle({ cwd });
  const bells = await captureStdout(true, async (writes) => {
    await requireCommand(tool, "run").handler("hang gate-root", handle.ctx);
    await waitForRunJobCount(1);
    await requireCommand(tool, "run-after").handler(
      "hang queued-bell",
      handle.ctx,
    );
    await releaseGate(cwd, "gate-root");
    await waitForSentMessageCount(sentMessages, 3);
    const queuedJob = listRunJobs()[0];
    if (!queuedJob) throw new Error("queued job missing");
    await requireCommand(tool, "cancel-subagent").handler(
      queuedJob.requestId,
      handle.ctx,
    );
    await waitForRunJobsCleared();
    return writes.filter((write) => write === "\x07").length;
  });
  expect(bells).toBe(1);
});

test("/run-after appends at tail when registry is empty but queue is pending", async () => {
  const sentMessages: SendMessageArg[] = [];
  const { tool, cwd } = await setupTest({
    sendMessage: (msg) => sentMessages.push(msg),
  });
  const handle = makeCommandCtxHandle({ cwd });
  appendQueuedTask({
    agentName: "held",
    task: "held task",
    launch: async () => ({ kind: "started" }),
  });
  await requireCommand(tool, "run-after").handler("hang tail task", handle.ctx);
  expect(handle.notices).toEqual([
    { message: "Queued hang (position 2).", level: "info" },
  ]);
  expect((await queueNotice(tool, cwd)).message).toBe(
    "1. held held task\n2. hang tail task",
  );
  expect(listRunJobs()).toEqual([]);
  expect(sentMessages).toEqual([]);
});

test("/run-after and /run-queue expose argument completions", async () => {
  const { tool, cwd } = await setupTest();
  await emitSessionStart(tool, cwd);
  const runCompletions = await requireCommand(
    tool,
    "run",
  ).getArgumentCompletions?.("ha");
  const runAfterCompletions = await requireCommand(
    tool,
    "run-after",
  ).getArgumentCompletions?.("ha");
  expect(runAfterCompletions).toEqual(runCompletions);
  expect(runAfterCompletions).toEqual([{ value: "hang", label: "hang" }]);
  const queueCompletions = requireCommand(
    tool,
    "run-queue",
  ).getArgumentCompletions;
  for (const prefix of ["", "c", "cl", "cle", "clea", "clear"]) {
    expect(await queueCompletions?.(prefix)).toEqual([
      { value: "clear", label: "clear" },
    ]);
  }
  for (const prefix of ["x", "ear", "clears", "clear ", "CLEAR"]) {
    expect(await queueCompletions?.(prefix)).toEqual([]);
  }
});
