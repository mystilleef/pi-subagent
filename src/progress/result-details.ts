import { AGENT_FAILED_PREFIX } from "../child/complete-outcome.js";
import {
  formatSubagentResultForParent,
  summarizeFeedbackUiFinalOutput,
} from "../output/summary.js";
import {
  NO_OUTPUT_TEXT,
  type SingleResult,
  type SubagentDetails,
  type SubagentToolResult,
  TOOL_RESULT_FAILED_MESSAGE,
  type ToolActivity,
} from "../shared/types.js";
import { firstValidOrdinal } from "../shared/value-guards.js";
import {
  extractProgressFromDetails,
  getProgressState,
  patchProgressState,
  type SubagentProgressState,
} from "./progress.js";
import { FLATTENED_TOOL_NAME, renderToolActivity } from "./progress-format.js";

export function createSubagentError(result: SingleResult): Error {
  const formatted = formatSubagentResultForParent(result);
  const errorMessage = result.errorMessage?.trim();
  if (errorMessage && errorMessage !== TOOL_RESULT_FAILED_MESSAGE) {
    const message = errorMessage.startsWith(AGENT_FAILED_PREFIX)
      ? errorMessage
      : `Agent ${result.stopReason || "failed"}: ${errorMessage}`;
    return new Error(message);
  }
  const crashOutput =
    result.exitCode !== 0 && result.stderr.trim() ? result.stderr : "";
  const msg =
    crashOutput ||
    formatted ||
    result.stderr ||
    errorMessage ||
    result.finalOutput ||
    NO_OUTPUT_TEXT;
  return new Error(`Agent ${result.stopReason || "failed"}: ${msg}`);
}

export function getLatestResult(
  details: SubagentDetails,
): SingleResult | undefined {
  return details.results[0];
}

export function patchProgressFromDetails(
  requestId: string,
  details: SubagentDetails,
  seenToolCallIds: Set<string>,
): void {
  const latestResult = getLatestResult(details);
  const { newToolCallIds, activityText, activeToolActivity } =
    extractProgressFromDetails(details, seenToolCallIds);
  const current = getProgressState(requestId);
  if (!current) return;
  const patch: Partial<SubagentProgressState> = {
    toolCount: current.toolCount + newToolCallIds.length,
  };
  if (latestResult?.progress) {
    const nextActivity: ToolActivity | undefined =
      activeToolActivity ??
      (activityText
        ? { toolName: FLATTENED_TOOL_NAME, inputSummary: activityText }
        : undefined);
    patch.activeToolActivity = nextActivity;
    patch.lastToolPreview = renderToolActivity(nextActivity);
  }
  if (latestResult?.usage) {
    patch.inputTokens = latestResult.usage.input;
    patch.outputTokens = latestResult.usage.output;
    patch.contextTokens = latestResult.usage.contextTokens;
    patch.contextWindowTokens = latestResult.usage.contextWindowTokens;
  }
  if (latestResult?.model?.trim()) {
    patch.modelDisplay = latestResult.model;
  }
  if (current.ordinal === undefined) {
    const ordinal = firstValidOrdinal(
      latestResult?.ordinal,
      details.usageTree?.ordinal,
    );
    if (ordinal !== undefined) patch.ordinal = ordinal;
  }
  patchProgressState(requestId, patch);
}

export function getFeedbackSummaryText(result: SubagentToolResult): string {
  const latestResult = getLatestResult(result.details);
  const rawFinalOutput = latestResult?.finalOutput ?? "";
  const outcome = latestResult?.outcome;
  if (!outcome?.trim() && !rawFinalOutput.trim()) {
    return NO_OUTPUT_TEXT;
  }
  return summarizeFeedbackUiFinalOutput(rawFinalOutput, outcome);
}
