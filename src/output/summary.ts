import { SEGMENT_SEPARATOR } from "../progress/display-pieces.js";
import { FAILED_TOOL_RESULT_PREFIX } from "../shared/child-failure.js";
import { plural } from "../shared/plural.js";
import type { ChildFailure, SingleResult } from "../shared/types.js";
import { normalizeTerminalSentence } from "./normalize.js";

export const FEEDBACK_UI_SUMMARY_MAX_CHARS = 120;

const FEEDBACK_UI_GENERIC_CANDIDATES = new Set([
  "cause",
  "done",
  "next",
  "output",
  "project summary",
  "result",
  "status",
  "success",
  "summary",
  "verification",
]);

const FEEDBACK_UI_LABEL_PATTERN =
  /^\s*(project summary|result|summary|status|output|message|error|check):\s*/i;

export function getResultDisplayBody(
  result: Pick<SingleResult, "verdict" | "outcome" | "finalOutput">,
): string {
  const output = result.finalOutput ?? "";
  if (output.trim()) return output;
  const outcome = result.outcome?.trim();
  if (
    (result.verdict === "favorable" || result.verdict === "unfavorable") &&
    outcome
  ) {
    return `(no result text) ${outcome}`;
  }
  return output;
}

export function formatSubagentResultForParent(result: SingleResult): string {
  const body = getResultDisplayBody(result);
  return result.thinkingWarning
    ? `[thinking] ${result.thinkingWarning}\n\n${body}`
    : body;
}

export function formatSubagentFailureForParent(
  errorMessage: string,
  result?: SingleResult,
): string {
  if (!result) return errorMessage;
  const formatted = formatSubagentResultForParent(result);
  const prefix = `${FAILED_TOOL_RESULT_PREFIX} ${errorMessage}`;
  const base = formatted.trim() ? `${prefix}\n\n${formatted}` : prefix;
  const section = formatNestedFailures(result.childFailures);
  return section ? `${base}\n\n${section}` : base;
}

function formatNestedFailures(
  failures: readonly ChildFailure[] | undefined,
): string | undefined {
  if (!failures?.length) return undefined;
  return `Nested failure:\n${failures.map(formatChildFailure).join("\n")}`;
}

function formatChildFailure(failure: ChildFailure): string {
  const identity = [
    failure.agent,
    failure.ordinal !== undefined ? `#${failure.ordinal}` : undefined,
    failure.instanceName,
  ]
    .filter((part): part is string => part !== undefined)
    .join(" ");
  const metadata = [
    `exit ${failure.exitCode}`,
    plural(failure.turns, "turn"),
    failure.stopReason ? `stop reason ${failure.stopReason}` : undefined,
    failure.lastToolPreview
      ? `last tool ${failure.lastToolPreview}`
      : undefined,
    failure.durationMs !== undefined ? `${failure.durationMs}ms` : undefined,
  ].filter((part): part is string => part !== undefined);
  const bullet = `- ${identity} (${metadata.join(SEGMENT_SEPARATOR)})`;
  const cause = failure.cause.trim();
  return cause ? `${bullet}\n  cause: ${cause}` : bullet;
}

export function summarizeFeedbackUiFinalOutput(
  finalOutput: string,
  outcome?: string,
): string {
  if (outcome?.trim()) {
    return normalizeTerminalSentence(
      outcome,
      FEEDBACK_UI_SUMMARY_MAX_CHARS,
    ).toLowerCase();
  }
  const candidates = finalOutput
    .split(/\r?\n|(?<=[.!?])\s+/)
    .map((candidate) => normalizeFeedbackUiSummaryCandidate(candidate))
    .filter(({ text }) => hasSummaryValue(text));
  const selected = candidates.find(({ label }) => label) ?? candidates[0];
  return (selected?.text ?? "completed task").toLowerCase();
}

type FeedbackUiSummaryCandidate = {
  text: string;
  label: string | null;
};

function normalizeFeedbackUiSummaryCandidate(
  candidate: string,
): FeedbackUiSummaryCandidate {
  const label =
    candidate.match(FEEDBACK_UI_LABEL_PATTERN)?.[1]?.toLowerCase() ?? null;
  const text = normalizeTerminalSentence(
    candidate,
    FEEDBACK_UI_SUMMARY_MAX_CHARS,
  );
  return { text, label };
}

function hasSummaryValue(candidate: string): boolean {
  const normalized = candidate.toLowerCase();
  return (
    !!normalized &&
    !FEEDBACK_UI_GENERIC_CANDIDATES.has(normalized) &&
    /[a-z]/i.test(candidate) &&
    /\s/.test(candidate)
  );
}
