/**
 * Peripheral Batch Radar widget mounted above the editor.
 *
 * Renders zero rows while hidden: width <= 2, no latest batch, active batch
 * under 5 s since opening, or settled batch outside its 15 s linger window
 * (linger applies only to batches lasting >= 5 s). Otherwise renders one or
 * two unboxed rows with a 1-cell severity left bar, pinned counts/queue zone,
 * flexible center zone, and flush-right elapsed/hint zone. Owns a 1 s repaint
 * timer while visible and opens the inspector on a fullscreen primary click.
 */

import {
  type ExtensionContext,
  rawKeyHint,
} from "@earendil-works/pi-coding-agent";
import type {
  Component,
  KeyId,
  TUI,
  TuiMouseEvent,
  TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
  getLastDroppedQueue,
  listQueuedTasks,
} from "../orchestration/run-queue.js";
import { queryInstanceUsage } from "../orchestration/usage-ledger.js";
import { getLatestBatchProgressStates } from "../progress/progress-state.js";
import { computeSubtreeRollup } from "../shared/usage-accounting.js";
import { countBatchStatuses } from "./jobs-counts.js";
import { openJobsInspector } from "./jobs-inspector.js";
import { BAR_PREFIX_WIDTH, renderRadarRows } from "./jobs-radar.js";
import { computeSettledAt, selectDisplayMode } from "./jobs-radar-policy.js";
import { type SubagentTheme, style } from "./semantic-style.js";

const JOBS_WIDGET_KEY = "subagent-jobs";
const TICK_INTERVAL_MS = 1000;

/**
 * Install the jobs line once per session start in UI sessions, unless
 * `PI_SUBAGENT_JOBS_WIDGET` is exactly `0`. The widget keeps the session
 * context to open the inspector from a click.
 */
export function installJobsLine(ctx: ExtensionContext, userKey?: KeyId): void {
  if (!ctx.hasUI || process.env.PI_SUBAGENT_JOBS_WIDGET === "0") return;
  ctx.ui.setWidget(JOBS_WIDGET_KEY, (tui, theme) => {
    return new JobsLine(tui, theme, ctx, userKey);
  });
}

function descendantCount(requestId: string): number {
  const usage = queryInstanceUsage(requestId)?.instance;
  return usage ? Math.max(0, computeSubtreeRollup(usage).instances - 1) : 0;
}

class JobsLine implements Component {
  private readonly tui: TUI;
  private readonly theme: SubagentTheme;
  private readonly ctx: ExtensionContext;
  private readonly userKey: KeyId | undefined;
  private tickTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    tui: TUI,
    theme: SubagentTheme,
    ctx: ExtensionContext,
    userKey?: KeyId,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.ctx = ctx;
    this.userKey = userKey;
  }

  invalidate(): void {}

  dispose(): void {
    this.stopTimer();
  }

  render(width: number): readonly string[] {
    const available = width - BAR_PREFIX_WIDTH;
    if (available <= 0) {
      this.stopTimer();
      return [];
    }
    const states = getLatestBatchProgressStates();
    // The batch opener sorts first: stored states persist until a store reset.
    const [opener] = states;
    if (!opener) {
      this.stopTimer();
      return [];
    }
    const now = Date.now();
    const counts = countBatchStatuses(states);
    const queuedCount = listQueuedTasks().length;
    const settledAt = computeSettledAt(states, counts);
    const mode = selectDisplayMode(opener, counts, queuedCount, settledAt, now);
    if (mode === "hidden") {
      this.stopTimer();
      return [];
    }
    const lastDropped = getLastDroppedQueue();
    const activeDropCount =
      lastDropped !== undefined && lastDropped.droppedAt >= opener.startTime
        ? lastDropped.count
        : undefined;
    const rows = renderRadarRows({
      theme: this.theme,
      available,
      opener,
      states,
      counts,
      queuedCount,
      activeDropCount,
      now,
      settledAt,
      mode,
      fullHint: this.userKey
        ? rawKeyHint(this.userKey, "jobs")
        : style(this.theme, "hint", "/jobs live"),
      shortHint: this.userKey
        ? style(this.theme, "hint", this.userKey)
        : style(this.theme, "hint", "/jobs"),
      descendantCount,
    });
    this.startTimer();
    return rows;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.tui.mode !== "fullscreen" || event.button !== "left")
      return undefined;
    if (event.type === "press") return { handled: true, render: false };
    if (event.type !== "click") return undefined;
    // pi reports command and shortcut failures itself; a click has no host
    // caller, so an unreported rejection would end the process.
    openJobsInspector(this.ctx, this.userKey).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      this.ctx.ui.notify(`Jobs inspector error: ${message}`, "error");
    });
    return { handled: true };
  }

  private startTimer(): void {
    if (this.tickTimer !== undefined) return;
    const timer = setInterval(() => {
      this.tui.requestRender();
    }, TICK_INTERVAL_MS);
    timer.unref?.();
    this.tickTimer = timer;
  }

  private stopTimer(): void {
    if (this.tickTimer === undefined) return;
    clearInterval(this.tickTimer);
    this.tickTimer = undefined;
  }
}
