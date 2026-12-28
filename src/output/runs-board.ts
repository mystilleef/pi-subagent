import { Box, type Component, Text } from "@earendil-works/pi-tui";
import {
  clipDisplayPieces,
  type DisplayPiece,
  SPACE,
} from "../progress/display-pieces.js";
import { formatCost, formatHeaderStats } from "../progress/progress-format.js";
import type {
  ProgressStatus,
  SubagentProgressState,
} from "../progress/progress-state.js";
import { plural } from "../shared/plural.js";
import type {
  SessionUsageQueryResult,
  UsageInstanceNode,
} from "../shared/types.js";
import { isNonEmptyString } from "../shared/usage-validation.js";
import { style } from "./semantic-style.js";
import {
  createDescendantTally,
  formatSessionHeader,
  formatSubagentTitle,
  makeSectionHeader,
  renderStatusCard,
  type StatusCardOptions,
  type SubagentTheme,
} from "./ui.js";

const BODY_PREVIEW_MAX = 120;

/**
 * `/jobs` body from the first non-blank source: final output, error text,
 * task preview. Roles follow the source, never job status, so each source
 * reads as it does on progress cards. No source leaves the card's
 * `(no output)` fallback.
 */
function selectRunsBoardBody(state: SubagentProgressState): DisplayPiece[] {
  if (isNonEmptyString(state.finalOutput))
    return [{ role: "output", text: state.finalOutput }];
  if (isNonEmptyString(state.errorText))
    return [{ role: "error", text: state.errorText }];
  if (isNonEmptyString(state.taskPreview))
    return [
      { role: "taskLabel", text: "task:" },
      SPACE,
      { role: "taskPreview", text: state.taskPreview },
    ];
  return [];
}

function renderJobCard(
  state: SubagentProgressState,
  theme: SubagentTheme,
  usageInstance?: UsageInstanceNode,
): Box {
  const title = formatSubagentTitle(
    state.agent,
    state.instanceName,
    theme,
    state.ordinal,
  );
  const options: StatusCardOptions = {
    status: state.status,
    title,
    metadata: formatHeaderStats(state),
    body: clipDisplayPieces(selectRunsBoardBody(state), BODY_PREVIEW_MAX),
  };
  // A running subtree's cost stays partial; only settled jobs report it.
  const tally = createDescendantTally(usageInstance, theme, {
    includeRunCost: state.status !== "running",
  });
  if (tally) options.tally = tally;
  if (state.modelDisplay) options.footer = state.modelDisplay;
  return renderStatusCard(options, theme);
}

/** Ledger data the `/jobs` board renders beside progress state. */
export interface RunsBoardUsage {
  session: SessionUsageQueryResult;
  /** Ledger subtree per job `requestId`; jobs without one show no run cost. */
  instances: ReadonlyMap<string, UsageInstanceNode>;
}

function sortByStartTimeDesc(
  a: SubagentProgressState,
  b: SubagentProgressState,
): number {
  return b.startTime - a.startTime;
}

/** Ordered section definitions: label → status filter for the runs board. */
const BOARD_SECTIONS: [string, ProgressStatus][] = [
  ["ACTIVE", "running"],
  ["FAILED", "error"],
  ["UNFAVORABLE", "unfavorable"],
  ["CANCELLED", "cancelled"],
  ["SUCCEEDED", "success"],
];

// Jobs render in status-specific sections, each sorted by `startTime` descending.
// Status icons preserve the existing /jobs contract for running and cancelled jobs.
export function renderRunsBoard(
  states: SubagentProgressState[],
  theme: SubagentTheme,
  width = 80,
  usage?: RunsBoardUsage,
): Component {
  if (states.length === 0) {
    return new Text(
      style(theme, "boardText", "No /run jobs in this session."),
      0,
      0,
    );
  }
  const grouped = new Map<ProgressStatus, SubagentProgressState[]>();
  for (const s of states) {
    const bucket = grouped.get(s.status);
    if (bucket) bucket.push(s);
    else grouped.set(s.status, [s]);
  }
  for (const bucket of grouped.values()) bucket.sort(sortByStartTimeDesc);
  const box = new Box(0, 0);
  if (usage) {
    const { runs, rollup } = usage.session;
    const header = formatSessionHeader(
      theme,
      plural(runs.length, "run"),
      plural(rollup.instances, "instance"),
      formatCost(rollup.usage.cost),
    );
    box.addChild(new Text(header, 0, 0));
  }
  const addSection = (
    label: string,
    sectionStates: SubagentProgressState[],
  ) => {
    if (sectionStates.length === 0) return;
    box.addChild(makeSectionHeader(label, sectionStates.length, width, theme));
    for (const state of sectionStates)
      box.addChild(
        renderJobCard(state, theme, usage?.instances.get(state.requestId)),
      );
  };
  for (const [label, status] of BOARD_SECTIONS)
    addSection(label, grouped.get(status) ?? []);
  return box;
}
