/**
 * Latest-batch status counts shared by the jobs line and inspector.
 */

import {
  type ProgressStatus,
  STATUS_COUNT_ORDER,
  type SubagentProgressState,
} from "../progress/progress-state.js";
import type { StatusCounts } from "../shared/types.js";
import { createEmptyStatusCounts } from "../shared/usage-accounting.js";
import { type SubagentTheme, styleStatusCount } from "./semantic-style.js";

/** Tallies progress states into a `StatusCounts` record. */
export function countBatchStatuses(
  states: readonly SubagentProgressState[],
): StatusCounts {
  const counts = createEmptyStatusCounts();
  for (const state of states) counts[state.status] += 1;
  return counts;
}

/** Joins formatted nonzero counts in `STATUS_COUNT_ORDER`. */
export function formatOrderedCounts(
  counts: StatusCounts,
  format: (status: ProgressStatus, count: number) => string,
): string {
  return STATUS_COUNT_ORDER.filter((status) => counts[status] > 0)
    .map((status) => format(status, counts[status]))
    .join(" ");
}

/**
 * Space-separated, nonzero glyph/count pairs in `STATUS_COUNT_ORDER`, each
 * in its status color; empty when no states are given.
 */
export function formatBatchCounts(
  states: readonly SubagentProgressState[],
  theme: SubagentTheme,
): string {
  return formatOrderedCounts(countBatchStatuses(states), (status, count) =>
    styleStatusCount(theme, status, count),
  );
}
