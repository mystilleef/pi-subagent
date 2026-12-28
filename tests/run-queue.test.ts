import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import {
  appendQueuedTask,
  clearQueuedTasks,
  getRunQueueSnapshot,
  listQueuedTasks,
  notifyLaunchRejection,
  type QueuedTask,
  type QueueLaunchResult,
  type QueueNotify,
  resetRunQueue,
  settleRunQueue,
} from "../src/orchestration/run-queue.js";
import { settleRoot, waitForNextTick } from "./fixtures.js";

type Notice = {
  message: string;
  level: "info" | "warning" | "error";
};

function makeQueuedTask(
  agentName: string,
  launch: QueuedTask["launch"] = async () => ({ kind: "started" }),
): QueuedTask {
  return { agentName, task: `${agentName} task`, launch };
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

beforeEach(resetRunQueue);
afterEach(resetRunQueue);

describe("run queue state", () => {
  test("appends, lists, and clears entries in FIFO order", () => {
    const first = makeQueuedTask("alpha");
    const second = { ...makeQueuedTask("beta"), task: "" };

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

describe("run queue activity", () => {
  test("tracks a slow launch from dequeue through settlement without double counting", async () => {
    const launch = Promise.withResolvers<QueueLaunchResult>();
    jest.setSystemTime(1000);
    appendQueuedTask(makeQueuedTask("alpha", () => launch.promise));
    appendQueuedTask(makeQueuedTask("beta"));
    settleRoot("success");
    await waitForNextTick();

    expect(getRunQueueSnapshot()).toMatchObject({
      pendingCount: 2,
      launchInFlight: true,
    });

    jest.setSystemTime(2000);
    launch.resolve({ kind: "started" });
    await waitForNextTick();

    expect(getRunQueueSnapshot()).toMatchObject({
      pendingCount: 1,
      launchInFlight: false,
      lastEventAt: 2000,
    });
  });

  test("launches an independent drained follower while approval is pending", async () => {
    const approval = Promise.withResolvers<QueueLaunchResult>();
    const calls: string[] = [];
    appendQueuedTask(
      makeQueuedTask("approval", () => {
        calls.push("approval");
        return approval.promise;
      }),
    );
    settleRoot("success");
    await waitForNextTick();
    expect(calls).toEqual(["approval"]);

    appendQueuedTask(
      makeQueuedTask("follower", async () => {
        calls.push("follower");
        return { kind: "started" };
      }),
    );
    settleRoot("success");
    await waitForNextTick();

    expect(calls).toEqual(["approval", "follower"]);
    expect(listQueuedTasks()).toEqual([]);
    expect(getRunQueueSnapshot()).toMatchObject({
      pendingCount: 1,
      launchInFlight: true,
    });

    approval.resolve({ kind: "started" });
    await waitForNextTick();

    expect(getRunQueueSnapshot()).toMatchObject({
      pendingCount: 0,
      launchInFlight: false,
    });
  });

  test("counts every launch awaiting approval at once as pending", async () => {
    const approval = Promise.withResolvers<QueueLaunchResult>();
    for (const agentName of ["first", "second"]) {
      appendQueuedTask(makeQueuedTask(agentName, () => approval.promise));
      settleRoot("success");
      await waitForNextTick();
    }

    expect(listQueuedTasks()).toEqual([]);
    expect(getRunQueueSnapshot().pendingCount).toBe(2);
  });

  test("clear during approval does not strand a later drained follower", async () => {
    const approval = Promise.withResolvers<QueueLaunchResult>();
    const calls: string[] = [];
    appendQueuedTask(makeQueuedTask("approval", () => approval.promise));
    settleRoot("success");
    await waitForNextTick();
    expect(getRunQueueSnapshot().launchInFlight).toBe(true);

    clearQueuedTasks();
    appendQueuedTask(
      makeQueuedTask("follower", async () => {
        calls.push("follower");
        return { kind: "started" };
      }),
    );
    settleRoot("success");
    await waitForNextTick();
    expect(calls).toEqual(["follower"]);

    approval.resolve({ kind: "cancelled" });
    await waitForNextTick();
    await waitForNextTick();

    expect(calls).toEqual(["follower"]);
    expect(listQueuedTasks()).toEqual([]);
    expect(getRunQueueSnapshot()).toMatchObject({
      pendingCount: 0,
      launchInFlight: false,
    });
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

    settleRoot("success", notify);

    expect(calls).toEqual([]);
    await waitForNextTick();
    expect(calls).toEqual(["alpha"]);
    expect(listQueuedTasks().map((task) => task.agentName)).toEqual([
      "beta",
      "gamma",
    ]);

    await waitForNextTick();
    expect(calls).toEqual(["alpha"]);

    settleRoot("success", notify);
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

    settleRoot("success", notify);
    settleRoot("success", notify);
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
    { name: "unfavorable", status: "unfavorable" as const, drained: false },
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
      name: "unfavorable non-drain",
      status: "unfavorable" as const,
      drained: false,
      agents: ["alpha", "beta"],
      expected:
        "Dropped 2 queued tasks after root returned an unfavorable result: alpha, beta.",
    },
    {
      name: "unfavorable drain",
      status: "unfavorable" as const,
      drained: true,
      agents: ["solo"],
      expected:
        "Dropped 1 queued task after root returned an unfavorable result: solo.",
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

    settleRoot("success", notify);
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

    settleRoot("success", notify);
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

  test("lets a dequeued launch proceed when an unfavorable settlement drops still-queued tasks", async () => {
    const launch = Promise.withResolvers<QueueLaunchResult>();
    const calls: string[] = [];
    appendQueuedTask(
      makeQueuedTask("in-flight", () => {
        calls.push("in-flight");
        return launch.promise;
      }),
    );
    appendQueuedTask(
      makeQueuedTask("still-queued", async () => {
        calls.push("still-queued");
        return { kind: "started" };
      }),
    );
    const { notices, notify } = recordNotices();

    settleRoot("success", notify);
    await waitForNextTick();
    expect(calls).toEqual(["in-flight"]);
    expect(getRunQueueSnapshot()).toMatchObject({
      pendingCount: 2,
      launchInFlight: true,
    });

    settleRoot("unfavorable", notify);
    expect(listQueuedTasks()).toEqual([]);
    expect(getRunQueueSnapshot()).toMatchObject({
      pendingCount: 1,
      launchInFlight: true,
      droppedCount: 1,
    });
    expect(notices).toEqual([
      {
        message:
          "Dropped 1 queued task after root returned an unfavorable result: still-queued.",
        level: "warning",
      },
    ]);

    launch.resolve({ kind: "started" });
    await waitForNextTick();

    expect(calls).toEqual(["in-flight"]);
    expect(getRunQueueSnapshot()).toMatchObject({
      pendingCount: 0,
      launchInFlight: false,
      droppedCount: 1,
    });
    expect(notices).toHaveLength(1);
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

    settleRoot("success", notify);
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
    expect(getRunQueueSnapshot()).toMatchObject({
      pendingCount: 0,
      launchInFlight: false,
      droppedCount: 1,
    });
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

    settleRoot("success", notify);
    await notified;
    await waitForNextTick();

    expect(calls).toEqual(["declined"]);
    expect(listQueuedTasks()).toEqual([]);
    expect(notices).toEqual([{ message: "Cancelled", level: "info" }]);
    expect(getRunQueueSnapshot()).toMatchObject({
      pendingCount: 0,
      launchInFlight: false,
      droppedCount: 0,
    });
  });

  test("reports nothing for a completed launch", () => {
    const { notices, notify } = recordNotices();

    notifyLaunchRejection(notify, "nested", "completed");

    expect(notices).toEqual([]);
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

    settleRoot("success", notify);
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
    expect(getRunQueueSnapshot().droppedCount).toBe(1);
  });

  test.each<{ failure: string; launch: QueuedTask["launch"] }>([
    {
      failure: "is rejected",
      launch: async () => ({ kind: "not_found" }),
    },
    {
      failure: "throws",
      launch: async () => {
        throw new Error("discovery exploded");
      },
    },
  ])(
    "settles a launch that $failure before reporting it",
    async ({ launch }) => {
      const reported = Promise.withResolvers<boolean>();
      appendQueuedTask(makeQueuedTask("failing", launch));

      settleRoot("success", () =>
        reported.resolve(getRunQueueSnapshot().launchInFlight),
      );

      expect(await reported.promise).toBe(false);
    },
  );

  describe.each([
    {
      interruption: "a clear",
      interrupt: () => {
        clearQueuedTasks();
      },
      interruptionNotices: [],
      interruptionDropCount: 0,
    },
    {
      interruption: "another root's failure",
      interrupt: (notify: QueueNotify) => {
        settleRunQueue({
          status: "error",
          drained: false,
          agentName: "other-root",
          notify,
        });
      },
      interruptionNotices: [
        {
          message: "Dropped 1 queued task after other-root errored: early.",
          level: "warning" as const,
        },
      ],
      interruptionDropCount: 1,
    },
  ])(
    "after $interruption empties the queue during a launch",
    ({ interrupt, interruptionNotices, interruptionDropCount }) => {
      test.each([
        {
          failure: "is rejected",
          fail: (launch: PromiseWithResolvers<QueueLaunchResult>) =>
            launch.resolve({ kind: "not_found" }),
          failureNotice: "Unknown agent: slow",
        },
        {
          failure: "throws",
          fail: (launch: PromiseWithResolvers<QueueLaunchResult>) =>
            launch.reject(new Error("discovery exploded")),
          failureNotice: "discovery exploded",
        },
      ])(
        "drops tasks queued since when the launch $failure",
        async ({ fail, failureNotice }) => {
          const launch = Promise.withResolvers<QueueLaunchResult>();
          const { notices, notify } = recordNotices();
          appendQueuedTask(makeQueuedTask("slow", () => launch.promise));
          appendQueuedTask(makeQueuedTask("early"));
          settleRoot("success", notify);
          await waitForNextTick();

          interrupt(notify);
          appendQueuedTask(makeQueuedTask("late-one"));
          appendQueuedTask(makeQueuedTask("late-two"));
          fail(launch);
          await waitForNextTick();

          expect(listQueuedTasks()).toEqual([]);
          expect(notices).toEqual([
            ...interruptionNotices,
            { message: failureNotice, level: "error" },
            {
              message:
                "Dropped 2 queued tasks after slow failed to launch: late-one, late-two.",
              level: "warning",
            },
          ]);
          expect(getRunQueueSnapshot()).toMatchObject({
            pendingCount: 0,
            launchInFlight: false,
            droppedCount: interruptionDropCount + 2,
          });
        },
      );
    },
  );
});

describe("queue drop totals", () => {
  function dropTotals(): { droppedCount: number; lastEventAt: number } {
    const { droppedCount, lastEventAt } = getRunQueueSnapshot();
    return { droppedCount, lastEventAt };
  }

  test("stays empty until a drop", () => {
    appendQueuedTask(makeQueuedTask("alpha"));
    expect(dropTotals()).toEqual({ droppedCount: 0, lastEventAt: 0 });
  });

  test("records a failed-to-launch drop before notifying", async () => {
    const now = 1_700_000_003_000;
    jest.setSystemTime(new Date(now));
    appendQueuedTask(
      makeQueuedTask("missing", async () => ({ kind: "not_found" })),
    );
    appendQueuedTask(makeQueuedTask("second"));
    appendQueuedTask(makeQueuedTask("third"));
    const notified = Promise.withResolvers<ReturnType<typeof dropTotals>>();

    settleRoot("success", (_message, level) => {
      if (level === "warning") notified.resolve(dropTotals());
    });

    expect(await notified.promise).toEqual({
      droppedCount: 2,
      lastEventAt: now,
    });
  });

  test("ignores zero-drop settlements and failed launches without followers", async () => {
    const firstDropAt = 1_700_000_004_000;
    jest.setSystemTime(new Date(firstDropAt));
    appendQueuedTask(makeQueuedTask("alpha"));
    settleRoot("error");

    jest.setSystemTime(new Date(firstDropAt + 5_000));
    settleRoot("cancelled");
    expect(dropTotals()).toEqual({ droppedCount: 1, lastEventAt: firstDropAt });

    appendQueuedTask(
      makeQueuedTask("solo-fail", async () => ({ kind: "cancelled" })),
    );
    const { notify, notified } = recordNotices();
    settleRoot("success", notify);
    await notified;
    await waitForNextTick();

    expect(dropTotals().droppedCount).toBe(1);
  });

  test("accumulates later drops, surviving a clear until reset", () => {
    const firstDropAt = 1_700_000_005_000;
    jest.setSystemTime(new Date(firstDropAt));
    appendQueuedTask(makeQueuedTask("alpha"));
    settleRoot("error");

    const secondDropAt = firstDropAt + 10_000;
    jest.setSystemTime(new Date(secondDropAt));
    for (const agentName of ["beta", "gamma", "delta"]) {
      appendQueuedTask(makeQueuedTask(agentName));
    }
    settleRoot("cancelled");

    expect(clearQueuedTasks()).toBe(0);
    expect(dropTotals()).toEqual({
      droppedCount: 4,
      lastEventAt: secondDropAt,
    });

    resetRunQueue();
    expect(dropTotals()).toEqual({ droppedCount: 0, lastEventAt: 0 });
  });
});
