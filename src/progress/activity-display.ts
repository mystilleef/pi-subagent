/**
 * Display-only projection of a ToolActivity chain into role-tagged pieces
 * for the live activity row. Shortens paths against the pi process working
 * directory and home; stored activity text stays in `progress-format.js`.
 */

import * as os from "node:os";
import * as path from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { normalizeSummaryValue } from "../output/normalize.js";
import type { ToolActivity } from "../shared/types.js";
import {
  clipDisplayPieces,
  type DisplayPiece,
  ELLIPSIS,
  headClip,
  piecesWidth,
  SPACE,
  tailClip,
} from "./display-pieces.js";
import {
  identityPieces,
  REDACTED_PLACEHOLDER,
  SENSITIVE_PATTERN,
} from "./progress-format.js";

const HIDDEN_TEXT = "(hidden)";
const THINKING_TEXT = "thinking";
const ACTIVITY_MARK = "›";

/** Innermost named delegate; `depth` counts hops from the root's tool. */
interface Delegate {
  agent: string;
  instanceName?: string | undefined;
  ordinal?: number | undefined;
  depth: number;
}

type ActivityDisplay =
  | { kind: "hidden" }
  | { kind: "thinking"; delegate?: Delegate | undefined }
  | {
      kind: "tool";
      delegate?: Delegate | undefined;
      tool: string;
      target?: string | undefined;
    };

const SEPARATOR: readonly DisplayPiece[] = [
  SPACE,
  { role: "mark", text: ACTIVITY_MARK },
  SPACE,
];

/** A deleted working directory or missing home throws; shortening skips it. */
function readDirectory(read: () => string): string {
  try {
    return read();
  } catch {
    return "";
  }
}

/** `target` relative to `base`, or undefined when it resolves outside. */
function pathWithin(base: string, target: string): string | undefined {
  const relative = path.posix.relative(base, target);
  return relative === ".." || relative.startsWith("../") ? undefined : relative;
}

/** Directories anchoring path shortening; either read may throw. */
export interface PathAnchors {
  readonly cwd: () => string;
  readonly home: () => string;
}

/** The pi process's own directories, read only when a path needs them. */
const PROCESS_PATH_ANCHORS: PathAnchors = {
  cwd: () => process.cwd(),
  // `HOME` first matches Node's `os.homedir()`; Bun ignores runtime changes.
  home: () => process.env["HOME"] || os.homedir(),
};

/**
 * Shortens a single-token absolute path: relative inside the anchored
 * working directory, `~`-based under home, else unchanged.
 */
function shortenPath(target: string, anchors: PathAnchors): string {
  if (!target.startsWith("/") || /\s/.test(target)) return target;
  const cwd = readDirectory(anchors.cwd);
  const inCwd = cwd ? pathWithin(cwd, target) : undefined;
  if (inCwd !== undefined) return inCwd || ".";
  const home = readDirectory(anchors.home);
  const inHome = home ? pathWithin(home, target) : undefined;
  if (inHome !== undefined) return inHome ? `~/${inHome}` : "~";
  return target;
}

/**
 * Shortens the target to fit (paths keep their tail, other text its
 * head), else drops it. The sensitive test sees the full target before
 * any shortening.
 */
function fitTarget(
  prefix: DisplayPiece[],
  target: string | undefined,
  maxChars: number,
  anchors: PathAnchors,
): DisplayPiece[] {
  if (target === undefined) return prefix;
  const room = maxChars - piecesWidth(prefix) - 1; // space before the target
  if (SENSITIVE_PATTERN.test(target)) {
    if (visibleWidth(HIDDEN_TEXT) > room) return prefix;
    return [...prefix, SPACE, { role: "inferred", text: HIDDEN_TEXT }];
  }
  const shown = shortenPath(target, anchors);
  if (visibleWidth(shown) <= room)
    return [...prefix, { role: "target", text: ` ${shown}` }];
  const clipWidth = room - 1; // the ellipsis
  if (clipWidth <= 0) return prefix;
  const isPath = !/\s/.test(shown) && shown.includes("/");
  const clipped = isPath
    ? `${ELLIPSIS}${tailClip(shown, clipWidth)}`
    : `${headClip(shown, clipWidth)}${ELLIPSIS}`;
  return [...prefix, { role: "target", text: ` ${clipped}` }];
}

/** `… › ` below the root's direct child, then `<identity> › `. */
function leadPieces(delegate: Delegate | undefined): DisplayPiece[] {
  if (!delegate) return [];
  const hint: DisplayPiece[] =
    delegate.depth > 0 ? [{ role: "mark", text: ELLIPSIS }, ...SEPARATOR] : [];
  return [
    ...hint,
    ...identityPieces(delegate.agent, delegate.instanceName, delegate.ordinal),
    ...SEPARATOR,
  ];
}

type VisibleActivity = Exclude<ActivityDisplay, { kind: "hidden" }>;

function actionPiece(described: VisibleActivity): DisplayPiece {
  return described.kind === "thinking"
    ? { role: "inferred", text: THINKING_TEXT }
    : { role: "tool", text: described.tool };
}

/** Shared width guard, redaction check, and clipping for activity projections. */
function projectActivityPieces(
  activity: ToolActivity | undefined,
  maxChars: number,
  build: (described: VisibleActivity) => DisplayPiece[],
): DisplayPiece[] {
  if (maxChars <= 0) return [];
  const described = describeActivity(activity);
  if (described.kind === "hidden")
    return clipDisplayPieces(
      [{ role: "inferred", text: HIDDEN_TEXT }],
      maxChars,
    );
  return clipDisplayPieces(build(described), maxChars);
}

/**
 * Projects a ToolActivity chain into role-tagged display pieces within a
 * visible-width budget: `[… › ][<identity> › ]<action>`, where `<action>`
 * reads `<tool>[ <target>]` or `thinking` while no tool runs. Stored text
 * stays untouched. Overflow shortens the target, then drops it, then cuts
 * the whole line. Path targets shorten against `anchors`, the pi process
 * directories by default.
 */
export function renderToolActivityPieces(
  activity: ToolActivity | undefined,
  maxChars: number,
  anchors: PathAnchors = PROCESS_PATH_ANCHORS,
): DisplayPiece[] {
  return projectActivityPieces(activity, maxChars, (described) => {
    const prefix = [...leadPieces(described.delegate), actionPiece(described)];
    return described.kind === "tool"
      ? fitTarget(prefix, described.target, maxChars, anchors)
      : prefix;
  });
}

/**
 * Projects a ToolActivity chain into its abridged leaf action within a
 * visible-width budget: `<tool>`, `thinking`, or `(hidden)`. Omits delegate
 * leads, arguments, targets, and path shortening; stored text stays untouched.
 */
export function renderToolActionPieces(
  activity: ToolActivity | undefined,
  maxChars: number,
): DisplayPiece[] {
  return projectActivityPieces(activity, maxChars, (described) => [
    actionPiece(described),
  ]);
}

/**
 * Whether `renderToolActivityPieces` output still ends in its whole action:
 * the tool, `thinking`, or `(hidden)`, plus any shortened target. Only the
 * final overflow stage, cutting the whole line, ends a non-target piece with
 * an ellipsis; the action fragment it leaves names nothing.
 */
export function keepsActivityAction(pieces: readonly DisplayPiece[]): boolean {
  const last = pieces.at(-1);
  if (last === undefined) return false;
  return last.role === "target" || !last.text.endsWith(ELLIPSIS);
}

function parseSubagentAgentName(inputSummary?: string): string | undefined {
  const match = inputSummary?.match(/^subagent:\s*(\S+)/);
  return match?.[1];
}

function toolWithTarget(
  tool: string,
  target: string,
): { tool: string; target?: string | undefined } {
  return target.trim() ? { tool, target } : { tool };
}

/**
 * Leaf tool and target, split at the summary's first `": "`. Flattened
 * hops (`tool`) carry pre-joined text whose head names the tool; a parent
 * stripped of its child keeps the child's summary, so only the remainder
 * counts as target. Unnamed delegations render as the bare tool.
 */
function parseLeafAction({ toolName, inputSummary }: ToolActivity): {
  tool: string;
  target?: string | undefined;
} {
  if (toolName === "subagent" || !inputSummary || inputSummary === toolName)
    return { tool: toolName };
  const index = inputSummary.indexOf(": ");
  const remainder = index === -1 ? inputSummary : inputSummary.slice(index + 2);
  if (toolName !== "tool") return toolWithTarget(toolName, remainder);
  if (index <= 0) return { tool: inputSummary };
  return toolWithTarget(inputSummary.slice(0, index), remainder);
}

/** Reduces a chain to its innermost named delegate and leaf action. */
function describeActivity(activity: ToolActivity | undefined): ActivityDisplay {
  if (!activity) return { kind: "thinking" };
  let leaf = activity;
  let leafDepth = 0;
  let delegate: Delegate | undefined;
  for (
    let node: ToolActivity | undefined = activity, depth = 0;
    node;
    node = node.child, depth += 1
  ) {
    leaf = node;
    leafDepth = depth;
    const agent =
      node.toolName === "subagent"
        ? parseSubagentAgentName(node.inputSummary)
        : undefined;
    if (agent)
      delegate = {
        agent,
        instanceName: node.instanceName,
        ordinal: node.ordinal,
        depth,
      };
  }
  const raw = leaf.inputSummary ?? leaf.toolName;
  if (raw === REDACTED_PLACEHOLDER) return { kind: "hidden" };
  if (
    leaf.toolName === "tool" &&
    !raw.includes(": ") &&
    SENSITIVE_PATTERN.test(raw)
  )
    return { kind: "hidden" };
  if (delegate?.depth === leafDepth) return { kind: "thinking", delegate };
  const action = parseLeafAction(leaf);
  const target =
    action.target === undefined
      ? undefined
      : normalizeSummaryValue(action.target) || undefined;
  return {
    kind: "tool",
    delegate,
    tool: normalizeSummaryValue(action.tool) || leaf.toolName,
    target,
  };
}
