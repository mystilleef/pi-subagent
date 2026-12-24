/**
 * Focused overlay inspector over the latest batch's live progress cards.
 */

import {
  type ExtensionContext,
  keyHint,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type KeybindingsManager,
  type KeyId,
  matchesKey,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { ELLIPSIS } from "../progress/display-pieces.js";
import { renderProgressBox } from "../progress/progress.js";
import { SEGMENT_SEPARATOR } from "../progress/progress-format.js";
import {
  getLatestBatchProgressStates,
  getSettledAt,
  type SubagentProgressState,
} from "../progress/progress-state.js";
import { formatBatchCounts } from "./jobs-counts.js";
import type { SubagentTheme } from "./semantic-style.js";

const HEADER_ROWS = 1;
const OVERLAY_HEIGHT_PERCENT = 80;
const OVERLAY_OPTIONS = {
  width: "100%",
  maxHeight: `${OVERLAY_HEIGHT_PERCENT}%`,
} as const;

type InspectorDone = (result: undefined) => void;

class JobsInspector implements Component {
  private readonly tui: TUI;
  private readonly theme: SubagentTheme;
  private readonly keybindings: KeybindingsManager;
  private readonly done: InspectorDone;
  private readonly userKey: KeyId | undefined;
  private offset = 0;
  private contentRows = 0;

  constructor(
    tui: TUI,
    theme: SubagentTheme,
    keybindings: KeybindingsManager,
    done: InspectorDone,
    userKey?: KeyId,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.done = done;
    this.userKey = userKey;
  }

  invalidate(): void {}

  render(width: number): readonly string[] {
    const states = getLatestBatchProgressStates();
    const header = this.renderHeader(states, width);
    const content = this.renderCards(states, width);
    this.contentRows = content.length;
    const visibleRows = this.visibleContentRows();
    this.offset = clampOffset(this.offset, content.length, visibleRows);
    const visible = content.slice(this.offset, this.offset + visibleRows);
    return [header, ...visible];
  }

  handleInput(data: string): void {
    if (
      (this.userKey !== undefined && matchesKey(data, this.userKey)) ||
      this.keybindings.matches(data, "tui.select.cancel")
    ) {
      this.done(undefined);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.up")) {
      this.scrollBy(-1);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.down")) {
      this.scrollBy(1);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.pageUp")) {
      this.scrollBy(-this.visibleContentRows());
      return;
    }
    if (this.keybindings.matches(data, "tui.select.pageDown")) {
      this.scrollBy(this.visibleContentRows());
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.tui.mode !== "fullscreen" || event.type !== "wheel")
      return undefined;
    this.scrollBy(event.wheelDelta ?? 0);
    return { handled: true };
  }

  private renderHeader(
    states: readonly SubagentProgressState[],
    width: number,
  ): string {
    const counts = formatBatchCounts(states, this.theme);
    const hint = keyHint("tui.select.cancel", "close");
    const header = counts ? `${counts}${SEGMENT_SEPARATOR}${hint}` : hint;
    return truncateToWidth(header, width, ELLIPSIS);
  }

  private renderCards(
    states: readonly SubagentProgressState[],
    width: number,
  ): readonly string[] {
    return orderCards(states).flatMap((state) =>
      renderProgressBox(state, { expanded: true }, this.theme, width).render(
        width,
      ),
    );
  }

  private visibleContentRows(): number {
    const cap = Math.max(
      1,
      Math.floor((this.tui.terminal.rows * OVERLAY_HEIGHT_PERCENT) / 100),
    );
    return Math.max(0, cap - HEADER_ROWS);
  }

  private scrollBy(delta: number): void {
    this.offset = clampOffset(
      this.offset + delta,
      this.contentRows,
      this.visibleContentRows(),
    );
  }
}

/**
 * Puts live work first: running roots keep their ascending start order, then
 * settled roots follow, latest settlement first.
 */
function orderCards(
  states: readonly SubagentProgressState[],
): readonly SubagentProgressState[] {
  const running = states.filter((state) => state.status === "running");
  const settled = states
    .filter((state) => state.status !== "running")
    .sort((a, b) => getSettledAt(b) - getSettledAt(a));
  return [...running, ...settled];
}

function clampOffset(
  offset: number,
  contentRows: number,
  visibleRows: number,
): number {
  return Math.min(Math.max(0, offset), Math.max(0, contentRows - visibleRows));
}

let inspectorOpen = false;

/**
 * Open the latest-batch inspector as one focused overlay. A second call
 * while one is open does nothing; with no latest batch, notifies instead.
 * When given, `userKey` also closes the focused inspector.
 */
export async function openJobsInspector(
  ctx: ExtensionContext,
  userKey?: KeyId,
): Promise<void> {
  if (inspectorOpen) return;
  if (getLatestBatchProgressStates().length === 0) {
    ctx.ui.notify("No /run jobs in this session.");
    return;
  }
  inspectorOpen = true;
  try {
    await ctx.ui.custom<undefined>(
      (tui, theme, keybindings, done) =>
        new JobsInspector(tui, theme, keybindings, done, userKey),
      { overlay: true, overlayOptions: OVERLAY_OPTIONS },
    );
  } finally {
    inspectorOpen = false;
  }
}
