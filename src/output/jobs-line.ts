/**
 * One-row jobs widget mounted above the editor.
 *
 * Renders nothing at width <= 2, without a batch, or outside the batch's
 * visibility window; otherwise exactly one row over the latest batch. Owns a
 * 1 s repaint timer while visible and opens the inspector on a fullscreen
 * primary click.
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
import { queryInstanceUsage } from "../orchestration/usage-ledger.js";
import { getLatestBatchProgressSnapshot } from "../progress/progress-state.js";
import { errorMessageOf } from "../shared/errors.js";
import { openJobsInspector } from "./jobs-inspector.js";
import { BAR_PREFIX_WIDTH, renderRadarRow } from "./jobs-radar.js";
import { isBatchVisible, summarizeBatch } from "./jobs-radar-policy.js";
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

/** Running descendants of a root, including those folded into omitted totals. */
function countRunningDescendants(requestId: string): number {
  const usage = queryInstanceUsage(requestId);
  if (!usage) return 0;
  const self = usage.instance.status === "running" ? 1 : 0;
  return usage.rollup.statuses.running - self;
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
    const batch = available > 0 ? getLatestBatchProgressSnapshot() : undefined;
    const now = Date.now();
    if (batch === undefined || !isBatchVisible(batch, now)) {
      this.stopTimer();
      return [];
    }
    const showHint = process.env.PI_SUBAGENT_JOBS_HINT !== "0";
    const row = renderRadarRow({
      theme: this.theme,
      available,
      now,
      batch,
      summary: summarizeBatch(batch.states, countRunningDescendants),
      fullHint: !showHint
        ? ""
        : this.userKey
          ? rawKeyHint(this.userKey, "jobs")
          : style(this.theme, "hint", "/jobs live"),
      shortHint: !showHint
        ? ""
        : style(this.theme, "hint", this.userKey ?? "/jobs"),
    });
    this.startTimer();
    return [row];
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.tui.mode !== "fullscreen" || event.button !== "left")
      return undefined;
    if (event.type === "press") return { handled: true, render: false };
    if (event.type !== "click") return undefined;
    // pi reports command and shortcut failures itself; a click has no host
    // caller, so an unreported rejection would end the process.
    openJobsInspector(this.ctx, this.userKey).catch((error: unknown) => {
      this.ctx.ui.notify(
        `Jobs inspector error: ${errorMessageOf(error)}`,
        "error",
      );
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
    clearInterval(this.tickTimer);
    this.tickTimer = undefined;
  }
}
