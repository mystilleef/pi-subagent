/**
 * Display-only projection of a ToolActivity chain into role-tagged pieces
 * for the live activity row. Shortens paths against the pi process working
 * directory and home; stored activity text stays in `progress-format.js`.
 */

import * as os from "node:os";
import * as path from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { normalizeSummaryValue } from "../output/normalize.js";
import { SUBAGENT_TOOL_NAME, type ToolActivity } from "../shared/types.js";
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
  FLATTENED_TOOL_NAME,
  identityPieces,
  REDACTED_PLACEHOLDER,
} from "./progress-format.js";
import { SENSITIVE_PATTERN } from "./redaction.js";

const HIDDEN_TEXT = "(hidden)";
const THINKING_TEXT = "thinking";
const DELEGATION_SUMMARY_PATTERN = new RegExp(
  `^${SUBAGENT_TOOL_NAME}:\\s*(\\S+)`,
);
/** Separates an agent from the delegate or action it leads to. */
export const ACTIVITY_MARK = "›";

/**
 * Innermost named delegate. `depth` counts every hop from the root's tool;
 * `level` counts only named agents, the root holding level 1. A delegate the
 * root launched has no `parentAgent`.
 */
interface Delegate {
  agent: string;
  instanceName?: string | undefined;
  ordinal?: number | undefined;
  depth: number;
  level: number;
  parentAgent?: string | undefined;
}

/** A chain's action and current agent; no delegate means the root itself. */
export type ActivityDisplay =
  | { kind: "hidden" | "thinking"; delegate?: Delegate | undefined }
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

/** The action alone: `<tool>`, `thinking`, or `(hidden)`, without its target. */
export function actionPiece(described: ActivityDisplay): DisplayPiece {
  if (described.kind === "tool") return { role: "tool", text: described.tool };
  return {
    role: "inferred",
    text: described.kind === "hidden" ? HIDDEN_TEXT : THINKING_TEXT,
  };
}

/**
 * Projects a ToolActivity chain into role-tagged display pieces within a
 * visible-width budget: `[… › ][<identity> › ]<action>`, where `<action>`
 * reads `<tool>[ <target>]` or `thinking` without a tool to show. Stored text
 * stays untouched. Overflow shortens the target, then drops it, then cuts
 * the whole line. Path targets shorten against `anchors`, the pi process
 * directories by default.
 */
export function renderToolActivityPieces(
  activity: ToolActivity | undefined,
  maxChars: number,
  anchors: PathAnchors = PROCESS_PATH_ANCHORS,
): DisplayPiece[] {
  const described = describeActivity(activity);
  const action = actionPiece(described);
  if (described.kind === "hidden") return clipDisplayPieces([action], maxChars);
  const prefix = [...leadPieces(described.delegate), action];
  return clipDisplayPieces(
    described.kind === "tool"
      ? fitTarget(prefix, described.target, maxChars, anchors)
      : prefix,
    maxChars,
  );
}

function parseSubagentAgentName(inputSummary?: string): string | undefined {
  const match = inputSummary?.match(DELEGATION_SUMMARY_PATTERN);
  return match?.[1];
}

/**
 * Leaf tool and target, split at the summary's first `": "`. Flattened
 * hops carry pre-joined text whose head names the tool; a parent
 * stripped of its child keeps the child's summary, so only the remainder
 * counts as target. Unnamed delegations render as the bare tool.
 */
function parseLeafAction({ toolName, inputSummary }: ToolActivity): {
  tool: string;
  target?: string;
} {
  if (
    toolName === SUBAGENT_TOOL_NAME ||
    !inputSummary ||
    inputSummary === toolName
  )
    return { tool: toolName };
  const index = inputSummary.indexOf(": ");
  const target = index === -1 ? inputSummary : inputSummary.slice(index + 2);
  if (toolName !== FLATTENED_TOOL_NAME) return { tool: toolName, target };
  if (index <= 0) return { tool: inputSummary };
  return { tool: inputSummary.slice(0, index), target };
}

/**
 * Reduces a chain to its innermost named delegate and leaf action. Unnamed
 * `subagent` hops count as tools, so they never advance the level.
 */
export function describeActivity(
  activity: ToolActivity | undefined,
): ActivityDisplay {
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
      node.toolName === SUBAGENT_TOOL_NAME
        ? parseSubagentAgentName(node.inputSummary)
        : undefined;
    if (agent)
      delegate = {
        agent,
        instanceName: node.instanceName,
        ordinal: node.ordinal,
        depth,
        level: (delegate?.level ?? 1) + 1,
        parentAgent: delegate?.agent,
      };
  }
  const raw = leaf.inputSummary ?? leaf.toolName;
  if (
    raw === REDACTED_PLACEHOLDER ||
    (leaf.toolName === FLATTENED_TOOL_NAME &&
      !raw.includes(": ") &&
      SENSITIVE_PATTERN.test(raw))
  )
    return { kind: "hidden", delegate };
  if (delegate?.depth === leafDepth) return { kind: "thinking", delegate };
  const { tool, target = "" } = parseLeafAction(leaf);
  return {
    kind: "tool",
    delegate,
    tool: normalizeSummaryValue(tool) || leaf.toolName,
    target: normalizeSummaryValue(target) || undefined,
  };
}
