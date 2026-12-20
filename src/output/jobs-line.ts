/**
 * Auto-showing jobs line mounted above the editor.
 *
 * Renders zero rows while hidden: no latest batch, no running latest-batch
 * job, or under 5 s since the batch opened. Otherwise renders one row carrying
 * the batch's shared status counts, the earliest-started running job's
 * identity, activity and live elapsed time, and an inspector hint. A
 * fullscreen primary click on the row opens the inspector.
 */

import {
  type ExtensionContext,
  rawKeyHint,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type KeyId,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import {
  keepsActivityAction,
  renderToolActivityPieces,
} from "../progress/activity-display.js";
import {
  clipDisplayPieces,
  type DisplayPiece,
  ELLIPSIS,
} from "../progress/display-pieces.js";
import { styleRunningActivity } from "../progress/progress.js";
import {
  formatLiveElapsed,
  identityPieces,
  SEGMENT_SEPARATOR,
} from "../progress/progress-format.js";
import { getLatestBatchProgressStates } from "../progress/progress-state.js";
import type { ToolActivity } from "../shared/types.js";
import { formatBatchCounts } from "./jobs-counts.js";
import { openJobsInspector } from "./jobs-inspector.js";
import { type SubagentTheme, style, stylePieces } from "./semantic-style.js";

const JOBS_WIDGET_KEY = "subagent-jobs";
const SHOW_AFTER_MS = 5000;
const LEADING_COLUMN = " ";
/** `" → "` between the spotlight identity and its activity. */
const ACTIVITY_PREFIX_WIDTH = 3;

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

class JobsLine implements Component {
  private readonly tui: TUI;
  private readonly theme: SubagentTheme;
  private readonly ctx: ExtensionContext;
  private readonly userKey: KeyId | undefined;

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

  render(width: number): readonly string[] {
    const available = width - 1;
    if (available <= 0) return [];
    const states = getLatestBatchProgressStates();
    // The batch opener sorts first: stored states persist until a store reset.
    const [opener] = states;
    const spotlight = states.find((state) => state.status === "running");
    if (!opener || !spotlight) return [];
    const now = Date.now();
    if (now - opener.startTime < SHOW_AFTER_MS) return [];
    const segments: LineSegments = {
      counts: formatBatchCounts(states, this.theme),
      identity: identityPieces(
        spotlight.agent,
        spotlight.instanceName,
        spotlight.ordinal,
      ),
      activity: spotlight.activeToolActivity,
      elapsed: style(
        this.theme,
        "metadata",
        formatLiveElapsed(now - spotlight.startTime),
      ),
      hint: this.userKey
        ? rawKeyHint(this.userKey, "jobs")
        : style(this.theme, "hint", "/jobs live"),
    };
    return [`${LEADING_COLUMN}${fitLine(segments, this.theme, available)}`];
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
}

/** Styled segments; identity and activity stay raw so fitting can clip them. */
type LineSegments = {
  counts: string;
  identity: readonly DisplayPiece[];
  activity: ToolActivity | undefined;
  elapsed: string;
  hint: string;
};

/**
 * Degrade the line to `available` columns by shedding the hint, activity,
 * elapsed, identity, and finally counts—in that order. Activity first re-fits
 * like the running card, shortening its target, and sheds once fitting would
 * cut its action; identity and counts clip with an ellipsis before going.
 */
function fitLine(
  segments: LineSegments,
  theme: SubagentTheme,
  available: number,
): string {
  const { counts, elapsed, hint } = segments;
  const identity = stylePieces(theme, segments.identity);
  const withActivity = (pieces: readonly DisplayPiece[]): string =>
    `${identity} ${styleRunningActivity(pieces, theme)}`;
  const fits = (parts: readonly string[]): boolean =>
    visibleWidth(joinParts(parts)) <= available;

  const full = renderToolActivityPieces(segments.activity, available);
  const hinted = [counts, withActivity(full), elapsed, hint];
  if (fits(hinted)) return joinParts(hinted);

  const activityRoom =
    available -
    visibleWidth(joinParts([counts, identity, elapsed])) -
    ACTIVITY_PREFIX_WIDTH;
  const fitted = renderToolActivityPieces(segments.activity, activityRoom);
  if (keepsActivityAction(fitted)) {
    return joinParts([counts, withActivity(fitted), elapsed]);
  }

  for (const parts of [
    [counts, identity, elapsed],
    [counts, identity],
  ]) {
    if (fits(parts)) return joinParts(parts);
  }
  const identityRoom =
    available - visibleWidth(counts) - visibleWidth(SEGMENT_SEPARATOR);
  if (identityRoom >= 1) {
    const clipped = clipDisplayPieces(segments.identity, identityRoom);
    return joinParts([counts, stylePieces(theme, clipped)]);
  }
  if (fits([counts])) return counts;
  return truncateToWidth(counts, available, ELLIPSIS);
}

function joinParts(parts: readonly string[]): string {
  return parts.join(SEGMENT_SEPARATOR);
}
