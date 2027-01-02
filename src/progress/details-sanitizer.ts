import type { Message } from "@earendil-works/pi-ai";
import type { TerminationMetadata } from "../child/termination.js";
import { truncateText } from "../output/normalize.js";
import { projectChildFailures } from "../shared/child-failure.js";
import type {
  ChildFailure,
  SingleResult,
  StreamingProgress,
  SubagentDetails,
} from "../shared/types.js";
import {
  redactSensitiveDebugMessages,
  redactSensitiveDebugString,
} from "./redaction.js";

export type DetailsOptions = {
  includeMessages?: boolean;
  recentMessages?: Message[];
};

const CHILD_FAILURE_CAUSE_MAX_CHARS = 1000;
const CHILD_FAILURE_PREVIEW_MAX_CHARS = 120;

function sanitizeProgressObject(
  progress: SingleResult["progress"],
): StreamingProgress | undefined {
  if (!progress) return undefined;
  const { activityText, activeToolActivity, lastToolPreview, toolCalls } =
    progress;
  return {
    toolCalls: toolCalls.map((tc) => ({
      id: tc.id,
      preview: tc.preview,
    })),
    ...(activityText !== undefined && { activityText }),
    ...(activeToolActivity !== undefined && { activeToolActivity }),
    ...(lastToolPreview !== undefined && { lastToolPreview }),
  };
}

function sanitizeTerminationObject(
  termination: TerminationMetadata,
): TerminationMetadata {
  const { cancelReason, terminationSignal, fallbackCause, ...termBase } =
    termination;
  return {
    ...termBase,
    ...(cancelReason !== undefined && { cancelReason }),
    ...(terminationSignal !== undefined && { terminationSignal }),
    ...(fallbackCause !== undefined && { fallbackCause }),
  };
}

function projectChildFailureText(text: string, limit: number): string {
  const collapsed = redactSensitiveDebugString(text)
    .trim()
    .replace(/\s+/g, " ");
  return truncateText(collapsed, limit);
}

function sanitizeChildFailure(failure: ChildFailure): ChildFailure {
  return {
    ...failure,
    cause: projectChildFailureText(
      failure.cause,
      CHILD_FAILURE_CAUSE_MAX_CHARS,
    ),
    ...(failure.lastToolPreview !== undefined && {
      lastToolPreview: projectChildFailureText(
        failure.lastToolPreview,
        CHILD_FAILURE_PREVIEW_MAX_CHARS,
      ),
    }),
  };
}

export function sanitizeResultDetails(
  result: SingleResult,
  includeDebugMessages: boolean,
  options: DetailsOptions | undefined,
): SingleResult {
  const includeMessages =
    includeDebugMessages && (options?.includeMessages ?? true);
  const {
    messages,
    termination,
    progress,
    stderr,
    usage,
    childFailures,
    ...core
  } = result;
  const { contextWindowTokens, ...usageBase } = usage;
  const sanitized: SingleResult = {
    ...core,
    stderr: includeDebugMessages ? stderr : "",
    usage: {
      ...usageBase,
      ...(contextWindowTokens !== undefined && { contextWindowTokens }),
    },
  };
  const progressValue = sanitizeProgressObject(progress);
  if (progressValue !== undefined) sanitized.progress = progressValue;
  const failureRecords =
    result.verdict === "failed"
      ? projectChildFailures(childFailures)?.map(sanitizeChildFailure)
      : undefined;
  if (failureRecords !== undefined) sanitized.childFailures = failureRecords;
  if (includeMessages) {
    const shown = options?.recentMessages ?? messages;
    sanitized.messages = shown && [...shown];
    if (termination)
      sanitized.termination = sanitizeTerminationObject(termination);
  }
  return sanitized;
}

export function sanitizeDetailsForDisplay(
  details: SubagentDetails,
  includeMessages = false,
): SubagentDetails {
  return {
    ...details,
    results: details.results.map((result) => {
      const sanitized = sanitizeResultDetails(
        result,
        includeMessages,
        undefined,
      );
      if (!includeMessages) return sanitized;
      return {
        ...sanitized,
        stderr: redactSensitiveDebugString(sanitized.stderr),
        ...(sanitized.messages && {
          messages: redactSensitiveDebugMessages(sanitized.messages),
        }),
      };
    }),
  } as SubagentDetails;
}
