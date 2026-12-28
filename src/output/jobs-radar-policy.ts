/**
 * Pure policy for the one-row jobs widget: visibility window, one-pass batch
 * summary, quiet threshold, and bar severity. Free of TUI, theme, and
 * row-rendering dependencies.
 */

import { contextPercent } from "../progress/progress-format.js";
import {
  getSettledAt,
  type LatestBatchProgressSnapshot,
  type SubagentProgressState,
} from "../progress/progress-state.js";
import type { StatusCounts } from "../shared/types.js";
import { createEmptyStatusCounts } from "../shared/usage-accounting.js";
import type { WidgetBarSeverity } from "./semantic-style.js";

const SHOW_AFTER_MS = 5000;
const LINGER_MS = 15_000;
const QUIET_AFTER_MS = 30_000;
const HIGH_CONTEXT_PCT = 80;

/** Everything the row needs from the batch's root jobs. */
export interface BatchSummary {
  readonly counts: StatusCounts;
  /** Running roots at 80% context or more; `counts.running` includes them. */
  readonly highContextCount: number;
  /** Running roots plus their running descendants. */
  readonly runningAgents: number;
  /** Earliest-started running root, held until it settles. */
  readonly focus: SubagentProgressState | undefined;
  /** Failed root that settled first. */
  readonly firstFailure: SubagentProgressState | undefined;
  /** Unfavorable root that settled first. */
  readonly firstUnfavorable: SubagentProgressState | undefined;
}

/**
 * Whether the batch shows now: from 5 s after its first launch until 15 s
 * after it ends. A batch ending within its first 5 s never shows.
 */
export function isBatchVisible(
  batch: LatestBatchProgressSnapshot,
  now: number,
): boolean {
  const { openedAt, endedAt } = batch;
  if ((endedAt ?? now) - openedAt < SHOW_AFTER_MS) return false;
  return endedAt === undefined || (now >= endedAt && now - endedAt < LINGER_MS);
}

/** Earlier-settled root; strict comparison keeps the earlier launch on ties. */
function earlierSettled(
  current: SubagentProgressState | undefined,
  candidate: SubagentProgressState,
): SubagentProgressState {
  if (!current) return candidate;
  return getSettledAt(candidate) < getSettledAt(current) ? candidate : current;
}

/**
 * Summarizes root jobs, given in launch order, in one pass. Strict
 * comparisons keep the earlier launch on equal timestamps.
 */
export function summarizeBatch(
  states: readonly SubagentProgressState[],
  countRunningDescendants: (requestId: string) => number,
): BatchSummary {
  const counts = createEmptyStatusCounts();
  let highContextCount = 0;
  let runningAgents = 0;
  let focus: SubagentProgressState | undefined;
  let firstFailure: SubagentProgressState | undefined;
  let firstUnfavorable: SubagentProgressState | undefined;
  for (const state of states) {
    counts[state.status] += 1;
    if (state.status === "running") {
      if ((contextPercent(state) ?? 0) >= HIGH_CONTEXT_PCT)
        highContextCount += 1;
      runningAgents += 1 + countRunningDescendants(state.requestId);
      if (!focus || state.startTime < focus.startTime) focus = state;
    } else if (state.status === "error") {
      firstFailure = earlierSettled(firstFailure, state);
    } else if (state.status === "unfavorable") {
      firstUnfavorable = earlierSettled(firstUnfavorable, state);
    }
  }
  return {
    counts,
    highContextCount,
    runningAgents,
    focus,
    firstFailure,
    firstUnfavorable,
  };
}

/** Time since the root's last update, once it reaches the quiet threshold. */
export function quietElapsed(
  state: SubagentProgressState,
  now: number,
): number | undefined {
  const quietMs = now - (state.lastUpdatedAt ?? state.startTime);
  return quietMs >= QUIET_AFTER_MS ? quietMs : undefined;
}

/**
 * Most severe batch state. A queue drop warns only once the batch ends, and a
 * live batch without a running root still reads as running.
 */
export function computeBarSeverity(
  batch: LatestBatchProgressSnapshot,
  summary: BatchSummary,
): WidgetBarSeverity {
  const ended = batch.endedAt !== undefined;
  if (summary.counts.error > 0) return "error";
  if (
    summary.counts.unfavorable > 0 ||
    summary.highContextCount > 0 ||
    (ended && batch.droppedCount > 0)
  )
    return "warning";
  if (!ended) return "running";
  return summary.counts.cancelled > 0 ? "cancelled" : "success";
}
