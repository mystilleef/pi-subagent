/**
 * Latest-batch status counts shared by the jobs line and inspector.
 */

import {
  STATUS_COUNT_ORDER,
  type SubagentProgressState,
} from "../progress/progress-state.js";
import type { StatusCounts } from "../shared/types.js";
import { type SubagentTheme, styleStatusCount } from "./semantic-style.js";

/**
 * Space-separated, nonzero glyph/count pairs in `STATUS_COUNT_ORDER`, each
 * in its status color; empty when no states are given.
 */
export function formatBatchCounts(
  states: readonly SubagentProgressState[],
  theme: SubagentTheme,
): string {
  const counts: StatusCounts = {
    success: 0,
    error: 0,
    cancelled: 0,
    running: 0,
  };
  for (const state of states) counts[state.status] += 1;
  return STATUS_COUNT_ORDER.filter((status) => counts[status] > 0)
    .map((status) => styleStatusCount(theme, status, counts[status]))
    .join(" ");
}
