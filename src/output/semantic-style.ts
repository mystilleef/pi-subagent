import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { MarkdownTheme } from "@earendil-works/pi-tui";
import type { DisplayPiece } from "../progress/display-pieces.js";
import {
  formatStatusCount,
  SEGMENT_SEPARATOR,
} from "../progress/progress-format.js";
import {
  type ProgressStatus,
  STATUS_BG,
  STATUS_COLOR,
  STATUS_ICON,
} from "../progress/progress-state.js";

/** Pi's `Theme` narrowed to the methods subagent renderers call. */
export type SubagentTheme = Pick<
  Theme,
  "fg" | "bg" | "bold" | "italic" | "underline" | "strikethrough"
>;

interface RoleStyle {
  color: ThemeColor;
  bold?: true;
  italic?: true;
}

/**
 * Single source of every card, board, activity, and tool-call style.
 * Roles sharing a style stay separate so each restyles with one edit.
 */
const ROLE_STYLES = {
  agent: { color: "toolTitle", bold: true },
  ordinal: { color: "dim" },
  instance: { color: "accent", italic: true },
  statusLabel: { color: "muted" },
  metadata: { color: "dim" },
  footer: { color: "dim" },
  mark: { color: "dim" },
  tool: { color: "text", bold: true },
  target: { color: "dim" },
  inferred: { color: "dim", italic: true },
  taskLabel: { color: "muted", bold: true },
  taskPreview: { color: "muted", italic: true },
  heading: { color: "muted", bold: true },
  ruler: { color: "dim" },
  boardText: { color: "muted" },
  callIdentity: { color: "toolTitle", bold: true },
  callPlaceholder: { color: "accent" },
  callScope: { color: "muted" },
  callArgs: { color: "dim" },
  tally: { color: "muted" },
  tallyDelimiter: { color: "dim" },
  output: { color: "toolOutput" },
  error: { color: "error" },
  warning: { color: "warning" },
  widgetCancelled: { color: "muted" },
  hint: { color: "dim" },
} as const satisfies Record<string, RoleStyle>;

export type StyleRole = keyof typeof ROLE_STYLES;

/** Styles text by semantic role: modifiers inside, theme color outside. */
export function style(
  theme: SubagentTheme,
  role: StyleRole,
  text: string,
): string {
  const spec: RoleStyle = ROLE_STYLES[role];
  const weighted = spec.bold ? theme.bold(text) : text;
  return theme.fg(spec.color, spec.italic ? theme.italic(weighted) : weighted);
}

/** Joins pieces, each styled by its role; `plain` pieces stay unstyled. */
export function stylePieces(
  theme: SubagentTheme,
  pieces: readonly DisplayPiece[],
): string {
  return pieces
    .map((piece) =>
      piece.role === "plain"
        ? piece.text
        : style(theme, piece.role, piece.text),
    )
    .join("");
}

/** Status glyph in its status color. */
export function styleStatusGlyph(
  theme: SubagentTheme,
  status: ProgressStatus,
): string {
  return theme.fg(STATUS_COLOR[status], STATUS_ICON[status]);
}

/** Status glyph and count in its status color, e.g. `✓1`. */
export function styleStatusCount(
  theme: SubagentTheme,
  status: ProgressStatus,
  count: number,
): string {
  return theme.fg(STATUS_COLOR[status], formatStatusCount(status, count));
}

/** Card background line for a status. */
export function styleBackground(
  theme: SubagentTheme,
  status: ProgressStatus,
  line: string,
): string {
  return theme.bg(STATUS_BG[status], line);
}

/** Severity levels for the widget's 1-cell left accent bar. */
export type WidgetBarSeverity =
  "error" | "warning" | "running" | "cancelled" | "success";

const WIDGET_BAR_GLYPH = "▎";

const WIDGET_BAR_COLOR = {
  error: STATUS_COLOR.error,
  warning: ROLE_STYLES.warning.color,
  running: STATUS_COLOR.running,
  cancelled: ROLE_STYLES.widgetCancelled.color,
  success: STATUS_COLOR.success,
} as const satisfies Record<WidgetBarSeverity, ThemeColor>;

/** 1-cell left bar colored by widget severity. */
export function styleWidgetBar(
  theme: SubagentTheme,
  severity: WidgetBarSeverity,
): string {
  return theme.fg(WIDGET_BAR_COLOR[severity], WIDGET_BAR_GLYPH);
}

/** Widget status text using `widgetCancelled` (muted) for cancelled jobs. */
export function styleWidgetStatus(
  theme: SubagentTheme,
  status: ProgressStatus,
  text: string,
): string {
  return status === "cancelled"
    ? style(theme, "widgetCancelled", text)
    : theme.fg(STATUS_COLOR[status], text);
}

/** Width-fitted plain tally: `tally` segments joined by `tallyDelimiter`. */
export function styleTally(theme: SubagentTheme, tally: string): string {
  return tally
    .split(SEGMENT_SEPARATOR)
    .map((segment) => style(theme, "tally", segment))
    .join(style(theme, "tallyDelimiter", SEGMENT_SEPARATOR));
}

/** Result markdown theme built from pi's own modifiers. */
export function makeMarkdownTheme(theme: SubagentTheme): MarkdownTheme {
  const fg = (color: ThemeColor) => (text: string) => theme.fg(color, text);
  return {
    heading: fg("mdHeading"),
    link: fg("mdLink"),
    linkUrl: fg("mdLinkUrl"),
    code: fg("mdCode"),
    codeBlock: fg("mdCodeBlock"),
    codeBlockBorder: fg("mdCodeBlockBorder"),
    quote: fg("mdQuote"),
    quoteBorder: fg("mdQuoteBorder"),
    hr: fg("mdHr"),
    listBullet: fg("mdListBullet"),
    bold: (text) => theme.bold(text),
    italic: (text) => theme.italic(text),
    strikethrough: (text) => theme.strikethrough(text),
    underline: (text) => theme.underline(text),
  };
}
