import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  getRunQueueSnapshot,
  type RunQueueSnapshot,
} from "../orchestration/run-queue.js";
import {
  isStatusOnlyFailure,
  isStatusOnlySuccess,
  normalizeSummaryValue,
  normalizeTerminalSentence,
} from "../output/normalize.js";
import { summarizeFeedbackUiFinalOutput } from "../output/summary.js";
import type { ToolActivity } from "../shared/types.js";

export type ThemeBg = "toolPendingBg" | "toolSuccessBg" | "toolErrorBg";

export type ProgressStatus =
  "running" | "success" | "unfavorable" | "error" | "cancelled";

export const STATUS_COLOR: Record<ProgressStatus, ThemeColor> = {
  success: "success",
  unfavorable: "warning",
  error: "error",
  cancelled: "error",
  running: "accent",
};

export const STATUS_ICON: Record<ProgressStatus, string> = {
  success: "✓",
  unfavorable: "△",
  error: "✗",
  cancelled: "⊘",
  running: "⟳",
};

/** Order status counts render in, from settled outcomes to live work. */
export const STATUS_COUNT_ORDER = [
  "success",
  "unfavorable",
  "error",
  "cancelled",
  "running",
] as const satisfies readonly ProgressStatus[];

export const STATUS_BG: Record<ProgressStatus, ThemeBg> = {
  success: "toolSuccessBg",
  unfavorable: "toolPendingBg",
  error: "toolErrorBg",
  cancelled: "toolErrorBg",
  running: "toolPendingBg",
};

export interface SubagentProgressState {
  requestId: string;
  agent: string;
  instanceName?: string | undefined;
  ordinal?: number | undefined;
  taskPreview: string;
  status: ProgressStatus;
  startTime: number;
  lastUpdatedAt?: number | undefined;
  durationMs?: number | undefined;
  activeToolActivity?: ToolActivity | undefined;
  lastToolPreview?: string | undefined;
  toolCount: number;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  contextTokens?: number | undefined;
  contextWindowTokens?: number | undefined;
  modelDisplay?: string | undefined;
  finalOutput?: string | undefined;
  errorText?: string | undefined;
}

export interface LatestBatchProgressSnapshot {
  readonly states: SubagentProgressState[];
  readonly openedAt: number;
  readonly endedAt: number | undefined;
  readonly pendingCount: number;
  readonly droppedCount: number;
}

interface LatestBatch {
  openedAt: number;
  /** Explicit, so equal timestamps cannot pull roots from an earlier batch. */
  requestIds: Set<string>;
  /** Queue totals at the opening; only later changes belong to this batch. */
  queueAtOpen: RunQueueSnapshot;
}

const store = new Map<string, SubagentProgressState>();

/** Request IDs whose terminal result message has actually posted. */
const postedResultIds = new Set<string>();

/** The latest continuous busy stretch. */
let latestBatch: LatestBatch | undefined;

/** Record that the terminal result message for a request has posted. */
export function markProgressResultPosted(requestId: string): void {
  postedResultIds.add(requestId);
}

/** Whether the terminal result message for a request has posted. */
export function hasProgressResultPosted(requestId: string): boolean {
  return postedResultIds.has(requestId);
}

/** Whether any root runs or any queued task waits or launches. */
function isBusy(queue: RunQueueSnapshot): boolean {
  return (
    queue.pendingCount > 0 ||
    queue.launchInFlight ||
    [...store.values()].some((state) => state.status === "running")
  );
}

export function createProgressState(
  requestId: string,
  agent: string,
  task: string,
  instanceName?: string,
  ordinal?: number,
): void {
  const startTime = Date.now();
  const queue = getRunQueueSnapshot();
  if (!isBusy(queue)) {
    latestBatch = {
      openedAt: startTime,
      requestIds: new Set(),
      queueAtOpen: queue,
    };
  }
  latestBatch?.requestIds.add(requestId);
  store.set(requestId, {
    requestId,
    agent,
    instanceName,
    ordinal,
    taskPreview: makeTaskPreview(task),
    status: "running",
    startTime,
    lastUpdatedAt: startTime,
    toolCount: 0,
  });
}

export function getProgressState(
  requestId: string,
): SubagentProgressState | undefined {
  return store.get(requestId);
}
export function getAllProgressStates(): SubagentProgressState[] {
  return [...store.values()].sort((a, b) => b.startTime - a.startTime);
}

/** Return latest-batch states in ascending `startTime` order. */
export function getLatestBatchProgressStates(): SubagentProgressState[] {
  const states = getLatestBatchProgressSnapshot()?.states ?? [];
  return states.sort((a, b) => a.startTime - b.startTime);
}

/** Settlement timestamp of a root no longer running. */
export function getSettledAt(state: SubagentProgressState): number {
  return state.startTime + (state.durationMs ?? 0);
}

/** Latest batch with its queue activity; `endedAt` stays unset while busy. */
export function getLatestBatchProgressSnapshot():
  | LatestBatchProgressSnapshot
  | undefined {
  if (latestBatch === undefined) return undefined;
  const { openedAt, requestIds, queueAtOpen } = latestBatch;
  const queue = getRunQueueSnapshot();
  const states = [...requestIds].flatMap((id) => store.get(id) ?? []);
  let endedAt: number | undefined;
  if (!isBusy(queue)) {
    const eventTimes = states.map(getSettledAt);
    // An unchanged time belongs to an earlier batch, even if the clock stepped
    // back since.
    if (queue.lastEventAt !== queueAtOpen.lastEventAt) {
      eventTimes.push(queue.lastEventAt);
    }
    endedAt = Math.max(openedAt, ...eventTimes);
  }
  return {
    states,
    openedAt,
    endedAt,
    pendingCount: queue.pendingCount,
    droppedCount: queue.droppedCount - queueAtOpen.droppedCount,
  };
}

type ProgressTransientFields = Pick<
  SubagentProgressState,
  "activeToolActivity" | "lastToolPreview"
>;

function stripTransientFields(
  merged: SubagentProgressState,
): Omit<SubagentProgressState, keyof ProgressTransientFields> {
  const { activeToolActivity, lastToolPreview, ...base } = merged;
  return base;
}

export function patchProgressState(
  requestId: string,
  patch: Partial<SubagentProgressState>,
): void {
  const state = store.get(requestId);
  if (!state) return;
  const merged: SubagentProgressState = { ...state, ...patch };
  if (merged.modelDisplay === undefined || merged.modelDisplay === "") {
    delete merged.modelDisplay;
  }
  if (state.status !== "running") {
    store.set(requestId, stripTransientFields(merged));
    return;
  }
  store.set(requestId, { ...merged, lastUpdatedAt: Date.now() });
}

function storeTerminalProgressState(
  requestId: string,
  patch: Partial<SubagentProgressState>,
): void {
  const state = store.get(requestId);
  if (!state) return;
  const durationMs = state.durationMs ?? Date.now() - state.startTime;
  store.set(requestId, {
    ...stripTransientFields({ ...state, ...patch }),
    durationMs,
  });
}

export function finalizeProgressState(
  requestId: string,
  finalOutput: string,
  outcome?: string,
  status: "success" | "unfavorable" = "success",
): void {
  storeTerminalProgressState(requestId, {
    status,
    finalOutput: makeProgressFinalOutput(finalOutput, outcome),
  });
}

export function failProgressState(requestId: string, errorText: string): void {
  const sentence = deriveFailureTerminalSentence(errorText);
  storeTerminalProgressState(requestId, {
    status: "error",
    errorText: sentence,
  });
}

export function cancelProgressState(requestId: string, reason?: string): void {
  storeTerminalProgressState(requestId, {
    status: "cancelled",
    errorText: reason ? normalizeTerminalSentence(reason) : undefined,
  });
}

export function clearProgressState(requestId: string): void {
  latestBatch?.requestIds.delete(requestId);
  store.delete(requestId);
  postedResultIds.delete(requestId);
}
export function resetProgressStore(): void {
  store.clear();
  postedResultIds.clear();
  latestBatch = undefined;
}

export function makeTaskPreview(task: string): string {
  const flat = normalizeSummaryValue(task);
  return flat || "(agent default)";
}

function makeProgressFinalOutput(
  finalOutput: string,
  outcome?: string,
): string {
  const summary = summarizeFeedbackUiFinalOutput(finalOutput, outcome);
  if (isStatusOnlySuccess(summary)) return "completed task";
  return summary;
}

function deriveFailureTerminalSentence(errorText: string): string {
  const source = extractProgressSemanticErrorLine(errorText);
  if (!source || source === "Large unstructured error output omitted.")
    return source;
  const normalized = normalizeTerminalSentence(source);
  if (!normalized || isStatusOnlyFailure(normalized)) return "task failed";
  return normalized;
}

function extractProgressSemanticErrorLine(errorText: string): string {
  const lines = errorText
    .split(/\r?\n/)
    .map((line) => normalizeSummaryValue(line))
    .filter(Boolean);
  const statusLine = lines.find((line) =>
    /^(?:status|error|check):\s+/i.test(line),
  );
  if (statusLine) return statusLine;
  const semanticLine = lines.find((line) =>
    isMeaningfulProgressErrorLine(line),
  );
  return semanticLine ?? "Large unstructured error output omitted.";
}

function isMeaningfulProgressErrorLine(line: string): boolean {
  if (/^(?:at\s+|traceback\b|stack\b|\{|")/i.test(line)) return false;
  if (/^(?:debug|info|warn|warning|stderr|stdout|raw log):\s*/i.test(line))
    return false;
  if (/^Agent \S+:\s*\S+$/i.test(line)) return false;
  if (/^[\w.-]+:\d+:\d+/.test(line)) return false;
  return /[A-Za-z]/.test(line) && /\s/.test(line);
}
