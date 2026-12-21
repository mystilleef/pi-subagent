/**
 * Pure Batch Radar shed-ladder fitting and row rendering for the jobs widget
 * mounted above the editor.
 *
 * Delegates visibility timing, severity precedence, enrichment, and Row 2
 * ordering to `jobs-radar-policy.ts`. `jobs-line.ts` collects live snapshots
 * and calls `renderRadarRows`.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  keepsActivityAction,
  renderToolActionPieces,
} from "../progress/activity-display.js";
import {
  clipDisplayPieces,
  type DisplayPiece,
  ELLIPSIS,
} from "../progress/display-pieces.js";
import { styleRunningActivity } from "../progress/progress.js";
import {
  formatElapsed,
  formatLiveElapsed,
  formatStatusCount,
  identityPieces,
  SEGMENT_SEPARATOR,
} from "../progress/progress-format.js";
import {
  STATUS_ICON,
  type SubagentProgressState,
} from "../progress/progress-state.js";
import type { StatusCounts } from "../shared/types.js";
import { formatOrderedCounts } from "./jobs-counts.js";
import {
  computeBarSeverity,
  type DisplayMode,
  type EnrichedState,
  enrichState,
  orderRowTwoEntries,
} from "./jobs-radar-policy.js";
import {
  type SubagentTheme,
  style,
  stylePieces,
  styleWidgetBar,
  styleWidgetStatus,
} from "./semantic-style.js";

/** Left bar (`▎`) plus trailing space occupy 2 columns. */
export const BAR_PREFIX_WIDTH = 2;
const RIGHT_DIVIDER = " │ ";
/** Narrowest clipped error summary that still reads as a reason. */
const MIN_ERROR_SUMMARY_WIDTH = 12;

type HintMode = "full" | "short" | "none";

interface ShedState {
  readonly hintMode: HintMode;
  readonly includeNickname: boolean;
  readonly clipErrors: boolean;
  readonly allowDropSlots: boolean;
  readonly includeQuiet: boolean;
  readonly includeAction: boolean;
  readonly includeDesc: boolean;
  readonly includeCtx: boolean;
  readonly includeClock: boolean;
}

const FULL_SHED: ShedState = {
  hintMode: "full",
  includeNickname: true,
  clipErrors: false,
  allowDropSlots: false,
  includeQuiet: true,
  includeAction: true,
  includeDesc: true,
  includeCtx: true,
  includeClock: true,
};

const SHED_DELTAS: readonly Partial<ShedState>[] = [
  { hintMode: "short" },
  { hintMode: "none" },
  { includeNickname: false },
  { clipErrors: true },
  { allowDropSlots: true },
  { includeQuiet: false },
  { includeAction: false },
  { includeDesc: false },
  { includeCtx: false },
  { includeClock: false },
];

/** First non-`undefined` render down the shed ladder. */
function firstFit(
  render: (shed: ShedState) => string | undefined,
): string | undefined {
  for (const shed of SHED_LADDER) {
    const fitted = render(shed);
    if (fitted !== undefined) return fitted;
  }
  return undefined;
}

function buildShedLadder(): readonly [readonly ShedState[], ShedState] {
  let current = FULL_SHED;
  const ladder: ShedState[] = [current];
  for (const delta of SHED_DELTAS) {
    current = { ...current, ...delta };
    ladder.push(current);
  }
  return [ladder, current];
}

const [SHED_LADDER, FINAL_SHED] = buildShedLadder();

export interface RadarRenderInput {
  readonly theme: SubagentTheme;
  readonly available: number;
  readonly opener: SubagentProgressState;
  readonly states: readonly SubagentProgressState[];
  readonly counts: StatusCounts;
  readonly queuedCount: number;
  readonly activeDropCount: number | undefined;
  readonly now: number;
  readonly settledAt: number | undefined;
  readonly mode: Exclude<DisplayMode, "hidden">;
  readonly fullHint: string;
  readonly shortHint: string;
  readonly descendantCount: (requestId: string) => number;
}

interface RenderContext
  extends Omit<RadarRenderInput, "states" | "mode" | "descendantCount"> {
  readonly countsText: string;
  readonly clock: string;
}

/** Renders the severity-prefixed radar rows for a visible display mode. */
export function renderRadarRows(input: RadarRenderInput): string[] {
  const { states, mode, descendantCount, ...base } = input;
  const enriched = states.map((state) =>
    enrichState(state, base.now, descendantCount),
  );
  const hasHighContext = enriched.some(
    (entry) => entry.state.status === "running" && entry.isHighContext,
  );
  const bar = `${styleWidgetBar(
    base.theme,
    computeBarSeverity(
      base.counts,
      hasHighContext,
      base.activeDropCount !== undefined,
      mode,
    ),
  )} `;
  const ctx: RenderContext = {
    ...base,
    countsText: formatWidgetCounts(base.counts, base.theme),
    clock: style(
      base.theme,
      "metadata",
      formatLiveElapsed(base.now - base.opener.startTime),
    ),
  };
  return renderModeRows(mode, enriched, ctx).map((row) => `${bar}${row}`);
}

function formatWidgetCounts(
  counts: StatusCounts,
  theme: SubagentTheme,
): string {
  return formatOrderedCounts(counts, (status, count) =>
    styleWidgetStatus(theme, status, formatStatusCount(status, count)),
  );
}

function slotIdentityPieces(
  state: SubagentProgressState,
  includeNickname: boolean,
): DisplayPiece[] {
  const full = identityPieces(state.agent, state.instanceName, state.ordinal);
  if (
    !includeNickname &&
    full.at(-1)?.role === "instance" &&
    full.at(-2)?.role === "plain"
  ) {
    return full.slice(0, -2);
  }
  return full;
}

function getHint(ctx: RenderContext, hintMode: HintMode): string {
  if (hintMode === "full") return ctx.fullHint;
  if (hintMode === "short") return ctx.shortHint;
  return "";
}

function buildRightZone(ctx: RenderContext, shed: ShedState): string {
  const clock = shed.includeClock ? ctx.clock : "";
  const hint = getHint(ctx, shed.hintMode);
  if (clock && hint) return `${clock}${RIGHT_DIVIDER}${hint}`;
  return clock || hint;
}

function formatMoreLabel(theme: SubagentTheme, hidden: number): string {
  return style(theme, "metadata", `+${hidden} more`);
}

/** Joins `leftCenter` and flush-right `right` when slack is >= 1 column. */
function fitTwoZoneLine(
  leftCenter: string,
  right: string,
  available: number,
): string | undefined {
  if (!right) {
    return visibleWidth(leftCenter) <= available ? leftCenter : undefined;
  }
  const gap = available - visibleWidth(leftCenter) - visibleWidth(right);
  if (gap < 1) return undefined;
  return `${leftCenter}${" ".repeat(gap)}${right}`;
}

function fitOrTruncate(
  candidates: readonly string[],
  fallback: string,
  available: number,
): string {
  for (const candidate of candidates) {
    if (visibleWidth(candidate) <= available) return candidate;
  }
  return truncateToWidth(fallback, available, ELLIPSIS);
}

function buildRunningSuffix(
  entry: EnrichedState,
  shed: ShedState,
  ctx: RenderContext,
): string[] {
  const parts: string[] = [];
  if (shed.includeAction) {
    const pieces = renderToolActionPieces(
      entry.state.activeToolActivity,
      ctx.available,
    );
    if (keepsActivityAction(pieces)) {
      parts.push(styleRunningActivity(pieces, ctx.theme));
    }
  }
  if (shed.includeDesc && entry.descendants > 0) {
    parts.push(style(ctx.theme, "metadata", `↳${entry.descendants}`));
  }
  if (shed.includeCtx && entry.isHighContext) {
    parts.push(style(ctx.theme, "warning", `${entry.ctxPct}% ctx`));
  }
  if (shed.includeQuiet && entry.isQuiet) {
    parts.push(
      style(ctx.theme, "metadata", `quiet ${formatLiveElapsed(entry.quietMs)}`),
    );
  }
  return parts;
}

function renderModeRows(
  mode: Exclude<DisplayMode, "hidden">,
  enriched: readonly EnrichedState[],
  ctx: RenderContext,
): string[] {
  if (mode === "linger") return [renderLingerRow(ctx)];
  if (mode === "single") {
    const runner = enriched.find((entry) => entry.state.status === "running");
    if (!runner) return [];
    return [renderSingleRow(runner, ctx)];
  }
  return renderEscalatedRows(enriched, ctx);
}

function renderLingerRow(ctx: RenderContext): string {
  const dropped =
    ctx.activeDropCount !== undefined
      ? style(ctx.theme, "warning", `dropped ${ctx.activeDropCount} queued`)
      : undefined;
  const elapsedMs = (ctx.settledAt ?? ctx.now) - ctx.opener.startTime;
  const doneText = style(
    ctx.theme,
    "metadata",
    `done in ${formatElapsed(elapsedMs)}`,
  );
  const fullLeft = dropped
    ? `${ctx.countsText}${SEGMENT_SEPARATOR}${dropped}`
    : ctx.countsText;
  const leftCenter = `${fullLeft}${SEGMENT_SEPARATOR}${doneText}`;

  for (const hintMode of ["full", "short", "none"] as const) {
    const fitted = fitTwoZoneLine(
      leftCenter,
      getHint(ctx, hintMode),
      ctx.available,
    );
    if (fitted !== undefined) return fitted;
  }
  return fitOrTruncate(
    [fullLeft, ctx.countsText],
    ctx.countsText,
    ctx.available,
  );
}

function renderSingleRow(runner: EnrichedState, ctx: RenderContext): string {
  for (const shed of SHED_LADDER) {
    const identity = stylePieces(
      ctx.theme,
      slotIdentityPieces(runner.state, shed.includeNickname),
    );
    const center = [identity, ...buildRunningSuffix(runner, shed, ctx)].join(
      " ",
    );
    const leftCenter = `${ctx.countsText}${SEGMENT_SEPARATOR}${center}`;
    const right = buildRightZone(ctx, shed);
    const fitted = fitTwoZoneLine(leftCenter, right, ctx.available);
    if (fitted !== undefined) return fitted;
  }
  const identityRoom =
    ctx.available -
    visibleWidth(ctx.countsText) -
    visibleWidth(SEGMENT_SEPARATOR);
  if (identityRoom >= 1) {
    const clipped = clipDisplayPieces(
      slotIdentityPieces(runner.state, false),
      identityRoom,
    );
    return `${ctx.countsText}${SEGMENT_SEPARATOR}${stylePieces(ctx.theme, clipped)}`;
  }
  return fitOrTruncate([ctx.countsText], ctx.countsText, ctx.available);
}

function errorSummary(state: SubagentProgressState): string {
  return state.errorText || "failed";
}

function formatRowTwoSlot(
  entry: EnrichedState,
  shed: ShedState,
  ctx: RenderContext,
  summaryCap = Number.POSITIVE_INFINITY,
): string {
  const { state } = entry;
  const glyph = styleWidgetStatus(
    ctx.theme,
    state.status,
    STATUS_ICON[state.status],
  );
  const identity = stylePieces(
    ctx.theme,
    slotIdentityPieces(state, shed.includeNickname),
  );
  if (state.status === "error") {
    const summary = clipDisplayPieces(
      [{ role: "error", text: errorSummary(state) }],
      summaryCap,
    )
      .map((piece) => piece.text)
      .join("");
    return `${glyph} ${identity} ${style(ctx.theme, "error", `(${summary})`)}`;
  }
  if (state.status === "cancelled") {
    return `${glyph} ${identity}`;
  }
  return [`${glyph} ${identity}`, ...buildRunningSuffix(entry, shed, ctx)].join(
    " ",
  );
}

function joinRowTwoSlots(
  shown: readonly EnrichedState[],
  hidden: number,
  shed: ShedState,
  ctx: RenderContext,
  summaryCap?: number,
): string {
  const parts = shown.map((entry) =>
    formatRowTwoSlot(entry, shed, ctx, summaryCap),
  );
  if (hidden > 0) parts.push(formatMoreLabel(ctx.theme, hidden));
  return parts.join(SEGMENT_SEPARATOR);
}

/**
 * Largest shared error-summary width that frees `overflow` columns, so short
 * summaries stay whole; `undefined` when the readable floor frees too few.
 */
function fitSummaryCap(
  shown: readonly EnrichedState[],
  overflow: number,
): number | undefined {
  const widths = shown
    .filter((entry) => entry.state.status === "error")
    .map((entry) => visibleWidth(errorSummary(entry.state)));
  for (
    let cap = Math.max(0, ...widths) - 1;
    cap >= MIN_ERROR_SUMMARY_WIDTH;
    cap -= 1
  ) {
    const freed = widths.reduce(
      (total, width) => total + Math.max(0, width - cap),
      0,
    );
    if (freed >= overflow) return cap;
  }
  return undefined;
}

function fitRowTwo(
  ordered: readonly EnrichedState[],
  shed: ShedState,
  ctx: RenderContext,
): string | undefined {
  const minShown = shed.allowDropSlots
    ? Math.min(1, ordered.length)
    : ordered.length;
  for (let count = ordered.length; count >= minShown; count -= 1) {
    const shown = ordered.slice(0, count);
    const hidden = ordered.length - count;
    const candidate = joinRowTwoSlots(shown, hidden, shed, ctx);
    const overflow = visibleWidth(candidate) - ctx.available;
    if (overflow <= 0) return candidate;
    if (!shed.clipErrors) continue;
    const summaryCap = fitSummaryCap(shown, overflow);
    if (summaryCap !== undefined) {
      return joinRowTwoSlots(shown, hidden, shed, ctx, summaryCap);
    }
  }
  return undefined;
}

function formatRowTwoFallback(
  ordered: readonly EnrichedState[],
  ctx: RenderContext,
): string | undefined {
  const [first] = ordered;
  if (!first) return undefined;
  const firstSlot = formatRowTwoSlot(first, FINAL_SHED, ctx);
  const hidden = ordered.length - 1;
  const suffix =
    hidden > 0
      ? `${SEGMENT_SEPARATOR}${formatMoreLabel(ctx.theme, hidden)}`
      : "";
  const suffixWidth = visibleWidth(suffix);
  return hidden > 0 && ctx.available > suffixWidth + 1
    ? `${truncateToWidth(firstSlot, ctx.available - suffixWidth, ELLIPSIS)}${suffix}`
    : truncateToWidth(`${firstSlot}${suffix}`, ctx.available, ELLIPSIS);
}

function renderEscalatedRows(
  enriched: readonly EnrichedState[],
  ctx: RenderContext,
): string[] {
  const left =
    ctx.queuedCount > 0
      ? `${ctx.countsText}${SEGMENT_SEPARATOR}${style(ctx.theme, "metadata", `q:${ctx.queuedCount}`)}`
      : ctx.countsText;
  const ordered = orderRowTwoEntries(enriched);

  // Each row sheds alone: a crowded Row 2 never costs Row 1 its clock or hint.
  const row1 =
    firstFit((shed) =>
      fitTwoZoneLine(left, buildRightZone(ctx, shed), ctx.available),
    ) ?? fitOrTruncate([left, ctx.countsText], ctx.countsText, ctx.available);
  const row2 =
    firstFit((shed) => fitRowTwo(ordered, shed, ctx)) ??
    formatRowTwoFallback(ordered, ctx);
  return row2 === undefined ? [row1] : [row1, row2];
}
