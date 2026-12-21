import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendQueuedTask,
  clearQueuedTasks,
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
afterEach(resetRunQueue);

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
