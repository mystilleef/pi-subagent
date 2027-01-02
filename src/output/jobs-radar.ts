/**
 * Pure layout of the one-row jobs widget: a severity bar, a left side naming
 * one root's current agent or the batch outcome, and a flush-right batch
 * summary.
 *
 * The right side sizes first, from the width and its own content alone, so
 * names on the left never move it. Each fragment gets styled once, whatever
 * the batch size or the number of forms tried.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  ACTIVITY_MARK,
  type ActivityDisplay,
  actionPiece,
  describeActivity,
} from "../progress/activity-display.js";
import {
  clipDisplayPieces,
  ELLIPSIS,
  SEGMENT_SEPARATOR,
} from "../progress/display-pieces.js";
import { styleRunningActivity } from "../progress/progress.js";
import {
  formatLiveElapsed,
  identityPieces,
} from "../progress/progress-format.js";
import {
  type LatestBatchProgressSnapshot,
  STATUS_ICON,
  type SubagentProgressState,
} from "../progress/progress-state.js";
import { plural } from "../shared/plural.js";
import { formatOrderedCounts } from "./jobs-counts.js";
import {
  type BatchSummary,
  computeBarSeverity,
  quietElapsed,
} from "./jobs-radar-policy.js";
import {
  type SubagentTheme,
  style,
  stylePieces,
  styleWidgetBar,
  styleWidgetStatus,
} from "./semantic-style.js";
import { formatTokens } from "./ui.js";

/** Left bar (`▎`) plus trailing space occupy 2 columns. */
export const BAR_PREFIX_WIDTH = 2;
const RIGHT_DIVIDER = " | ";
const HIGH_CONTEXT_GLYPH = "!";
const PENDING_GLYPH = "○";
const LEVEL_GLYPH = "↳";
/** Columns a richer right form must leave for the left side. */
const MIN_LEFT_WIDTH = 32;
/** Widest live clock below 100 days, such as `59m 59s` or `99d 23h`. */
const CLOCK_WIDTH = 7;
const SHORT_REASON_WIDTH = 12;

type RightItem = "agents" | "level" | "clock" | "fullHint" | "shortHint";

/** Items following the counts, richest form first; counts alone come last. */
const RIGHT_FORMS: readonly (readonly RightItem[])[] = [
  ["agents", "level", "clock", "fullHint"],
  ["agents", "level", "clock", "shortHint"],
  ["agents", "level", "clock"],
  ["level", "clock"],
  ["clock"],
];

interface RadarRowInput {
  readonly theme: SubagentTheme;
  /** Columns after the bar prefix; at least 1. */
  readonly available: number;
  readonly now: number;
  readonly batch: LatestBatchProgressSnapshot;
  readonly summary: BatchSummary;
  readonly fullHint: string;
  readonly shortHint: string;
}

/** Renders the visible batch as one row within `available` plus the bar. */
export function renderRadarRow(input: RadarRowInput): string {
  const { theme, available, batch, summary } = input;
  const { focus } = summary;
  const activity = focus && describeActivity(focus.activeToolActivity);
  const level = activity && (activity.delegate?.level ?? 1);
  const right = fitRight(input, level);
  const rightWidth = visibleWidth(right);
  const left = fitLeft(
    focus && activity
      ? runningForms(theme, focus, activity, input.now)
      : idleForms(input),
    available - rightWidth - 1,
  );
  const gap = " ".repeat(available - visibleWidth(left) - rightWidth);
  const bar = styleWidgetBar(theme, computeBarSeverity(batch, summary));
  return `${bar} ${left}${gap}${right}`;
}

/** Richest right form leaving `MIN_LEFT_WIDTH`, else clipped counts alone. */
function fitRight(input: RadarRowInput, level: number | undefined): string {
  const { theme, available, now, batch, summary } = input;
  const counts = formatCounts(theme, summary, batch.pendingCount);
  const live = batch.endedAt === undefined;
  const divider = style(theme, "mark", RIGHT_DIVIDER);
  const metadata = (text: string) => style(theme, "metadata", text);
  const agents = plural(
    summary.runningAgents,
    "agent",
    formatTokens(summary.runningAgents),
  );
  const clock = formatLiveElapsed((batch.endedAt ?? now) - batch.openedAt);
  const items: Record<RightItem, string> = {
    agents: live ? `${SEGMENT_SEPARATOR}${metadata(agents)}` : "",
    level: live ? `${divider}${metadata(`${LEVEL_GLYPH}${level ?? "-"}`)}` : "",
    clock: `${divider}${metadata(clock.padStart(CLOCK_WIDTH))}`,
    fullHint: input.fullHint ? `${divider}${input.fullHint}` : "",
    shortHint: input.shortHint ? `${divider}${input.shortHint}` : "",
  };
  for (const form of RIGHT_FORMS) {
    const right = `${counts}${form.map((item) => items[item]).join("")}`;
    if (available - visibleWidth(right) - 1 >= MIN_LEFT_WIDTH) return right;
  }
  return truncateToWidth(counts, available, ELLIPSIS);
}

/** Nonzero counts: high context, statuses in shared order, then pending. */
function formatCounts(
  theme: SubagentTheme,
  summary: BatchSummary,
  pendingCount: number,
): string {
  const { counts, highContextCount } = summary;
  return [
    highContextCount > 0 &&
      style(
        theme,
        "warning",
        `${HIGH_CONTEXT_GLYPH}${formatTokens(highContextCount)}`,
      ),
    formatOrderedCounts(counts, (status, count) =>
      styleWidgetStatus(
        theme,
        status,
        `${STATUS_ICON[status]}${formatTokens(count)}`,
      ),
    ),
    pendingCount > 0 &&
      style(theme, "metadata", `${PENDING_GLYPH}${formatTokens(pendingCount)}`),
  ]
    .filter(Boolean)
    .join(" ");
}

/** First form fitting `room`, else the barest form clipped with `…`. */
function fitLeft(forms: readonly string[], room: number): string {
  const fitted =
    forms.find((form) => visibleWidth(form) <= room) ?? forms.at(-1) ?? "";
  return truncateToWidth(fitted, room, ELLIPSIS);
}

/**
 * `<parent> › <identity> → <action> quiet <elapsed>`, shedding the nickname,
 * parent, quiet time, then action.
 */
function runningForms(
  theme: SubagentTheme,
  focus: SubagentProgressState,
  activity: ActivityDisplay,
  now: number,
): string[] {
  const { delegate } = activity;
  const current = delegate ?? focus;
  const identity = identityPieces(
    current.agent,
    current.instanceName,
    current.ordinal,
  );
  const nicknameStart = current.instanceName ? -2 : identity.length;
  const agent = stylePieces(theme, identity.slice(0, nicknameStart));
  const nickname = stylePieces(theme, identity.slice(nicknameStart));
  const parent = delegate
    ? `${style(theme, "mark", `${delegate.parentAgent ?? focus.agent} ${ACTIVITY_MARK}`)} `
    : "";
  const action = ` ${styleRunningActivity([actionPiece(activity)], theme)}`;
  const quietMs = quietElapsed(focus, now);
  const quiet =
    quietMs === undefined
      ? ""
      : ` ${style(theme, "metadata", `quiet ${formatLiveElapsed(quietMs)}`)}`;
  return [
    `${parent}${agent}${nickname}${action}${quiet}`,
    `${parent}${agent}${action}${quiet}`,
    `${agent}${action}${quiet}`,
    `${agent}${action}`,
    agent,
  ];
}

/**
 * Left forms without a running root: `starting` while work waits or launches,
 * else the outcome, shed before this batch's drop notice.
 */
function idleForms({ theme, batch, summary }: RadarRowInput): string[] {
  if (batch.endedAt === undefined)
    return [style(theme, "metadata", "starting")];
  const outcomes = outcomeForms(theme, summary);
  if (batch.droppedCount === 0) return outcomes;
  const dropped = style(
    theme,
    "warning",
    `dropped ${batch.droppedCount} queued`,
  );
  return [
    ...outcomes.map((outcome) => `${outcome}${SEGMENT_SEPARATOR}${dropped}`),
    dropped,
  ];
}

/** Batch outcome; a failure or unfavorable verdict shortens its reason, then drops it. */
function outcomeForms(theme: SubagentTheme, summary: BatchSummary): string[] {
  const { counts, firstFailure, firstUnfavorable } = summary;
  if (firstFailure) {
    return labeledOutcomeForms(
      theme,
      firstFailure,
      "failed:",
      "error",
      firstFailure.errorText,
    );
  }
  if (firstUnfavorable) {
    return labeledOutcomeForms(
      theme,
      firstUnfavorable,
      "unfavorable:",
      "warning",
      firstUnfavorable.finalOutput,
    );
  }
  return counts.cancelled > 0
    ? [style(theme, "widgetCancelled", "cancelled")]
    : [style(theme, "metadata", "done")];
}

function labeledOutcomeForms(
  theme: SubagentTheme,
  state: SubagentProgressState,
  label: string,
  role: "error" | "warning",
  reason: string | undefined,
): string[] {
  const identity = identityPieces(
    state.agent,
    state.instanceName,
    state.ordinal,
  );
  const heading = `${style(theme, role, label)} ${stylePieces(theme, identity)}`;
  if (!reason) return [heading];
  const shortReason = clipDisplayPieces(
    [{ role: "plain", text: reason }],
    SHORT_REASON_WIDTH,
  )
    .map((piece) => piece.text)
    .join("");
  return [
    ...[reason, shortReason].map(
      (text) => `${heading} ${style(theme, role, `(${text})`)}`,
    ),
    heading,
  ];
}
