import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import {
  appendQueuedTask,
  clearQueuedTasks,
  type DroppedQueueSnapshot,
  getLastDroppedQueue,
  listQueuedTasks,
  type QueuedTask,
  type QueueNotify,
  resetRunQueue,
  settleRunQueue,
} from "../src/orchestration/run-queue.js";

type Notice = {
  message: string;
  level: "info" | "warning" | "error";
};

function makeQueuedTask(
  agentName: string,
  launch: QueuedTask["launch"] = async () => ({ kind: "started" }),
  overrides: Partial<Omit<QueuedTask, "agentName" | "launch">> = {},
): QueuedTask {
  return {
    agentName,
    task: `${agentName} task`,
    launch,
    ...overrides,
  };
}

function recordNotices(): {
  notices: Notice[];
  notify: QueueNotify;
  notified: Promise<void>;
} {
  const notices: Notice[] = [];
  const notified = Promise.withResolvers<void>();
  return {
    notices,
    notified: notified.promise,
    notify: (message, level) => {
      notices.push({ message, level });
      notified.resolve();
    },
  };
}

function waitForNextTick(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

beforeEach(resetRunQueue);
afterEach(() => {
  jest.setSystemTime();
  resetRunQueue();
});

describe("run queue state", () => {
  test("appends, lists, and clears entries in FIFO order", () => {
    const launchA: QueuedTask["launch"] = async () => ({ kind: "started" });
    const launchB: QueuedTask["launch"] = async () => ({ kind: "started" });
    const first = makeQueuedTask("alpha", launchA);
    const second = makeQueuedTask("beta", launchB, { task: "" });

    expect(appendQueuedTask(first)).toBe(1);
    expect(appendQueuedTask(second)).toBe(2);
    expect(listQueuedTasks()).toEqual([first, second]);
    expect(clearQueuedTasks()).toBe(2);
    expect(listQueuedTasks()).toEqual([]);
    expect(clearQueuedTasks()).toBe(0);
  });

  test("resetRunQueue drops queued entries", () => {
    appendQueuedTask(makeQueuedTask("alpha"));

    resetRunQueue();

    expect(listQueuedTasks()).toEqual([]);
  });
});

describe("settleRunQueue", () => {
  test("launches one head per successful drain on the next tick in FIFO order", async () => {
    const calls: string[] = [];
    const launch =
      (agentName: string): QueuedTask["launch"] =>
      async () => {
        calls.push(agentName);
        return { kind: "started" };
      };
    appendQueuedTask(makeQueuedTask("alpha", launch("alpha")));
    appendQueuedTask(makeQueuedTask("beta", launch("beta")));
    appendQueuedTask(makeQueuedTask("gamma", launch("gamma")));
    const { notices, notify } = recordNotices();

    settleRunQueue({
      status: "success",
      drained: true,
      agentName: "root",
      notify,
    });

    expect(calls).toEqual([]);
    await waitForNextTick();
    expect(calls).toEqual(["alpha"]);
    expect(listQueuedTasks().map((task) => task.agentName)).toEqual([
      "beta",
      "gamma",
    ]);

    await waitForNextTick();
    expect(calls).toEqual(["alpha"]);

    settleRunQueue({
      status: "success",
      drained: true,
      agentName: "root",
      notify,
    });
    await waitForNextTick();
    expect(calls).toEqual(["alpha", "beta"]);
    expect(listQueuedTasks().map((task) => task.agentName)).toEqual(["gamma"]);
    expect(notices).toEqual([]);
  });

  test("launches only one head when two successful drains schedule before the tick", async () => {
    const calls: string[] = [];
    const launch =
      (agentName: string): QueuedTask["launch"] =>
      async () => {
        calls.push(agentName);
        return { kind: "started" };
      };
    appendQueuedTask(makeQueuedTask("alpha", launch("alpha")));
    appendQueuedTask(makeQueuedTask("beta", launch("beta")));
    const { notices, notify } = recordNotices();

    settleRunQueue({
      status: "success",
      drained: true,
      agentName: "root",
      notify,
    });
    settleRunQueue({
      status: "success",
      drained: true,
      agentName: "root",
      notify,
    });
    await waitForNextTick();
    await waitForNextTick();

    expect(calls).toEqual(["alpha"]);
    expect(listQueuedTasks().map((task) => task.agentName)).toEqual(["beta"]);
    expect(notices).toEqual([]);
  });

  test("leaves the queue untouched on a successful completion that does not drain", async () => {
    const calls: string[] = [];
    appendQueuedTask(
      makeQueuedTask("alpha", async () => {
        calls.push("alpha");
        return { kind: "started" };
      }),
    );
    const { notices, notify } = recordNotices();

    settleRunQueue({
      status: "success",
      drained: false,
      agentName: "root",
      notify,
    });
    await waitForNextTick();

    expect(calls).toEqual([]);
    expect(listQueuedTasks().map((task) => task.agentName)).toEqual(["alpha"]);
    expect(notices).toEqual([]);
  });

  test.each([
    { name: "successful drain", status: "success" as const, drained: true },
    {
      name: "successful non-drain",
      status: "success" as const,
      drained: false,
    },
    { name: "error", status: "error" as const, drained: true },
    { name: "cancelled", status: "cancelled" as const, drained: false },
    { name: "missing state", status: undefined, drained: true },
  ])("ignores the empty queue on $name", async ({ status, drained }) => {
    const { notices, notify } = recordNotices();

    settleRunQueue({ status, drained, agentName: "root", notify });
    await waitForNextTick();

    expect(notices).toEqual([]);
    expect(listQueuedTasks()).toEqual([]);
  });

  test.each([
    {
      name: "errored non-drain",
      status: "error" as const,
      drained: false,
      agents: ["alpha", "beta"],
      expected: "Dropped 2 queued tasks after root errored: alpha, beta.",
    },
    {
      name: "cancelled drain",
      status: "cancelled" as const,
      drained: true,
      agents: ["solo"],
      expected: "Dropped 1 queued task after root cancelled: solo.",
    },
    {
      name: "missing progress state",
      status: undefined,
      drained: true,
      agents: ["solo"],
      expected: "Dropped 1 queued task after root errored: solo.",
    },
  ])(
    "drops every queued task on $name with a FIFO warning",
    async ({ status, drained, agents, expected }) => {
      const calls: string[] = [];
      for (const agentName of agents) {
        appendQueuedTask(
          makeQueuedTask(agentName, async () => {
            calls.push(agentName);
            return { kind: "started" };
          }),
        );
      }
      const { notices, notify } = recordNotices();

      settleRunQueue({ status, drained, agentName: "root", notify });
      await waitForNextTick();

      expect(listQueuedTasks()).toEqual([]);
      expect(calls).toEqual([]);
      expect(notices).toEqual([{ message: expected, level: "warning" }]);
    },
  );

  test("prevents a stale launch when a clear and new append hit before the tick", async () => {
    const calls: string[] = [];
    appendQueuedTask(
      makeQueuedTask("stale", async () => {
        calls.push("stale");
        return { kind: "started" };
      }),
    );
    const { notices, notify } = recordNotices();

    settleRunQueue({
      status: "success",
      drained: true,
      agentName: "root",
      notify,
    });
    expect(clearQueuedTasks()).toBe(1);
    appendQueuedTask(
      makeQueuedTask("fresh", async () => {
        calls.push("fresh");
        return { kind: "started" };
      }),
    );
    await waitForNextTick();

    expect(calls).toEqual([]);
    expect(listQueuedTasks().map((task) => task.agentName)).toEqual(["fresh"]);
    expect(notices).toEqual([]);
  });

  test("prevents a scheduled launch when a non-success settlement drops the queue", async () => {
    const calls: string[] = [];
    appendQueuedTask(
      makeQueuedTask("alpha", async () => {
        calls.push("alpha");
        return { kind: "started" };
      }),
    );
    const { notices, notify } = recordNotices();

    settleRunQueue({
      status: "success",
      drained: true,
      agentName: "root",
      notify,
    });
    settleRunQueue({
      status: "error",
      drained: false,
      agentName: "other-root",
      notify,
    });
    await waitForNextTick();

    expect(calls).toEqual([]);
    expect(listQueuedTasks()).toEqual([]);
    expect(notices).toEqual([
      {
        message: "Dropped 1 queued task after other-root errored: alpha.",
        level: "warning",
      },
    ]);
  });

  test("reports an unknown agent and drops remaining tasks when a drain launch does not start", async () => {
    const calls: string[] = [];
    appendQueuedTask(
      makeQueuedTask("missing", async () => {
        calls.push("missing");
        return { kind: "not_found" };
      }),
    );
    appendQueuedTask(
      makeQueuedTask("later", async () => {
        calls.push("later");
        return { kind: "started" };
      }),
    );
    const { notices, notified, notify } = recordNotices();

    settleRunQueue({
      status: "success",
      drained: true,
      agentName: "root",
      notify,
    });
    await notified;
    await waitForNextTick();

    expect(calls).toEqual(["missing"]);
    expect(listQueuedTasks()).toEqual([]);
    expect(notices).toEqual([
      { message: "Unknown agent: missing", level: "error" },
      {
        message: "Dropped 1 queued task after missing failed to launch: later.",
        level: "warning",
      },
    ]);
  });

  test("reports a cancelled drain launch and omits the drop warning when no tasks remain", async () => {
    const calls: string[] = [];
    appendQueuedTask(
      makeQueuedTask("declined", async () => {
        calls.push("declined");
        return { kind: "cancelled" };
      }),
    );
    const { notices, notified, notify } = recordNotices();

    settleRunQueue({
      status: "success",
      drained: true,
      agentName: "root",
      notify,
    });
    await notified;
    await waitForNextTick();

    expect(calls).toEqual(["declined"]);
    expect(listQueuedTasks()).toEqual([]);
    expect(notices).toEqual([{ message: "Cancelled", level: "info" }]);
  });

  test("reports the thrown launch error and drops remaining tasks", async () => {
    const calls: string[] = [];
    appendQueuedTask(
      makeQueuedTask("explodes", async () => {
        calls.push("explodes");
        throw new Error("discovery exploded");
      }),
    );
    appendQueuedTask(
      makeQueuedTask("later", async () => {
        calls.push("later");
        return { kind: "started" };
      }),
    );
    const { notices, notified, notify } = recordNotices();

    settleRunQueue({
      status: "success",
      drained: true,
      agentName: "root",
      notify,
    });
    await notified;
    await waitForNextTick();

    expect(calls).toEqual(["explodes"]);
    expect(listQueuedTasks()).toEqual([]);
    expect(notices).toEqual([
      { message: "discovery exploded", level: "error" },
      {
        message:
          "Dropped 1 queued task after explodes failed to launch: later.",
        level: "warning",
      },
    ]);
  });
});

describe("getLastDroppedQueue", () => {
  test("returns undefined before any drop", () => {
    expect(getLastDroppedQueue()).toBeUndefined();
    appendQueuedTask(makeQueuedTask("alpha"));
    expect(getLastDroppedQueue()).toBeUndefined();
  });

  test.each([
    {
      name: "errored",
      status: "error" as const,
      agents: ["alpha", "beta"],
      now: 1_700_000_001_000,
    },
    {
      name: "cancelled",
      status: "cancelled" as const,
      agents: ["solo"],
      now: 1_700_000_002_000,
    },
  ])(
    "records snapshot count and timestamp on $name drop and retains across idle reads",
    ({ status, agents, now }) => {
      jest.setSystemTime(new Date(now));
      for (const agentName of agents) {
        appendQueuedTask(makeQueuedTask(agentName));
      }
      const { notify } = recordNotices();

      settleRunQueue({ status, drained: true, agentName: "root", notify });

      const expected: DroppedQueueSnapshot = {
        count: agents.length,
        droppedAt: now,
      };
      expect(getLastDroppedQueue()).toEqual(expected);
      expect(getLastDroppedQueue()).toEqual(expected);
    },
  );

  test("records snapshot on failed-to-launch drop and keeps it visible inside notify", async () => {
    const now = 1_700_000_003_000;
    jest.setSystemTime(new Date(now));
    appendQueuedTask(
      makeQueuedTask("missing", async () => ({ kind: "not_found" })),
    );
    appendQueuedTask(makeQueuedTask("second"));
    appendQueuedTask(makeQueuedTask("third"));
    let seenInNotify: DroppedQueueSnapshot | undefined;
    const notified = Promise.withResolvers<void>();
    const notify: QueueNotify = (_message, level) => {
      if (level === "warning") {
        seenInNotify = getLastDroppedQueue();
        notified.resolve();
      }
    };

    settleRunQueue({
      status: "success",
      drained: true,
      agentName: "root",
      notify,
    });
    await notified.promise;

    const expected: DroppedQueueSnapshot = { count: 2, droppedAt: now };
    expect(seenInNotify).toEqual(expected);
    expect(getLastDroppedQueue()).toEqual(expected);
  });

  test("preserves existing snapshot across zero-drop settlements and failed launches", async () => {
    const firstDropAt = 1_700_000_004_000;
    jest.setSystemTime(new Date(firstDropAt));
    appendQueuedTask(makeQueuedTask("alpha"));
    const { notify } = recordNotices();

    settleRunQueue({
      status: "error",
      drained: true,
      agentName: "root",
      notify,
    });
    const initial = getLastDroppedQueue();
    expect(initial).toEqual({ count: 1, droppedAt: firstDropAt });

    jest.setSystemTime(new Date(firstDropAt + 5_000));
    settleRunQueue({
      status: "cancelled",
      drained: true,
      agentName: "root",
      notify,
    });
    expect(getLastDroppedQueue()).toEqual(initial);

    appendQueuedTask(
      makeQueuedTask("solo-fail", async () => ({ kind: "cancelled" })),
    );
    const { notify: launchNotify, notified } = recordNotices();
    settleRunQueue({
      status: "success",
      drained: true,
      agentName: "root",
      notify: launchNotify,
    });
    await notified;
    await waitForNextTick();

    expect(getLastDroppedQueue()).toEqual(initial);
  });

  test("overwrites existing snapshot when a later non-empty drop occurs", () => {
    const firstDropAt = 1_700_000_005_000;
    jest.setSystemTime(new Date(firstDropAt));
    const { notify } = recordNotices();

    appendQueuedTask(makeQueuedTask("alpha"));
    settleRunQueue({
      status: "error",
      drained: true,
      agentName: "root-a",
      notify,
    });
    expect(getLastDroppedQueue()).toEqual({ count: 1, droppedAt: firstDropAt });

    const secondDropAt = firstDropAt + 10_000;
    jest.setSystemTime(new Date(secondDropAt));
    appendQueuedTask(makeQueuedTask("beta"));
    appendQueuedTask(makeQueuedTask("gamma"));
    appendQueuedTask(makeQueuedTask("delta"));
    settleRunQueue({
      status: "cancelled",
      drained: true,
      agentName: "root-b",
      notify,
    });
    expect(getLastDroppedQueue()).toEqual({
      count: 3,
      droppedAt: secondDropAt,
    });
  });

  test("clears snapshot on clearQueuedTasks and resetRunQueue", () => {
    const { notify } = recordNotices();

    appendQueuedTask(makeQueuedTask("alpha"));
    settleRunQueue({
      status: "error",
      drained: true,
      agentName: "root",
      notify,
    });
    expect(getLastDroppedQueue()).toEqual(
      expect.objectContaining({ count: 1 }),
    );
    expect(clearQueuedTasks()).toBe(0);
    expect(getLastDroppedQueue()).toBeUndefined();

    appendQueuedTask(makeQueuedTask("beta"));
    settleRunQueue({
      status: "cancelled",
      drained: true,
      agentName: "root",
      notify,
    });
    expect(getLastDroppedQueue()).toEqual(
      expect.objectContaining({ count: 1 }),
    );
    resetRunQueue();
    expect(getLastDroppedQueue()).toBeUndefined();
  });
});
