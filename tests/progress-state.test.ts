import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
import {
  appendQueuedTask,
  clearQueuedTasks,
  type QueueLaunchResult,
  resetRunQueue,
} from "../src/orchestration/run-queue.js";
import { extractProgressFromDetails } from "../src/progress/details-progress.js";
import {
  cancelProgressState,
  clearProgressState,
  failProgressState,
  makeTaskPreview,
  patchProgressState,
  resetProgressStore,
} from "../src/progress/progress.js";
import {
  createProgressState,
  finalizeProgressState,
  getAllProgressStates,
  getLatestBatchProgressSnapshot,
  getLatestBatchProgressStates,
  getProgressState,
  hasProgressResultPosted,
  markProgressResultPosted,
} from "../src/progress/progress-state.js";
import { isToolCallPart } from "../src/shared/message-utils.js";
import type { SubagentDetails } from "../src/shared/types.js";
import {
  CANONICAL_SUMMARY_FIXTURES,
  makeSingleResult,
  makeSubagentDetails,
  settleRoot,
  waitForNextTick,
} from "./fixtures.js";

test("extractProgressFromDetails returns empty state for non-array results", () => {
  const details = { results: "not an array" } as unknown as SubagentDetails;
  expect(extractProgressFromDetails(details, new Set())).toEqual({
    newToolCallIds: [],
  });
});

test("extractProgressFromDetails counts a repeated derived tool call once", () => {
  const details = makeSubagentDetails([
    makeSingleResult({
      progress: {
        toolCalls: [
          { id: "tc-1", preview: "bash: echo" },
          { id: "tc-1", preview: "bash: echo again" },
        ],
      },
    }),
  ]);
  const result = extractProgressFromDetails(details, new Set());
  expect(result.newToolCallIds).toEqual(["tc-1"]);
});

describe("isToolCallPart", () => {
  const part = { type: "toolCall", id: "tool-1", name: "bash" };

  test.each([
    ["null", null],
    ["undefined", undefined],
    ["a string", "not an object"],
    ["a number", 123],
    ["an array", [1, 2, 3]],
    ["an empty object", {}],
    ["a missing id", { type: "toolCall", name: "bash" }],
    ["a missing name", { type: "toolCall", id: "tool-1" }],
    ["a non-string id", { ...part, id: 123 }],
    ["a non-string name", { ...part, name: 123 }],
    ["another type", { ...part, type: "text" }],
  ])("rejects %s", (_name, value) => {
    expect(isToolCallPart(value)).toBe(false);
  });

  test.each([
    ["arguments", { ...part, arguments: { command: "ls" } }],
    ["no arguments", part],
    ["empty arguments", { ...part, arguments: {} }],
  ])("accepts a tool call with %s", (_name, value) => {
    expect(isToolCallPart(value)).toBe(true);
  });
});

test("createProgressState initializes defaults", () => {
  const before = Date.now();
  createProgressState("req-1", "my-agent", "do the thing");
  const state = getProgressState("req-1");
  expect(state).toBeDefined();
  expect(state?.requestId).toBe("req-1");
  expect(state?.agent).toBe("my-agent");
  expect(state?.taskPreview).toBe("do the thing");
  expect(state?.status).toBe("running");
  expect(state?.startTime).toBeGreaterThanOrEqual(before);
  expect(state?.toolCount).toBe(0);
  expect(state?.lastToolPreview).toBeUndefined();
  expect(state?.modelDisplay).toBeUndefined();
  expect(state?.finalOutput).toBeUndefined();
  expect(state?.errorText).toBeUndefined();
});

test("empty or undefined modelDisplay leaves footer data absent", () => {
  createProgressState("req-1", "agent-a", "task a");
  patchProgressState("req-1", { modelDisplay: "" });
  expect(getProgressState("req-1")?.modelDisplay).toBeUndefined();
  patchProgressState("req-1", { modelDisplay: "claude-3-5-sonnet" });
  expect(getProgressState("req-1")?.modelDisplay).toBe("claude-3-5-sonnet");
  patchProgressState("req-1", { modelDisplay: undefined });
  expect(getProgressState("req-1")?.modelDisplay).toBeUndefined();
  patchProgressState("req-1", { modelDisplay: "gemini-1.5-pro" });
  expect(getProgressState("req-1")?.modelDisplay).toBe("gemini-1.5-pro");
  patchProgressState("req-1", { modelDisplay: "" });
  expect(getProgressState("req-1")?.modelDisplay).toBeUndefined();
});

test("patchProgressState merges fields without replacing unpatched fields", () => {
  createProgressState("req-1", "agent-a", "task a");
  patchProgressState("req-1", { toolCount: 3, lastToolPreview: "bash: ls" });
  const state = getProgressState("req-1");
  expect(state?.toolCount).toBe(3);
  expect(state?.lastToolPreview).toBe("bash: ls");
  expect(state?.agent).toBe("agent-a");
  expect(state?.status).toBe("running");
});

test("patchProgressState ignores an unknown request id", () => {
  patchProgressState("nonexistent", { toolCount: 3 });
  expect(getProgressState("nonexistent")).toBeUndefined();
});

test("finalizeProgressState sets success status and semantic final output", () => {
  createProgressState("req-1", "agent-a", "task a");
  finalizeProgressState("req-1", "all done");
  const state = getProgressState("req-1");
  expect(state?.status).toBe("success");
  expect(state?.finalOutput).toBe("all done");
  expect(state?.errorText).toBeUndefined();
});

for (const fixture of CANONICAL_SUMMARY_FIXTURES) {
  test(`progress final output matches canonical summary for ${fixture.name}`, () => {
    createProgressState("req-fixture", "agent-fixture", "task fixture");
    finalizeProgressState("req-fixture", fixture.finalOutput, fixture.outcome);
    expect(getProgressState("req-fixture")?.finalOutput).toBe(
      fixture.expectedProgress,
    );
  });
}

test("terminal failure normalizes status prefixes and status-only text", () => {
  createProgressState("req-1", "agent-a", "task a");
  failProgressState("req-1", "FAILURE: child failed");
  expect(getProgressState("req-1")?.errorText).toBe("child failed");
  createProgressState("req-2", "agent-b", "task b");
  failProgressState("req-2", "FAILURE: FAILURE");
  expect(getProgressState("req-2")?.errorText).toBe("task failed");
  createProgressState("req-3", "agent-c", "task c");
  failProgressState("req-3", "Error: ERROR");
  expect(getProgressState("req-3")?.errorText).toBe("task failed");
  createProgressState("req-4", "agent-d", "task d");
  failProgressState("req-4", "FAILURE: Error: permission denied");
  expect(getProgressState("req-4")?.errorText).toBe("permission denied");
});

test("failProgressState truncates long error text", () => {
  createProgressState("req-1", "agent-a", "task a");
  failProgressState("req-1", `migration failed ${"e".repeat(600)}`);
  const state = getProgressState("req-1");
  expect(state?.errorText).toStartWith("migration failed ");
  expect(state?.errorText).toEndWith("…");
});

test("progress error omits long unstructured blobs", () => {
  createProgressState("req-1", "agent-a", "task a");
  const blob = Array.from(
    { length: 60 },
    (_, index) => `at Object.fn (/tmp/noisy-${index}.js:1:1)`,
  ).join("\n");
  failProgressState("req-1", blob);
  const state = getProgressState("req-1");
  expect(state?.errorText).toBe("Large unstructured error output omitted.");
  expect(state?.errorText).not.toContain("noisy-1");
});

test("progress error chooses status error check then semantic line", () => {
  createProgressState("req-1", "agent-a", "task a");
  failProgressState(
    "req-1",
    "debug: noisy\nCheck: bun test failed\nmeaningful fallback line",
  );
  expect(getProgressState("req-1")?.errorText).toBe("bun test failed");
  createProgressState("req-2", "agent-b", "task b");
  failProgressState("req-2", "debug: noisy\nmeaningful fallback line");
  expect(getProgressState("req-2")?.errorText).toBe("meaningful fallback line");
});

test.each([
  { kind: "a quoted JSON field", noise: '"message": "boom happened"' },
  { kind: "a raw log", noise: "raw log: noisy output" },
  { kind: "a bare agent status", noise: "Agent scout: failed" },
  { kind: "a file position", noise: "main.ts:10:5 unexpected token" },
  { kind: "a single-word", noise: "exploded" },
  { kind: "a letterless", noise: "--- 12 34 ---" },
])("progress error skips $kind line before a semantic line", ({ noise }) => {
  createProgressState("req-1", "agent-a", "task a");
  failProgressState("req-1", `${noise}\nmeaningful fallback line`);
  expect(getProgressState("req-1")?.errorText).toBe("meaningful fallback line");
});

test("failProgressState sets error status and error text", () => {
  createProgressState("req-1", "agent-a", "task a");
  failProgressState("req-1", "something exploded");
  const state = getProgressState("req-1");
  expect(state?.status).toBe("error");
  expect(state?.errorText).toBe("something exploded");
  expect(state?.finalOutput).toBeUndefined();
});

test("cancelProgressState sets cancelled status with unprefixed reason", () => {
  createProgressState("req-1", "agent-a", "task a");
  cancelProgressState("req-1", "Status: user aborted");
  const state = getProgressState("req-1");
  expect(state?.status).toBe("cancelled");
  expect(state?.errorText).toBe("user aborted");
});

test("cancelProgressState with no reason leaves errorText undefined", () => {
  createProgressState("req-1", "agent-a", "task a");
  cancelProgressState("req-1");
  const state = getProgressState("req-1");
  expect(state?.status).toBe("cancelled");
  expect(state?.errorText).toBeUndefined();
});

test("terminal helper no-ops for missing state", () => {
  expect(() => finalizeProgressState("req-1", "all done")).not.toThrow();
  expect(getProgressState("req-1")).toBeUndefined();
});

test("terminal helpers preserve existing duration", () => {
  jest.setSystemTime(1000);
  createProgressState("req-1", "agent-a", "task a");
  patchProgressState("req-1", { durationMs: 123 });
  jest.setSystemTime(9000);
  cancelProgressState("req-1", "user aborted");
  const state = getProgressState("req-1");
  expect(state?.durationMs).toBe(123);
  expect(state?.status).toBe("cancelled");
});

test("clearProgressState removes state", () => {
  createProgressState("req-1", "agent-a", "task a");
  clearProgressState("req-1");
  expect(getProgressState("req-1")).toBeUndefined();
});

test("clearProgressState is a no-op for unknown id", () => {
  expect(() => clearProgressState("nonexistent")).not.toThrow();
});

describe("progress result posting flags", () => {
  test("posted flag is independent of stored progress state", () => {
    markProgressResultPosted("posted-orphan");
    expect(hasProgressResultPosted("posted-orphan")).toBe(true);
    expect(getProgressState("posted-orphan")).toBeUndefined();
    clearProgressState("posted-orphan");
    expect(hasProgressResultPosted("posted-orphan")).toBe(false);
  });

  test("hasProgressResultPosted reports false for never-posted ids", () => {
    createProgressState("posted-unknown", "agent-a", "task a");
    expect(hasProgressResultPosted("posted-unknown")).toBe(false);
    clearProgressState("posted-unknown");
  });

  test("resetProgressStore clears posted flags", () => {
    createProgressState("posted-reset-1", "agent-a", "task a");
    createProgressState("posted-reset-2", "agent-b", "task b");
    markProgressResultPosted("posted-reset-1");
    markProgressResultPosted("posted-reset-2");
    resetProgressStore();
    expect(hasProgressResultPosted("posted-reset-1")).toBe(false);
    expect(hasProgressResultPosted("posted-reset-2")).toBe(false);
    expect(getProgressState("posted-reset-1")).toBeUndefined();
  });
});

test.each([
  {
    name: "makeTaskPreview returns full text when within bound",
    text: "short task",
    expected: "short task",
  },
  {
    name: "makeTaskPreview labels empty task as agent default",
    text: "",
    expected: "(agent default)",
  },
  {
    name: "makeTaskPreview collapses whitespace",
    text: "line one\nline two",
    expected: "line one line two",
  },
  {
    name: "makeTaskPreview keeps long text whole",
    text: "a".repeat(100),
    expected: "a".repeat(100),
  },
])("$name", (row) => {
  expect(makeTaskPreview(row.text)).toBe(row.expected);
});

test("multiple independent request ids are isolated", () => {
  createProgressState("req-1", "agent-a", "task a");
  createProgressState("req-2", "agent-b", "task b");
  finalizeProgressState("req-1", "output a");
  const s1 = getProgressState("req-1");
  const s2 = getProgressState("req-2");
  expect(s1?.status).toBe("success");
  expect(s2?.status).toBe("running");
  expect(s2?.agent).toBe("agent-b");
});

test("extractProgressFromDetails returns empty result for details with no messages", () => {
  const details = makeDetails([]);
  const seen = new Set<string>();
  const result = extractProgressFromDetails(details, seen);
  expect(result.newToolCallIds).toEqual([]);
});

test("extractProgressFromDetails prefers derived progress over legacy messages", () => {
  const details = makeDetails([
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "raw-1",
          name: "bash",
          arguments: { command: "secret-token" },
        },
      ],
    },
  ]);
  const firstResult = details.results[0];
  if (!firstResult) throw new Error("missing result");
  firstResult.progress = {
    toolCalls: [{ id: "safe-1", preview: "bash" }],
  };
  const seen = new Set<string>();
  const result = extractProgressFromDetails(details, seen);
  expect(result.newToolCallIds).toEqual(["safe-1"]);
  expect(seen.has("raw-1")).toBe(false);
});

test("extractProgressFromDetails skips already-seen tool call ids", () => {
  const details = makeDetails([
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc-1",
          name: "bash",
          arguments: { command: "ls" },
        },
        {
          type: "toolCall",
          id: "tc-2",
          name: "read",
          arguments: { path: "/tmp/foo" },
        },
      ],
    },
  ]);
  const seen = new Set(["tc-1"]);
  const result = extractProgressFromDetails(details, seen);
  expect(result.newToolCallIds).toEqual(["tc-2"]);
});

test("extractProgressFromDetails mutates seen ids and reports count delta", () => {
  const details = makeDetails([
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "tc-1", name: "bash", arguments: {} },
        { type: "toolCall", id: "tc-1", name: "bash", arguments: {} },
        { type: "toolCall", id: "tc-2", name: "read", arguments: {} },
      ],
    },
  ]);
  const seen = new Set<string>();
  const result = extractProgressFromDetails(details, seen);
  expect(result.newToolCallIds).toEqual(["tc-1", "tc-2"]);
  expect([...seen].sort()).toEqual(["tc-1", "tc-2"]);
});

test("extractProgressFromDetails handles malformed and nested message data safely", () => {
  const details = {
    mode: "single",
    agentScope: "both",
    projectAgentsDir: null,
    results: [
      { messages: null },
      { messages: "not an array" },
      { messages: [{ role: "assistant", content: null }] },
      {
        messages: [
          {
            role: "assistant",
            content: [
              null,
              { type: "toolCall", id: 42, name: "bad" },
              {
                type: "toolCall",
                id: "tc-nested",
                name: "outer",
                arguments: { nested: { path: "/tmp/x" } },
              },
            ],
          },
        ],
      },
    ],
  } as unknown as SubagentDetails;
  const seen = new Set<string>();
  const result = extractProgressFromDetails(details, seen);
  expect(result.newToolCallIds).toEqual(["tc-nested"]);
});

test.each(["", "   ", 42])(
  "extractProgressFromDetails ignores activityText %p while counting tool calls",
  (activityText) => {
    const firstResult = makeSingleResult();
    const details = makeSubagentDetails([firstResult]);
    firstResult.progress = {
      toolCalls: [
        { id: "tc-1", preview: "bash: ls" },
        { id: "tc-2", preview: "read: /tmp/file" },
      ],
      activityText: activityText as string,
      lastToolPreview: "read: /tmp/file",
    };
    const result = extractProgressFromDetails(details, new Set<string>());
    expect(result.activityText).toBeUndefined();
    expect(result.newToolCallIds).toEqual(["tc-1", "tc-2"]);
  },
);

test.each([
  {
    name: "extractProgressFromDetails normalizes nested activity whitespace",
    activityText: "Reading file.ts\n\twith tabs",
    expected: "Reading file.ts with tabs",
  },
  {
    name: "extractProgressFromDetails keeps sensitive activity text unchanged",
    activityText: "Reading secret-token.yaml",
    expected: "Reading secret-token.yaml",
  },
])("$name", (row) => {
  const firstResult = makeSingleResult();
  const details = makeSubagentDetails([firstResult]);
  firstResult.progress = {
    toolCalls: [],
    activityText: row.activityText,
  };
  const seen = new Set<string>();
  const result = extractProgressFromDetails(details, seen);
  expect(result.activityText).toBe(row.expected);
});

test("getAllProgressStates returns empty array for empty store", () => {
  expect(getAllProgressStates()).toEqual([]);
});

test.each([
  {
    status: "success",
    settle: () => finalizeProgressState("req-1", "done"),
  },
  {
    status: "error",
    settle: () => failProgressState("req-1", "child failed"),
  },
  {
    status: "cancelled",
    settle: () => cancelProgressState("req-1", "user aborted"),
  },
])(
  "terminal $status keeps modelDisplay and clears transient tool fields",
  ({ status, settle }) => {
    createProgressState("req-1", "agent-a", "task a");
    patchProgressState("req-1", {
      activeToolActivity: {
        toolName: "subagent",
        inputSummary: "subagent: build",
        child: { toolName: "bash", inputSummary: "bash: ls" },
      },
      lastToolPreview: "subagent: build - bash: ls",
      modelDisplay: "claude-3-5-sonnet",
      toolCount: 2,
    });
    settle();
    const state = getProgressState("req-1");
    expect(state?.status).toBe(status);
    expect(state?.modelDisplay).toBe("claude-3-5-sonnet");
    expect(state?.activeToolActivity).toBeUndefined();
    expect(state?.lastToolPreview).toBeUndefined();
  },
);

describe("latest batch tracking", () => {
  test.each([
    {
      name: "the clock advances",
      startTimes: { a: 1000, b: 2000, c: 3000 },
      ascending: ["join-a", "join-b", "join-c"],
    },
    {
      name: "the clock steps back between launches",
      startTimes: { a: 2000, b: 1000, c: 3000 },
      ascending: ["join-b", "join-a", "join-c"],
    },
  ])(
    "jobs starting while another runs join the latest batch in ascending order when $name",
    ({ startTimes, ascending }) => {
      jest.setSystemTime(startTimes.a);
      createProgressState("join-a", "agent-a", "task a");
      jest.setSystemTime(startTimes.b);
      createProgressState("join-b", "agent-b", "task b");
      jest.setSystemTime(startTimes.c);
      createProgressState("join-c", "agent-c", "task c");

      expect(getLatestBatchProgressStates().map((s) => s.requestId)).toEqual([
        ...ascending,
      ]);
      expect(getAllProgressStates().map((s) => s.requestId)).toEqual(
        ascending.toReversed(),
      );
    },
  );

  test("a job joins the latest batch while only its oldest root still runs", () => {
    jest.setSystemTime(1000);
    createProgressState("held-oldest", "agent-a", "task a");
    jest.setSystemTime(2000);
    createProgressState("held-settled", "agent-b", "task b");
    finalizeProgressState("held-settled", "done");
    jest.setSystemTime(3000);
    createProgressState("held-join", "agent-c", "task c");

    expect(
      getLatestBatchProgressStates().map((state) => state.requestId),
    ).toEqual(["held-oldest", "held-settled", "held-join"]);
  });

  test("slow approval keeps the batch through the next root launch", async () => {
    const approval = Promise.withResolvers<void>();
    jest.setSystemTime(1000);
    createProgressState("approval-old", "agent-a", "task a");
    jest.setSystemTime(1500);
    finalizeProgressState("approval-old", "done");
    appendQueuedTask({
      agentName: "agent-b",
      task: "task b",
      launch: async () => {
        await approval.promise;
        jest.setSystemTime(2000);
        createProgressState("approval-new", "agent-b", "task b");
        return { kind: "started" };
      },
    });
    settleRoot("success");
    await waitForNextTick();

    expect(getLatestBatchProgressSnapshot()).toMatchObject({
      pendingCount: 1,
      endedAt: undefined,
    });

    approval.resolve();
    await waitForNextTick();

    expect(
      getLatestBatchProgressStates().map((state) => state.requestId),
    ).toEqual(["approval-old", "approval-new"]);
    expect(getLatestBatchProgressSnapshot()).toMatchObject({
      pendingCount: 0,
    });
  });

  test("queued root creation excludes the active launch from pending count", async () => {
    const created = Promise.withResolvers<void>();
    jest.setSystemTime(1000);
    createProgressState("pending-old", "agent-a", "task a");
    finalizeProgressState("pending-old", "done");
    let atCreation: ReturnType<typeof getLatestBatchProgressSnapshot>;
    appendQueuedTask({
      agentName: "agent-b",
      task: "task b",
      launch: async (onRootCreated) => {
        onRootCreated();
        jest.setSystemTime(2000);
        createProgressState("pending-new", "agent-b", "task b");
        atCreation = getLatestBatchProgressSnapshot();
        created.resolve();
        return { kind: "started" };
      },
    });
    settleRoot("success");
    await created.promise;

    expect(atCreation).toMatchObject({
      pendingCount: 0,
    });
    expect(atCreation?.states.map((state) => state.requestId)).toEqual([
      "pending-old",
      "pending-new",
    ]);
    await waitForNextTick();
    expect(getLatestBatchProgressSnapshot()).toMatchObject({
      pendingCount: 0,
    });
  });

  test("waiting tasks hold the batch and clearing them allows the next idle batch", () => {
    jest.setSystemTime(1000);
    createProgressState("waiting-old", "agent-a", "task a");
    jest.setSystemTime(1500);
    finalizeProgressState("waiting-old", "done");
    appendQueuedTask({
      agentName: "agent-b",
      task: "task b",
      launch: async () => ({ kind: "started" }),
    });

    jest.setSystemTime(2000);
    createProgressState("waiting-join", "agent-b", "task b");
    jest.setSystemTime(2500);
    finalizeProgressState("waiting-join", "done");
    expect(getLatestBatchProgressSnapshot()).toMatchObject({
      openedAt: 1000,
      pendingCount: 1,
      endedAt: undefined,
    });
    expect(
      getLatestBatchProgressStates().map((state) => state.requestId),
    ).toEqual(["waiting-old", "waiting-join"]);

    clearQueuedTasks();
    expect(getLatestBatchProgressSnapshot()).toMatchObject({
      pendingCount: 0,
      endedAt: 2500,
      droppedCount: 0,
    });

    jest.setSystemTime(3000);
    createProgressState("waiting-next", "agent-c", "task c");
    expect(
      getLatestBatchProgressStates().map((state) => state.requestId),
    ).toEqual(["waiting-next"]);
    expect(getLatestBatchProgressSnapshot()).toMatchObject({
      openedAt: 3000,
      droppedCount: 0,
    });
  });

  test("holds the batch open until a launch settles after its root ends", async () => {
    const release = Promise.withResolvers<void>();
    const reported = Promise.withResolvers<void>();
    jest.setSystemTime(1000);
    createProgressState("aborted-old", "agent-a", "task a");
    finalizeProgressState("aborted-old", "done");
    appendQueuedTask({
      agentName: "agent-b",
      task: "task b",
      launch: async (onRootCreated) => {
        onRootCreated();
        createProgressState("aborted-new", "agent-b", "task b");
        cancelProgressState("aborted-new", "aborted");
        await release.promise;
        return { kind: "cancelled" };
      },
    });
    settleRoot("success", () => reported.resolve());
    await waitForNextTick();

    expect(getLatestBatchProgressSnapshot()).toMatchObject({
      pendingCount: 0,
      endedAt: undefined,
    });

    jest.setSystemTime(2000);
    release.resolve();
    await reported.promise;
    expect(getLatestBatchProgressSnapshot()?.endedAt).toBe(2000);
  });

  test.each([
    {
      name: "the first launched root settles last",
      settle: () => {
        jest.setSystemTime(3000);
        finalizeProgressState("end-late", "done");
        jest.setSystemTime(5000);
        finalizeProgressState("end-first", "done");
      },
    },
    {
      name: "a queue drop follows every settlement",
      settle: () => {
        jest.setSystemTime(3000);
        finalizeProgressState("end-first", "done");
        failProgressState("end-late", "boom");
        appendQueuedTask({
          agentName: "agent-c",
          task: "task c",
          launch: async () => ({ kind: "started" }),
        });
        jest.setSystemTime(5000);
        settleRoot("error");
      },
    },
  ])("ends the batch at its latest event when $name", ({ settle }) => {
    jest.setSystemTime(1000);
    createProgressState("end-first", "agent-a", "task a");
    jest.setSystemTime(2000);
    createProgressState("end-late", "agent-b", "task b");
    settle();

    expect(getLatestBatchProgressSnapshot()?.endedAt).toBe(5000);
  });

  test("failed launch settles the batch and does not leak drops into the next batch", async () => {
    const launch = Promise.withResolvers<QueueLaunchResult>();
    const warned = Promise.withResolvers<void>();
    jest.setSystemTime(1000);
    createProgressState("failed-old", "agent-a", "task a");
    jest.setSystemTime(1500);
    finalizeProgressState("failed-old", "done");
    appendQueuedTask({
      agentName: "agent-b",
      task: "task b",
      launch: () => launch.promise,
    });
    appendQueuedTask({
      agentName: "agent-c",
      task: "task c",
      launch: async () => ({ kind: "started" }),
    });
    settleRoot("success", (_message, level) => {
      if (level === "warning") warned.resolve();
    });
    await waitForNextTick();

    expect(getLatestBatchProgressSnapshot()).toMatchObject({
      pendingCount: 2,
      endedAt: undefined,
    });

    jest.setSystemTime(2000);
    launch.resolve({ kind: "not_found" });
    await warned.promise;
    const settled = getLatestBatchProgressSnapshot();
    expect(settled?.states.map((state) => state.requestId)).toEqual([
      "failed-old",
    ]);
    expect(settled).toMatchObject({
      pendingCount: 0,
      droppedCount: 1,
      endedAt: 2000,
    });

    jest.setSystemTime(3000);
    createProgressState("failed-next", "agent-d", "task d");
    expect(getLatestBatchProgressSnapshot()).toMatchObject({
      openedAt: 3000,
      droppedCount: 0,
    });
    expect(
      getLatestBatchProgressStates().map((state) => state.requestId),
    ).toEqual(["failed-next"]);
  });

  test("settles the batch at launch settlement when a launch fails without followers", async () => {
    const launch = Promise.withResolvers<QueueLaunchResult>();
    const rejected = Promise.withResolvers<void>();
    jest.setSystemTime(1000);
    createProgressState("failed-only-old", "agent-a", "task a");
    jest.setSystemTime(1500);
    finalizeProgressState("failed-only-old", "done");
    appendQueuedTask({
      agentName: "agent-b",
      task: "task b",
      launch: () => launch.promise,
    });
    settleRoot("success", (message, level) => {
      if (message === "Unknown agent: agent-b" && level === "error") {
        rejected.resolve();
      }
    });
    await waitForNextTick();

    expect(getLatestBatchProgressSnapshot()).toMatchObject({
      pendingCount: 1,
      endedAt: undefined,
    });

    jest.setSystemTime(2000);
    launch.resolve({ kind: "not_found" });
    await rejected.promise;

    const settled = getLatestBatchProgressSnapshot();
    expect(settled).toMatchObject({
      pendingCount: 0,
      droppedCount: 0,
      endedAt: 2000,
    });
    expect(settled?.states.map((state) => state.requestId)).toEqual([
      "failed-only-old",
    ]);
  });

  test("ignores an earlier batch's queue event after the clock steps back", () => {
    jest.setSystemTime(5000);
    createProgressState("skew-old", "agent-a", "task a");
    failProgressState("skew-old", "boom");
    appendQueuedTask({
      agentName: "agent-b",
      task: "task b",
      launch: async () => ({ kind: "started" }),
    });
    settleRoot("error");

    jest.setSystemTime(2000);
    createProgressState("skew-new", "agent-c", "task c");
    jest.setSystemTime(3000);
    finalizeProgressState("skew-new", "done");

    expect(getLatestBatchProgressSnapshot()).toMatchObject({
      openedAt: 2000,
      endedAt: 3000,
      droppedCount: 0,
    });
  });

  test("latest batch retains mixed settlements and posted results", () => {
    jest.setSystemTime(1000);
    createProgressState("mixed-success", "agent-a", "task a");
    jest.setSystemTime(2000);
    createProgressState("mixed-error", "agent-b", "task b");
    finalizeProgressState("mixed-success", "done");
    markProgressResultPosted("mixed-success");
    jest.setSystemTime(3000);
    createProgressState("mixed-cancelled", "agent-c", "task c");
    failProgressState("mixed-error", "child failed");
    jest.setSystemTime(4000);
    createProgressState("mixed-running", "agent-d", "task d");
    cancelProgressState("mixed-cancelled", "user aborted");

    const states = getLatestBatchProgressStates();
    expect(states.map((s) => [s.requestId, s.status])).toEqual([
      ["mixed-success", "success"],
      ["mixed-error", "error"],
      ["mixed-cancelled", "cancelled"],
      ["mixed-running", "running"],
    ]);
  });

  test("a job starting after idle replaces the latest batch", () => {
    jest.setSystemTime(1000);
    createProgressState("idle-old-a", "agent-a", "task a");
    jest.setSystemTime(2000);
    createProgressState("idle-old-b", "agent-b", "task b");
    finalizeProgressState("idle-old-a", "done");
    failProgressState("idle-old-b", "child failed");
    expect(getLatestBatchProgressStates().map((s) => s.requestId)).toEqual([
      "idle-old-a",
      "idle-old-b",
    ]);

    jest.setSystemTime(5000);
    createProgressState("idle-new", "agent-c", "task c");
    const latest = getLatestBatchProgressStates();
    expect(latest.map((s) => s.requestId)).toEqual(["idle-new"]);
    expect(latest[0]?.startTime).toBe(5000);
    expect(getAllProgressStates().map((s) => s.requestId)).toEqual([
      "idle-new",
      "idle-old-b",
      "idle-old-a",
    ]);
  });

  test("equal timestamps do not mix roots from separate idle batches", () => {
    jest.setSystemTime(1000);
    createProgressState("equal-old", "agent-a", "task a");
    finalizeProgressState("equal-old", "done");

    createProgressState("equal-new", "agent-b", "task b");

    expect(
      getLatestBatchProgressStates().map((state) => state.requestId),
    ).toEqual(["equal-new"]);
    const allIds = getAllProgressStates().map((state) => state.requestId);
    expect(allIds).toHaveLength(2);
    expect(allIds).toEqual(expect.arrayContaining(["equal-old", "equal-new"]));
  });

  test("clearing the only root ends its batch at the opening time", () => {
    jest.setSystemTime(1000);
    createProgressState("cleared-root", "agent-a", "task a");
    jest.setSystemTime(2000);
    clearProgressState("cleared-root");

    expect(getLatestBatchProgressSnapshot()).toMatchObject({
      states: [],
      openedAt: 1000,
      endedAt: 1000,
    });
  });

  test("resetProgressStore clears the latest batch", () => {
    jest.setSystemTime(1000);
    createProgressState("reset-batch", "agent-a", "task a");
    resetProgressStore();
    expect(getLatestBatchProgressSnapshot()).toBeUndefined();
    expect(getLatestBatchProgressStates()).toEqual([]);

    jest.setSystemTime(2000);
    createProgressState("after-reset", "agent-b", "task b");
    expect(getLatestBatchProgressStates().map((s) => s.requestId)).toEqual([
      "after-reset",
    ]);
  });
});

test("extractProgressFromDetails skips malformed entries in derived toolCalls", () => {
  const details = makeSubagentDetails([
    makeSingleResult({
      progress: {
        toolCalls: [
          null,
          42,
          "string",
          { id: "valid-1", preview: "bash: ls" },
          { id: false, preview: "bad" },
          { id: "bad", preview: 123 },
        ] as unknown as { id: string; preview: string }[],
      },
    }),
  ]);
  const result = extractProgressFromDetails(details, new Set());
  expect(result.newToolCallIds).toEqual(["valid-1"]);
});

test("extractProgressFromDetails skips non-assistant messages and non-array content", () => {
  const toolCall = (id: string) => ({ type: "toolCall", id, name: "bash" });
  const details = makeSubagentDetails([
    makeSingleResult({
      messages: [
        { role: "user", content: [toolCall("tc-user")] },
        { role: "assistant", content: null },
        { role: "assistant", content: "not-an-array" },
        {
          role: "assistant",
          content: [{ type: "text", text: "hello" }, toolCall("tc-1")],
        },
      ] as unknown as Message[],
    }),
  ]);
  const result = extractProgressFromDetails(details, new Set());
  expect(result.newToolCallIds).toEqual(["tc-1"]);
});

test("extractProgressFromDetails multiple results with mixed progress and messages", () => {
  const details = makeSubagentDetails([
    makeSingleResult({
      progress: {
        toolCalls: [{ id: "tc-1", preview: "bash: ls" }],
        activityText: "running ls",
        lastToolPreview: "bash: ls",
      },
    }),
    makeSingleResult({
      messages: [
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc-2", name: "read" }],
        },
      ] as unknown as Message[],
    }),
  ]);
  const seen = new Set<string>();
  const result = extractProgressFromDetails(details, seen);
  // tc-1 from first result progress; tc-2 from second result messages
  expect(result.newToolCallIds).toEqual(["tc-1", "tc-2"]);
  expect(result.activityText).toBe("running ls");
  expect([...seen]).toEqual(["tc-1", "tc-2"]);
});

test("extractProgressFromDetails valid progress populates all derived fields", () => {
  const firstResult = makeSingleResult();
  const details = makeSubagentDetails([firstResult]);
  firstResult.progress = {
    toolCalls: [
      { id: "tc-1", preview: "bash: build" },
      { id: "tc-2", preview: "read: output.log" },
    ],
    activityText: "Building project",
    activeToolActivity: {
      toolName: "subagent",
      inputSummary: "subagent: build",
      child: { toolName: "bash", inputSummary: "bash: build" },
    },
    lastToolPreview: "read: output.log",
  };
  const seen = new Set<string>();
  const result = extractProgressFromDetails(details, seen);
  expect(result.activityText).toBe("Building project");
  expect(result.activeToolActivity).toEqual({
    toolName: "subagent",
    inputSummary: "subagent: build",
    child: { toolName: "bash", inputSummary: "bash: build" },
  });
  expect(result.newToolCallIds).toEqual(["tc-1", "tc-2"]);
  expect([...seen]).toEqual(["tc-1", "tc-2"]);
});

test.each([
  { label: "empty", outcome: "" },
  { label: "absent", outcome: undefined },
  { label: "whitespace-only", outcome: "   \n  " },
])(
  "finalizeProgressState falls back to finalOutput when outcome is $label",
  ({ outcome }) => {
    createProgressState("req-out-fallback", "agent-x", "task-x");
    finalizeProgressState(
      "req-out-fallback",
      "Outcome: Parsed text fallback",
      outcome,
    );
    expect(getProgressState("req-out-fallback")?.finalOutput).toBe(
      "outcome: parsed text fallback",
    );
  },
);

test("finalizeProgressState truncates long outcomes to 120 characters", () => {
  createProgressState("req-out-long", "agent-x", "task-x");
  finalizeProgressState(
    "req-out-long",
    "some final output text",
    "A".repeat(150),
  );
  expect(getProgressState("req-out-long")?.finalOutput).toBe(
    `${"a".repeat(119)}…`,
  );
});

beforeEach(() => {
  resetProgressStore();
  resetRunQueue();
});

afterEach(() => {
  resetProgressStore();
  resetRunQueue();
});

function makeDetails(
  messages: { role: string; content: unknown[]; usage?: unknown }[],
): SubagentDetails {
  return makeSubagentDetails([
    makeSingleResult({ messages: messages as unknown as Message[] }),
  ]);
}

describe("lastUpdatedAt freshness", () => {
  test("createProgressState initializes lastUpdatedAt to startTime", () => {
    jest.setSystemTime(1000);
    createProgressState("fresh-init", "agent-a", "task a");
    const state = getProgressState("fresh-init");
    expect(state?.startTime).toBe(1000);
    expect(state?.lastUpdatedAt).toBe(1000);
  });

  test("patchProgressState refreshes lastUpdatedAt while running", () => {
    jest.setSystemTime(1000);
    createProgressState("fresh-running", "agent-a", "task a");

    jest.setSystemTime(2500);
    patchProgressState("fresh-running", { toolCount: 1 });
    expect(getProgressState("fresh-running")?.lastUpdatedAt).toBe(2500);

    jest.setSystemTime(4200);
    patchProgressState("fresh-running", {
      lastToolPreview: "bash: ls",
      lastUpdatedAt: 123,
    });
    expect(getProgressState("fresh-running")?.lastUpdatedAt).toBe(4200);
  });

  test.each([
    {
      name: "finalizeProgressState",
      finish: (id: string) => finalizeProgressState(id, "done"),
    },
    {
      name: "failProgressState",
      finish: (id: string) => failProgressState(id, "child failed"),
    },
    {
      name: "cancelProgressState",
      finish: (id: string) => cancelProgressState(id, "user aborted"),
    },
  ])(
    "$name and post-terminal patchProgressState preserve lastUpdatedAt",
    ({ finish }) => {
      jest.setSystemTime(1000);
      createProgressState("fresh-term", "agent-a", "task a");

      jest.setSystemTime(2500);
      patchProgressState("fresh-term", { toolCount: 1 });
      expect(getProgressState("fresh-term")?.lastUpdatedAt).toBe(2500);

      jest.setSystemTime(6000);
      finish("fresh-term");
      expect(getProgressState("fresh-term")?.lastUpdatedAt).toBe(2500);
      expect(getProgressState("fresh-term")?.durationMs).toBe(5000);

      jest.setSystemTime(9500);
      patchProgressState("fresh-term", {
        toolCount: 2,
        lastToolPreview: "read: stale",
      });
      expect(getProgressState("fresh-term")?.lastUpdatedAt).toBe(2500);
      expect(getProgressState("fresh-term")?.lastToolPreview).toBeUndefined();
    },
  );
});
