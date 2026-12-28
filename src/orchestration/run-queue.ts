import type { ProgressStatus } from "../progress/progress-state.js";
import { errorMessageOf } from "../shared/errors.js";
import { plural } from "../shared/plural.js";

export type QueueLaunchResult =
  | { kind: "started" }
  | { kind: "completed" }
  | { kind: "cancelled" }
  | { kind: "not_found" };

export type QueueNotify = (
  message: string,
  level: "info" | "warning" | "error",
) => void;

/** Host UI surface the queue reports through. */
export type QueueUi = {
  notify(message: string, level?: "info" | "warning" | "error"): void;
};

/** Adapts a host UI to the queue's notify contract. */
export function queueNotify(ui: QueueUi | undefined): QueueNotify {
  return (message, level) => ui?.notify(message, level);
}

export interface QueuedTask {
  agentName: string;
  task: string;
  launch: (onRootCreated: () => void) => Promise<QueueLaunchResult>;
}

/** Queue totals a batch projection compares between its opening and now. */
export interface RunQueueSnapshot {
  /** Waiting tasks plus launches yet to create their root. */
  readonly pendingCount: number;
  readonly launchInFlight: boolean;
  /** Tasks dropped this session. */
  readonly droppedCount: number;
  /** Time of the latest drop or launch settlement; 0 before the first. */
  readonly lastEventAt: number;
}

export interface RunQueueSettlement {
  status: ProgressStatus | undefined;
  drained: boolean;
  agentName: string;
  notify: QueueNotify;
}

interface LaunchAttempt {
  rootCreated: boolean;
}

const queuedTasks: QueuedTask[] = [];
const launchesInFlight = new Set<LaunchAttempt>();
let droppedCount = 0;
let lastEventAt = 0;

function drainQueuedTasks(): QueuedTask[] {
  return queuedTasks.splice(0, queuedTasks.length);
}

/** Appends one queued task and returns its 1-based position. */
export function appendQueuedTask(task: QueuedTask): number {
  queuedTasks.push(task);
  return queuedTasks.length;
}

/** Copies queued tasks in FIFO order. */
export function listQueuedTasks(): readonly QueuedTask[] {
  return [...queuedTasks];
}

/** Empties the queue and returns the removed task count. */
export function clearQueuedTasks(): number {
  return drainQueuedTasks().length;
}

/** Clears module state for fresh test isolation. */
export function resetRunQueue(): void {
  queuedTasks.length = 0;
  launchesInFlight.clear();
  droppedCount = 0;
  lastEventAt = 0;
}

export function getRunQueueSnapshot(): RunQueueSnapshot {
  let pendingCount = queuedTasks.length;
  for (const attempt of launchesInFlight) {
    if (!attempt.rootCreated) pendingCount += 1;
  }
  return {
    pendingCount,
    launchInFlight: launchesInFlight.size > 0,
    droppedCount,
    lastEventAt,
  };
}

/** Reports launch rejections a user must see; silent for started/completed. */
export function notifyLaunchRejection(
  notify: QueueNotify,
  agentName: string,
  kind: QueueLaunchResult["kind"],
): void {
  if (kind === "not_found") {
    notify(`Unknown agent: ${agentName}`, "error");
  } else if (kind === "cancelled") {
    notify("Cancelled", "info");
  }
}

type DropReason =
  | "failed to launch"
  | "cancelled"
  | "returned an unfavorable result"
  | "errored";

function formatDroppedNotice(
  dropped: readonly QueuedTask[],
  agentName: string,
  reason: DropReason,
): string {
  const agents = dropped.map((task) => task.agentName).join(", ");
  return `Dropped ${plural(dropped.length, "queued task")} after ${agentName} ${reason}: ${agents}.`;
}

function warnDropped(
  dropped: readonly QueuedTask[],
  agentName: string,
  reason: DropReason,
  notify: QueueNotify,
): void {
  if (dropped.length === 0) return;
  droppedCount += dropped.length;
  lastEventAt = Date.now();
  notify(formatDroppedNotice(dropped, agentName, reason), "warning");
}

/** Runs one launch, counting it as in flight until it settles. */
async function trackLaunch(task: QueuedTask): Promise<QueueLaunchResult> {
  const attempt: LaunchAttempt = { rootCreated: false };
  launchesInFlight.add(attempt);
  try {
    return await task.launch(() => {
      attempt.rootCreated = true;
    });
  } finally {
    launchesInFlight.delete(attempt);
    lastEventAt = Date.now();
  }
}

async function launchQueuedTask(
  task: QueuedTask,
  notify: QueueNotify,
): Promise<void> {
  try {
    const result = await trackLaunch(task);
    if (result.kind === "started") return;
    notifyLaunchRejection(notify, task.agentName, result.kind);
  } catch (error) {
    notify(errorMessageOf(error), "error");
  }
  warnDropped(drainQueuedTasks(), task.agentName, "failed to launch", notify);
}

/**
 * Settles the session queue after one root job leaves the registry; an empty
 * queue stays silent.
 *
 * A successful drain schedules one next-tick launch of the still-pending head.
 * Any other status clears the queue and warns with dropped agent names in
 * FIFO order.
 */
export function settleRunQueue(settlement: RunQueueSettlement): void {
  const { status, drained, agentName, notify } = settlement;
  if (status === "success") {
    if (!drained) return;
    const head = queuedTasks[0];
    if (head === undefined) return;
    setImmediate(() => {
      if (queuedTasks[0] !== head) return;
      queuedTasks.shift();
      void launchQueuedTask(head, notify);
    });
    return;
  }
  let reason: DropReason = "errored";
  if (status === "cancelled") {
    reason = "cancelled";
  } else if (status === "unfavorable") {
    reason = "returned an unfavorable result";
  }
  warnDropped(drainQueuedTasks(), agentName, reason, notify);
}
