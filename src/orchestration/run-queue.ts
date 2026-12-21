import type { ProgressStatus } from "../progress/progress-state.js";
import { errorMessageOf } from "../shared/errors.js";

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
  launch: () => Promise<QueueLaunchResult>;
}

export interface DroppedQueueSnapshot {
  readonly count: number;
  readonly droppedAt: number;
}

export interface RunQueueSettlement {
  status: ProgressStatus | undefined;
  drained: boolean;
  agentName: string;
  notify: QueueNotify;
}

const queuedTasks: QueuedTask[] = [];
let lastDropped: DroppedQueueSnapshot | undefined;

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

/** Returns the most recent dropped-queue snapshot, if any. */
export function getLastDroppedQueue(): DroppedQueueSnapshot | undefined {
  return lastDropped;
}

/** Empties the queue, clears the last drop snapshot, and returns the removed task count. */
export function clearQueuedTasks(): number {
  lastDropped = undefined;
  return drainQueuedTasks().length;
}

/** Clears module state for fresh test isolation. */
export function resetRunQueue(): void {
  queuedTasks.length = 0;
  lastDropped = undefined;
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

type DropReason = "failed to launch" | "cancelled" | "errored";

function formatDroppedNotice(
  dropped: readonly QueuedTask[],
  agentName: string,
  reason: DropReason,
): string {
  const count = dropped.length;
  const noun = count === 1 ? "task" : "tasks";
  const agents = dropped.map((task) => task.agentName).join(", ");
  return `Dropped ${count} queued ${noun} after ${agentName} ${reason}: ${agents}.`;
}

function warnDropped(
  dropped: readonly QueuedTask[],
  agentName: string,
  reason: DropReason,
  notify: QueueNotify,
): void {
  if (dropped.length === 0) return;
  lastDropped = { count: dropped.length, droppedAt: Date.now() };
  notify(formatDroppedNotice(dropped, agentName, reason), "warning");
}

async function launchQueuedTask(
  task: QueuedTask,
  notify: QueueNotify,
): Promise<void> {
  try {
    const result = await task.launch();
    if (result.kind === "started") return;
    notifyLaunchRejection(notify, task.agentName, result.kind);
  } catch (error) {
    notify(errorMessageOf(error), "error");
  }
  warnDropped(drainQueuedTasks(), task.agentName, "failed to launch", notify);
}

/**
 * Settles a non-empty session queue after one root job leaves the registry.
 *
 * A successful drain schedules one next-tick launch of the still-pending head.
 * Any other status clears the queue and warns with dropped agent names in
 * FIFO order.
 */
export function settleRunQueue(settlement: RunQueueSettlement): void {
  if (queuedTasks.length === 0) return;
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
  const reason = status === "cancelled" ? "cancelled" : "errored";
  warnDropped(drainQueuedTasks(), agentName, reason, notify);
}
