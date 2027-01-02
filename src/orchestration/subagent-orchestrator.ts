import type { AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import {
  type AgentDiscoveryCache,
  getCachedAgentDiscovery,
} from "../agent/agent-cache.js";
import type {
  AgentConfig,
  AgentScope,
  ThinkingLevel,
} from "../agent/agents.js";
import type { ModelRegistry as ChildModelRegistry } from "../child/model-resolution.js";
import { runSingleAgent } from "../child/process.js";
import { deliverNotification } from "../notification/delivery.js";
import {
  buildNotificationRequest,
  isDesktopNotificationsEnabled,
  isPerJobNotificationEnabled,
  type NotificationRequest,
} from "../notification/desktop-notification.js";
import {
  deliverWebhookNotification,
  resolveWebhookUrl,
} from "../notification/webhook-delivery.js";
import {
  formatSubagentFailureForParent,
  formatSubagentResultForParent,
} from "../output/summary.js";
import {
  type DetailsOptions,
  sanitizeDetailsForDisplay,
  sanitizeResultDetails,
} from "../progress/details-sanitizer.js";
import {
  cancelProgressState,
  createProgressState,
  failProgressState,
  finalizeProgressState,
  getProgressState,
  markProgressResultPosted,
} from "../progress/progress.js";
import type { ProgressStatus } from "../progress/progress-state.js";
import {
  createSubagentError,
  getFeedbackSummaryText,
  getLatestResult,
  patchProgressFromDetails,
} from "../progress/result-details.js";
import { generateSubagentInstanceName } from "../shared/instance-name.js";
import { getSubagentDepth } from "../shared/invocation.js";
import {
  NO_OUTPUT_TEXT,
  type OnUpdateCallback,
  type SingleResult,
  type SubagentDetails,
  type SubagentToolResult,
  type UsageInstanceNode,
} from "../shared/types.js";
import { errorMessageOf, getResultTerminalStatus } from "../shared/utils.js";
import {
  type JobUsageAccount,
  openJobUsageAccount,
} from "./job-usage-account.js";
import { queueNotify, settleRunQueue } from "./run-queue.js";
import {
  listRunJobs,
  type RunJob,
  registerRunJob,
  removeRunJob,
} from "./run-registry.js";

// Plain `enum` schema (not `anyOf` of literals) keeps Google-compatible
// providers happy; mirrors Pi's in-host `StringEnum`, whose published pi-ai
// typing returns a pi-schema `Schema` that `Type.Object` cannot infer.
const AgentScopeSchema = Type.Unsafe<AgentScope>({
  type: "string",
  enum: ["user", "project", "both"],
  description:
    'Which agent directories to use. Default: "both" (user + project-local agents).',
  default: "both",
});

export const SubagentParams = Type.Object({
  agent: Type.String({
    description: "Name of the agent to invoke",
  }),
  task: Type.Optional(
    Type.String({
      description: "Task to delegate. Optional for agents with defaults.",
    }),
  ),
  agentScope: Type.Optional(AgentScopeSchema),
  debug: Type.Optional(
    Type.Boolean({
      description:
        "Internal debug option. Include full child messages in result details.",
      default: false,
    }),
  ),
});

export type { SubagentToolResult };

const DEFAULT_CANCEL_REASON = "Aborted";

type DetailsBuilder = (
  results: SingleResult[],
  options?: DetailsOptions,
) => SubagentDetails;

function isDebugDetailsAuthorized(debugRequested: boolean): boolean {
  return debugRequested && process.env.PI_SUBAGENT_DEBUG_ENABLED === "1";
}

interface LifecycleContext {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  requestId: string;
  job: RunJob;
  usageAccount: JobUsageAccount;
  debug: boolean;
  makeDetails: DetailsBuilder;
  makeTerminalDetails: DetailsBuilder;
  mergedSignal: AbortSignal;
  agents: AgentConfig[];
  agentName: string;
  task: string;
  parentModel: { provider: string; id: string } | undefined;
  parentThinking: ThinkingLevel;
  registry?: ChildModelRegistry;
  hostOnUpdate?: AgentToolUpdateCallback<SubagentDetails> | undefined;
}

function withUsageTree(
  details: SubagentDetails,
  usageTree: UsageInstanceNode | undefined,
): SubagentDetails {
  return usageTree !== undefined ? { ...details, usageTree } : details;
}

function createDetailsBuilder(
  agentScope: AgentScope,
  projectAgentsDir: string | null,
  includeDebugMessages: boolean,
): DetailsBuilder {
  return (results, options) => ({
    mode: "single",
    agentScope,
    projectAgentsDir,
    results: results.map((result) =>
      sanitizeResultDetails(result, includeDebugMessages, options),
    ),
  });
}

function createProgressRenderRequester(
  ctx: ExtensionContext,
  requestId: string,
): () => void {
  const progressRenderKey = `subagent-progress:${requestId}`;
  return () => {
    ctx.ui?.setStatus?.(progressRenderKey, `${Date.now()}`);
    ctx.ui?.setStatus?.(progressRenderKey, undefined);
  };
}

function settleRunQueueAfterRootRemoval(
  ctx: ExtensionContext,
  job: RunJob,
  removed: boolean,
  status: ProgressStatus | undefined,
): void {
  if (!removed || getSubagentDepth() !== 0) return;
  settleRunQueue({
    status,
    drained: listRunJobs().length === 0,
    agentName: getProgressState(job.requestId)?.agent ?? job.agentName,
    notify: queueNotify(ctx.ui),
  });
}

function cancelStartedJob(
  ctx: ExtensionContext,
  job: RunJob,
  usageAccount: JobUsageAccount,
): void {
  cancelProgressState(job.requestId, job.cancelReason ?? DEFAULT_CANCEL_REASON);
  const removed = removeRunJob(job.requestId);
  usageAccount.finalize("cancelled");
  settleRunQueueAfterRootRemoval(ctx, job, removed, "cancelled");
}

/**
 * Releases a registered job and finalizes its progress and usage when launch
 * fails before worker handoff. Leaves a job already removed by cancellation
 * untouched. Settles the FIFO at root removal; queue launches disable
 * `settleQueueOnLaunchError` and leave the drop to their launcher.
 */
function failStartedJob(
  ctx: ExtensionContext,
  job: RunJob,
  error: unknown,
  usageAccount: JobUsageAccount | undefined,
  options: SubagentLaunchOptions | undefined,
): void {
  const removed = removeRunJob(job.requestId);
  if (!removed) return;
  const message = errorMessageOf(error);
  failProgressState(job.requestId, message);
  usageAccount?.finalize("error");
  if (options?.settleQueueOnLaunchError === false) return;
  settleRunQueueAfterRootRemoval(ctx, job, removed, "error");
}

/** Posts the terminal result card, which supersedes the progress card. */
function sendSubagentResultMessage(
  lc: Pick<LifecycleContext, "pi" | "requestId">,
  content: string,
  details: SubagentDetails,
): void {
  lc.pi.sendMessage({
    customType: "subagent-result",
    content,
    display: true,
    details,
  });
  markProgressResultPosted(lc.requestId);
}

type CompletionRequestGetter = (
  state: NonNullable<ReturnType<typeof getProgressState>>,
) => NotificationRequest;

function deliverDesktopCompletionNotification(
  state: NonNullable<ReturnType<typeof getProgressState>>,
  getRequest: CompletionRequestGetter,
): void {
  if (state.status === "cancelled") return;
  deliverNotification(getRequest(state)).catch(() => {});
}

function dispatchWebhookWith(
  state: ReturnType<typeof getProgressState>,
  getRequest: CompletionRequestGetter,
): void {
  if (!state) return;
  if (getSubagentDepth() !== 0) return;
  if (
    state.status !== "success" &&
    state.status !== "unfavorable" &&
    state.status !== "error"
  ) {
    return;
  }
  const url = resolveWebhookUrl();
  if (url === undefined) return;
  deliverWebhookNotification(getRequest(state), undefined, url).catch(() => {});
}

/**
 * Dispatches the completion webhook for one job's terminal state, detached
 * from lifecycle completion: a root job ending in `success`, `unfavorable`, or
 * `error` posts once when a receiver resolves, and every other case stays
 * silent.
 */
export function dispatchCompletionWebhook(
  state: ReturnType<typeof getProgressState>,
): void {
  dispatchWebhookWith(state, buildNotificationRequest);
}

function emitCompletionAlertWith(
  state: ReturnType<typeof getProgressState>,
  getRequest: CompletionRequestGetter,
): void {
  if (!state) return;
  if (state.status === "cancelled") return;
  if (
    isDesktopNotificationsEnabled() &&
    !isPerJobNotificationEnabled() &&
    getSubagentDepth() === 0
  ) {
    deliverDesktopCompletionNotification(state, getRequest);
  }
  const tty = (process.stdout as { isTTY?: boolean }).isTTY;
  if (!tty) return;
  process.stdout.write("\x07");
}

export function emitCompletionAlert(
  state: ReturnType<typeof getProgressState>,
): void {
  emitCompletionAlertWith(state, buildNotificationRequest);
}

function createCompletedToolResult(
  content: string,
  details: SubagentDetails,
): SubagentToolResult {
  return {
    content: [{ type: "text", text: content }],
    details: { ...details, renderedByMessage: true },
  };
}

function finishLifecycleFailure(
  lc: LifecycleContext,
  errorMessage: string,
  details: SubagentDetails,
): SubagentToolResult {
  const displayDetails = sanitizeDetailsForDisplay(details, lc.debug);
  if (lc.mergedSignal.aborted) {
    cancelProgressState(lc.requestId, lc.job.cancelReason ?? errorMessage);
    if (getSubagentDepth() > 0) {
      sendSubagentResultMessage(lc, "Canceled", displayDetails);
    }
    return createCompletedToolResult("Canceled", displayDetails);
  }
  failProgressState(lc.requestId, errorMessage);
  lc.ctx.ui?.notify(errorMessage, "error");
  const latestResult = getLatestResult(details);
  const content = formatSubagentFailureForParent(errorMessage, latestResult);
  sendSubagentResultMessage(lc, content, displayDetails);
  return createCompletedToolResult(content, displayDetails);
}

function failureStatus(lc: LifecycleContext): "cancelled" | "error" {
  return lc.mergedSignal.aborted ? "cancelled" : "error";
}

function settleTerminalDetails(
  lc: LifecycleContext,
  status: ReturnType<typeof getResultTerminalStatus>,
  result?: SingleResult,
): SubagentDetails {
  return withUsageTree(
    lc.makeTerminalDetails(result ? [result] : []),
    lc.usageAccount.finalize(status, result?.usage, result?.durationMs),
  );
}

function finishCancelledResult(
  lc: LifecycleContext,
  result: SingleResult,
  cancelReason: string,
): SubagentToolResult {
  // Cancelled runs carry no verdict.
  const { verdict: _verdict, ...unverdicted } = result;
  const details = settleTerminalDetails(lc, "cancelled", {
    ...unverdicted,
    stopReason: "aborted",
  });
  return finishLifecycleFailure(lc, cancelReason, details);
}

function finishLifecycleResult(
  lc: LifecycleContext,
  result: SingleResult,
): SubagentToolResult {
  const settledStatus = getResultTerminalStatus(result);
  // An abort explains a failure, but never discards a report the child already
  // settled.
  const terminalStatus =
    settledStatus === "error" ? failureStatus(lc) : settledStatus;
  if (terminalStatus === "cancelled") {
    return finishCancelledResult(lc, result, DEFAULT_CANCEL_REASON);
  }
  const details = settleTerminalDetails(lc, terminalStatus, result);
  if (terminalStatus === "error") {
    return finishLifecycleFailure(
      lc,
      createSubagentError(result).message,
      details,
    );
  }
  const displayDetails = sanitizeDetailsForDisplay(details, lc.debug);
  const content = formatSubagentResultForParent(result) || NO_OUTPUT_TEXT;
  const toolResult = createCompletedToolResult(content, displayDetails);
  finalizeProgressState(
    lc.requestId,
    getFeedbackSummaryText(toolResult),
    result.outcome,
    terminalStatus,
  );
  sendSubagentResultMessage(lc, content, displayDetails);
  return toolResult;
}

function createPayloadFingerprint(payload: {
  content: { type: string; text?: string }[];
  details: SubagentDetails;
}): string {
  const contentText = payload.content[0]?.text ?? "";
  const latestResult = payload.details.results[0];
  const activityText = latestResult?.progress?.activityText ?? "";
  const toolCallIds = [
    ...new Set(latestResult?.progress?.toolCalls?.map((tc) => tc.id)),
  ]
    .sort()
    .join(",");
  const exitCode = latestResult?.exitCode ?? 0;
  const stopReason = latestResult?.stopReason ?? "";
  const usageTreeKey = JSON.stringify(payload.details.usageTree ?? null);
  return `${contentText}|${activityText}|${toolCallIds}|${exitCode}|${stopReason}|${usageTreeKey}`;
}

async function runSubagentLifecycle(
  lc: LifecycleContext,
): Promise<SubagentToolResult> {
  const seenToolCallIds = new Set<string>();
  const requestProgressRender = createProgressRenderRequester(
    lc.ctx,
    lc.requestId,
  );
  let lastDeliveredFingerprint: string | undefined;
  const onUpdate: OnUpdateCallback = (result) => {
    patchProgressFromDetails(lc.requestId, result.details, seenToolCallIds);
    requestProgressRender();
    if (lc.hostOnUpdate) {
      const sanitizedDetails = sanitizeDetailsForDisplay(
        result.details,
        lc.debug,
      );
      const { renderedByMessage, ...partialDetails } = sanitizedDetails;
      const payload = {
        content: result.content,
        details: partialDetails,
      };
      const fingerprint = createPayloadFingerprint(payload);
      if (fingerprint !== lastDeliveredFingerprint) {
        lastDeliveredFingerprint = fingerprint;
        lc.hostOnUpdate(payload);
      }
    }
  };
  const timerTick = setInterval(requestProgressRender, 500);
  try {
    const outcome = await runSingleAgent(
      lc.ctx.cwd,
      lc.agents,
      lc.agentName,
      lc.task,
      lc.mergedSignal,
      onUpdate,
      lc.makeDetails,
      lc.parentModel,
      lc.parentThinking,
      lc.debug,
      {
        registry: lc.registry,
        onChildUsageTree: lc.usageAccount.attachChildUsageTree,
      },
    );
    if (outcome.kind === "aborted") {
      const cancelReason =
        outcome.result.termination?.cancelReason ?? DEFAULT_CANCEL_REASON;
      return finishCancelledResult(lc, outcome.result, cancelReason);
    }
    return finishLifecycleResult(lc, outcome.result);
  } catch (error) {
    return finishLifecycleFailure(
      lc,
      errorMessageOf(error),
      settleTerminalDetails(lc, failureStatus(lc)),
    );
  } finally {
    clearInterval(timerTick);
    requestProgressRender();
    const removed = removeRunJob(lc.requestId);
    const state = getProgressState(lc.requestId);
    const drained = removed && listRunJobs().length === 0;
    if (state) {
      deliverLifecycleCompletionNotification(state, drained);
    }
    settleRunQueueAfterRootRemoval(lc.ctx, lc.job, removed, state?.status);
  }
}

function deliverLifecycleCompletionNotification(
  state: NonNullable<ReturnType<typeof getProgressState>>,
  drained: boolean,
): void {
  let sharedRequest: NotificationRequest | undefined;
  const getRequest: CompletionRequestGetter = (target) => {
    sharedRequest ??= buildNotificationRequest(target);
    return sharedRequest;
  };
  const perJob = isPerJobNotificationEnabled();
  if (isDesktopNotificationsEnabled() && perJob && getSubagentDepth() === 0) {
    deliverDesktopCompletionNotification(state, getRequest);
  } else if (drained) {
    emitCompletionAlertWith(state, getRequest);
  }
  if (perJob || drained) dispatchWebhookWith(state, getRequest);
}

type StartJobResult =
  | {
      kind: "started";
      requestId: string;
      instanceName: string;
      makeDetails: DetailsBuilder;
    }
  | { kind: "completed"; result: SubagentToolResult }
  | { kind: "cancelled"; makeDetails: DetailsBuilder }
  | { kind: "not_found"; makeDetails: DetailsBuilder };

type PrepareSubagentJobResult =
  | {
      kind: "ready";
      lc: LifecycleContext;
      instanceName: string;
      makeStartedDetails: DetailsBuilder;
      requestProgressRender: () => void;
    }
  | { kind: "not_found"; makeDetails: DetailsBuilder }
  | { kind: "cancelled"; makeDetails: DetailsBuilder };

export function formatSubagentToolResult(
  agentName: string,
  result: StartJobResult,
): SubagentToolResult {
  if (result.kind === "completed") return result.result;
  let text: string;
  if (result.kind === "not_found") text = `Unknown agent: "${agentName}"`;
  else if (result.kind === "cancelled") text = "Canceled";
  else
    text = `Subagent ${agentName} ${result.instanceName} started (job: ${result.requestId})`;
  return {
    content: [{ type: "text", text }],
    details: result.makeDetails([]),
  };
}

function needsProjectAgentConfirmation(
  ctx: ExtensionContext,
  agent: AgentConfig,
): boolean {
  return ctx.hasUI && agent.source === "project";
}

function confirmProjectAgentRun(
  ctx: ExtensionContext,
  agent: AgentConfig,
  projectAgentsDir: string | null,
): Promise<boolean> {
  const dir = projectAgentsDir ?? "(unknown)";
  return ctx.ui.confirm(
    "Run project-local agent?",
    `Agent: ${agent.name}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
  );
}

export interface SubagentLaunchOptions {
  /** Project agents directory explicitly approved for this launch. */
  approvedProjectDir?: string | undefined;
  /** Internal queue observer called when this launch creates its root. */
  onRootCreated?: (() => void) | undefined;
  /**
   * Launch-local discovery cache. Queued launches pass a fresh map so
   * drain-time target and collision lookups read current agent files without
   * evicting shared entries; omitted launches reuse the shared cache.
   */
  discoveryCache?: AgentDiscoveryCache | undefined;
  /**
   * Settles the FIFO when preparation fails before worker handoff. Queue
   * launches pass `false` so their launcher drops pending work as
   * `failed to launch`.
   */
  settleQueueOnLaunchError?: boolean | undefined;
}

type ResolvedSubagentTarget =
  | {
      kind: "ready";
      agents: AgentConfig[];
      requested: AgentConfig;
      debug: boolean;
      task: string;
      approvedProjectDir: string | undefined;
      makeDetails: DetailsBuilder;
    }
  | { kind: "not_found"; makeDetails: DetailsBuilder }
  | { kind: "cancelled"; makeDetails: DetailsBuilder };

/**
 * Resolves an agent request, obtaining UI trust for project agents before
 * returning. Shared by `/run-after` enqueue and job preparation so both paths
 * validate, trust, and debug-gate identically. A project agent resolving from
 * the explicitly approved directory skips the confirmation prompt; any
 * differently sourced or located project agent prompts normally. Dequeued
 * launches pass a launch-local `discoveryCache` so re-resolution reads current
 * agent files.
 */
export async function resolveSubagentTarget(
  ctx: ExtensionContext,
  params: Static<typeof SubagentParams>,
  hostSignal: AbortSignal | undefined,
  options?: SubagentLaunchOptions,
): Promise<ResolvedSubagentTarget> {
  const agentScope: AgentScope = params.agentScope ?? "both";
  const discovery = await getCachedAgentDiscovery(
    ctx.cwd,
    agentScope,
    options?.discoveryCache,
  );
  const agents = discovery.agents;
  const debug = isDebugDetailsAuthorized(params.debug === true);
  const makeDetails = createDetailsBuilder(
    agentScope,
    discovery.projectAgentsDir,
    debug,
  );
  const requested = agents.find((a) => a.name === params.agent);
  if (!requested) return { kind: "not_found", makeDetails };
  if (hostSignal?.aborted) return { kind: "cancelled", makeDetails };
  const task = params.task?.trim() ?? "";
  const projectDir = discovery.projectAgentsDir ?? undefined;
  let approvedProjectDir = options?.approvedProjectDir;
  if (
    needsProjectAgentConfirmation(ctx, requested) &&
    approvedProjectDir !== projectDir
  ) {
    const confirmed = await confirmProjectAgentRun(
      ctx,
      requested,
      discovery.projectAgentsDir,
    );
    if (!confirmed) return { kind: "cancelled", makeDetails };
    approvedProjectDir = projectDir;
  }
  return {
    kind: "ready",
    agents,
    requested,
    debug,
    task,
    approvedProjectDir,
    makeDetails,
  };
}

/**
 * Per-job details projections: terminal stamping, usage-tree snapshotting, and
 * the live projection that records self usage before snapshotting.
 */
function createJobDetailsBuilders(
  makeDetails: DetailsBuilder,
  usageAccount: JobUsageAccount,
  instanceName: string,
  initialOrdinal: number | undefined,
): {
  makeLiveDetails: DetailsBuilder;
  makeTerminalDetails: DetailsBuilder;
  makeSnapshotDetails: DetailsBuilder;
} {
  const makeTerminalDetails: DetailsBuilder = (results, options) =>
    makeDetails(
      results.map((result) => ({
        ...result,
        instanceName: result.instanceName ?? instanceName,
        ordinal: result.ordinal ?? initialOrdinal,
      })),
      options,
    );
  const makeSnapshotDetails: DetailsBuilder = (results, options) =>
    withUsageTree(
      makeTerminalDetails(results, options),
      usageAccount.snapshot(),
    );
  const makeLiveDetails: DetailsBuilder = (results, options) => {
    for (const result of results) {
      usageAccount.recordSelfUsage(result.usage);
    }
    return makeSnapshotDetails(results, options);
  };
  return { makeLiveDetails, makeTerminalDetails, makeSnapshotDetails };
}

/** Surfaces project-over-user agent name collisions before the launch. */
async function announceProjectAgentCollision(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  requested: AgentConfig,
  discoveryCache: AgentDiscoveryCache | undefined,
): Promise<void> {
  const userAgents = await getCachedAgentDiscovery(
    ctx.cwd,
    "user",
    discoveryCache,
  );
  const hasUserCollision = userAgents.agents.some(
    (a) => a.name === requested.name,
  );
  if (!hasUserCollision) return;
  pi.sendMessage({
    customType: "subagent-progress",
    content: `Using project agent "${requested.name}"; user agent with same name also exists.`,
    display: true,
    details: {},
  });
}

interface RunStart {
  requestId: string;
  instanceName: string;
  parentModel: { provider: string; id: string } | undefined;
  parentThinking: ThinkingLevel;
  job: RunJob;
}

/** Creates request identity and registers the run before worker handoff. */
function registerRunStart(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  agentName: string,
): RunStart {
  const parentModel = ctx.model
    ? { provider: ctx.model.provider, id: ctx.model.id }
    : undefined;
  const parentThinking = pi.getThinkingLevel() as ThinkingLevel;
  const requestId = crypto.randomUUID();
  const instanceName = generateSubagentInstanceName();
  const controller = new AbortController();
  const job: RunJob = registerRunJob({
    requestId,
    agentName,
    instanceName,
    controller,
    startedAt: Date.now(),
  });
  return { requestId, instanceName, parentModel, parentThinking, job };
}

async function prepareSubagentJob(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  params: Static<typeof SubagentParams>,
  hostSignal: AbortSignal | undefined,
  hostOnUpdate?: AgentToolUpdateCallback<SubagentDetails>,
  options?: SubagentLaunchOptions,
): Promise<PrepareSubagentJobResult> {
  const resolved = await resolveSubagentTarget(
    ctx,
    params,
    hostSignal,
    options,
  );
  if (resolved.kind !== "ready") return resolved;
  const { agents, requested, debug, task, makeDetails } = resolved;
  if (requested.source === "project") {
    await announceProjectAgentCollision(
      pi,
      ctx,
      requested,
      options?.discoveryCache,
    );
  }
  const { requestId, instanceName, parentModel, parentThinking, job } =
    registerRunStart(pi, ctx, params.agent);
  let openedUsageAccount: JobUsageAccount | undefined;
  try {
    const usageAccount = openJobUsageAccount(pi, {
      requestId,
      agent: params.agent,
      instanceName,
      startedAt: job.startedAt,
    });
    openedUsageAccount = usageAccount;
    const initialOrdinal = usageAccount.snapshot()?.ordinal;
    const mergedSignal = hostSignal
      ? AbortSignal.any([hostSignal, job.controller.signal])
      : job.controller.signal;
    const { makeLiveDetails, makeTerminalDetails, makeSnapshotDetails } =
      createJobDetailsBuilders(
        makeDetails,
        usageAccount,
        instanceName,
        initialOrdinal,
      );
    options?.onRootCreated?.();
    createProgressState(
      requestId,
      params.agent,
      task,
      instanceName,
      initialOrdinal,
    );
    pi.sendMessage({
      customType: "subagent-progress",
      content: "",
      display: true,
      details: { agent: params.agent, instanceName, requestId },
    });
    const requestProgressRender = createProgressRenderRequester(ctx, requestId);
    if (mergedSignal.aborted) {
      cancelStartedJob(ctx, job, usageAccount);
      requestProgressRender();
      return { kind: "cancelled", makeDetails: makeSnapshotDetails };
    }
    return {
      kind: "ready",
      lc: {
        pi,
        ctx,
        requestId,
        job,
        usageAccount,
        debug,
        makeDetails: makeLiveDetails,
        makeTerminalDetails,
        mergedSignal,
        agents,
        agentName: params.agent,
        task,
        parentModel,
        parentThinking,
        registry: ctx.modelRegistry,
        hostOnUpdate,
      },
      instanceName,
      makeStartedDetails: makeSnapshotDetails,
      requestProgressRender,
    };
  } catch (error) {
    failStartedJob(ctx, job, error, openedUsageAccount, options);
    throw error;
  }
}

export async function startSubagentJob(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  params: Static<typeof SubagentParams>,
  hostSignal: AbortSignal | undefined,
  hostOnUpdate?: AgentToolUpdateCallback<SubagentDetails>,
  options?: SubagentLaunchOptions,
): Promise<StartJobResult> {
  const prepared = await prepareSubagentJob(
    pi,
    ctx,
    params,
    hostSignal,
    hostOnUpdate,
    options,
  );
  if (prepared.kind !== "ready") return prepared;
  const { lc, instanceName, makeStartedDetails, requestProgressRender } =
    prepared;
  if (getSubagentDepth() > 0) {
    const result = await runSubagentLifecycle(lc);
    return { kind: "completed", result };
  }
  setImmediate(() => {
    if (lc.mergedSignal.aborted) {
      cancelStartedJob(lc.ctx, lc.job, lc.usageAccount);
      requestProgressRender();
      return;
    }
    runSubagentLifecycle(lc);
  });
  return {
    kind: "started",
    requestId: lc.requestId,
    instanceName,
    makeDetails: makeStartedDetails,
  };
}
