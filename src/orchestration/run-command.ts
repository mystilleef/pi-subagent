import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { plural } from "../shared/plural.js";
import {
  appendQueuedTask,
  clearQueuedTasks,
  getRunQueueSnapshot,
  listQueuedTasks,
  notifyLaunchRejection,
  queueNotify,
} from "./run-queue.js";
import { listRunJobs } from "./run-registry.js";
import {
  resolveSubagentTarget,
  type SubagentLaunchOptions,
  startSubagentJob,
} from "./subagent-orchestrator.js";

const NO_QUEUED_TASKS_NOTICE = "No queued /run-after tasks.";

interface ParsedRunArgs {
  agentName: string;
  task: string;
  debug: boolean;
}

function parseRunArgs(args: string): ParsedRunArgs | undefined {
  const input = args.trim();
  if (!input) return undefined;
  const debug = input.startsWith("--debug ");
  const command = debug ? input.slice("--debug ".length).trim() : input;
  if (!command) return undefined;
  const firstSpace = command.indexOf(" ");
  if (firstSpace === -1) return { agentName: command, task: "", debug };
  return {
    agentName: command.slice(0, firstSpace),
    task: command.slice(firstSpace + 1).trim(),
    debug,
  };
}

/** Launches immediately and reports only the rejections a user must see. */
async function launchParsedRun(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  parsed: ParsedRunArgs,
  options?: SubagentLaunchOptions,
): Promise<void> {
  const { agentName, task, debug } = parsed;
  const result = await startSubagentJob(
    pi,
    ctx,
    { agent: agentName, task, debug },
    ctx.signal,
    undefined,
    options,
  );
  notifyLaunchRejection(queueNotify(ctx.ui), agentName, result.kind);
}

export async function runCommandHandler(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  args: string,
): Promise<void> {
  const parsed = parseRunArgs(args);
  if (!parsed) {
    ctx.ui.notify("Usage: /run <agent> [task]", "error");
    return;
  }
  await launchParsedRun(pi, ctx, parsed);
}

/**
 * `/run-after [--debug] <agent> [task]`: resolves and trusts the agent before
 * choosing a path. With no root job and no pending task, including one still
 * awaiting approval, it launches at once like `/run`; otherwise it appends the
 * task at the queue tail.
 */
export async function runAfterCommandHandler(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  args: string,
): Promise<void> {
  const parsed = parseRunArgs(args);
  if (!parsed) {
    ctx.ui.notify("Usage: /run-after <agent> [task]", "error");
    return;
  }
  const { agentName, task, debug } = parsed;
  const params = { agent: agentName, task, debug };
  const resolved = await resolveSubagentTarget(ctx, params, ctx.signal);
  if (resolved.kind !== "ready") {
    notifyLaunchRejection(queueNotify(ctx.ui), agentName, resolved.kind);
    return;
  }
  const launchOptions: SubagentLaunchOptions = {
    approvedProjectDir: resolved.approvedProjectDir,
  };
  if (listRunJobs().length === 0 && getRunQueueSnapshot().pendingCount === 0) {
    await launchParsedRun(pi, ctx, parsed, launchOptions);
    return;
  }
  const position = appendQueuedTask({
    agentName,
    task,
    launch: async (onRootCreated) =>
      startSubagentJob(pi, ctx, params, undefined, undefined, {
        ...launchOptions,
        onRootCreated,
        discoveryCache: new Map(),
        settleQueueOnLaunchError: false,
      }),
  });
  ctx.ui.notify(`Queued ${agentName} (position ${position}).`, "info");
}

/**
 * `/run-queue [clear]`: trimmed `clear` empties the queue; every other input
 * lists queued tasks in FIFO order. Reports all notices at `info` level.
 */
export function runQueueCommandHandler(
  ctx: ExtensionContext,
  args: string,
): void {
  if (args.trim() === "clear") {
    const cleared = clearQueuedTasks();
    ctx.ui.notify(
      cleared === 0
        ? NO_QUEUED_TASKS_NOTICE
        : `Cleared ${plural(cleared, "queued task")}.`,
      "info",
    );
    return;
  }
  const queued = listQueuedTasks();
  if (queued.length === 0) {
    ctx.ui.notify(NO_QUEUED_TASKS_NOTICE, "info");
    return;
  }
  const lines = queued.map((task, index) => {
    const line = `${index + 1}. ${task.agentName}`;
    return task.task ? `${line} ${task.task}` : line;
  });
  ctx.ui.notify(lines.join("\n"), "info");
}
