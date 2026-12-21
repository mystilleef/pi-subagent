/**
 * Pure Batch Radar display policy and state preparation for the jobs widget.
 *
 * Owns visibility timing thresholds, display-mode selection, bar severity
 * precedence, per-job enrichment, and Row 2 priority ordering without TUI,
 * theme, or row-rendering dependencies.
 */

import { contextPercent } from "../progress/progress-format.js";
import type { SubagentProgressState } from "../progress/progress-state.js";
import type { StatusCounts } from "../shared/types.js";
import type { WidgetBarSeverity } from "./semantic-style.js";

const SHOW_AFTER_MS = 5000;
const LINGER_MS = 15_000;
const QUIET_AFTER_MS = 30_000;
const HIGH_CONTEXT_PCT = 80;

export type DisplayMode = "hidden" | "single" | "escalated" | "linger";

export interface EnrichedState {
  readonly state: SubagentProgressState;
  readonly ctxPct: number | undefined;
  readonly isHighContext: boolean;
  readonly descendants: number;
  readonly quietMs: number;
  readonly isQuiet: boolean;
}

/** Latest settlement timestamp when no batch jobs remain running. */
export function computeSettledAt(
  states: readonly SubagentProgressState[],
  counts: StatusCounts,
): number | undefined {
  if (counts.running > 0) return undefined;
  return Math.max(
    ...states.map((state) => state.startTime + (state.durationMs ?? 0)),
  );
}

/** Selects the visible radar mode, or `"hidden"` outside display windows. */
export function selectDisplayMode(
  opener: SubagentProgressState,
  counts: StatusCounts,
  queuedCount: number,
  settledAt: number | undefined,
  now: number,
): DisplayMode {
  if (counts.running === 0) {
    if (
      settledAt !== undefined &&
      settledAt - opener.startTime >= SHOW_AFTER_MS &&
      now >= settledAt &&
      now - settledAt < LINGER_MS
    ) {
      return "linger";
    }
    return "hidden";
  }
  if (now - opener.startTime < SHOW_AFTER_MS) return "hidden";
  if (
    counts.running === 1 &&
    counts.error === 0 &&
    counts.cancelled === 0 &&
    queuedCount === 0
  ) {
    return "single";
  }
  return "escalated";
}

function isHighContextPct(ctxPct: number | undefined): boolean {
  return ctxPct !== undefined && ctxPct >= HIGH_CONTEXT_PCT;
}

/** Computes derived radar metrics for one batch progress state. */
export function enrichState(
  state: SubagentProgressState,
  now: number,
  descendantCount: (requestId: string) => number,
): EnrichedState {
  const ctxPct = contextPercent(state);
  const quietMs =
    state.status === "running" && state.lastUpdatedAt !== undefined
      ? Math.max(0, now - state.lastUpdatedAt)
      : 0;
  return {
    state,
    ctxPct,
    isHighContext: isHighContextPct(ctxPct),
    descendants: descendantCount(state.requestId),
    quietMs,
    isQuiet: quietMs >= QUIET_AFTER_MS,
  };
}

/** Precedence for the widget's 1-cell left severity bar. */
export function computeBarSeverity(
  counts: StatusCounts,
  hasHighContext: boolean,
  hasActiveDrop: boolean,
  mode: Exclude<DisplayMode, "hidden">,
): WidgetBarSeverity {
  if (counts.error > 0) return "error";
  if (hasHighContext || (mode === "linger" && hasActiveDrop)) return "warning";
  if (counts.running > 0) return "running";
  if (counts.cancelled > 0) return "cancelled";
  return "success";
}

/**
 * Orders Row 2 entries: errors, cancelled, high-ctx running, then normal
 * running. Runners never sort by update time, so child events keep slots still.
 */
export function orderRowTwoEntries(
  enriched: readonly EnrichedState[],
): EnrichedState[] {
  const errors = enriched
    .filter((entry) => entry.state.status === "error")
    .sort((a, b) => b.state.startTime - a.state.startTime);
  const cancelled = enriched
    .filter((entry) => entry.state.status === "cancelled")
    .sort((a, b) => b.state.startTime - a.state.startTime);
  const highCtx = enriched
    .filter((entry) => entry.state.status === "running" && entry.isHighContext)
    .sort(
      (a, b) =>
        (b.ctxPct ?? 0) - (a.ctxPct ?? 0) ||
        a.state.startTime - b.state.startTime,
    );
  const normalRunning = enriched
    .filter((entry) => entry.state.status === "running" && !entry.isHighContext)
    .sort((a, b) => a.state.startTime - b.state.startTime);
  return [...errors, ...cancelled, ...highCtx, ...normalRunning];
}
