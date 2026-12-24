import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import {
  getCachedAgentCompletions,
  resetAgentDiscoveryCache,
} from "./agent/agent-cache.js";
import { isDirectoryAsync } from "./agent/agents.js";
import { cancelSubagentCommandHandler } from "./orchestration/cancel-command.js";
import { markHostSessionShutdown } from "./orchestration/job-usage-account.js";
import { jobsCommandHandler } from "./orchestration/jobs-command.js";
import { renderSubagentResultMessage } from "./orchestration/run.js";
import {
  runAfterCommandHandler,
  runCommandHandler,
  runQueueCommandHandler,
} from "./orchestration/run-command.js";
import { clearQueuedTasks } from "./orchestration/run-queue.js";
import { statsCommandHandler } from "./orchestration/stats-command.js";
import {
  formatSubagentToolResult,
  SubagentParams,
  startSubagentJob,
} from "./orchestration/subagent-orchestrator.js";
import { restoreSessionRuns } from "./orchestration/usage-ledger.js";
import { openJobsInspector } from "./output/jobs-inspector.js";
import { installJobsLine } from "./output/jobs-line.js";
import { renderSubagentCall, renderSubagentToolResult } from "./output/ui.js";
import { renderSubagentProgress } from "./progress/progress.js";
import { SUBAGENT_TOOL_NAME } from "./shared/types.js";
import { extractPersistedUsageRun } from "./shared/usage-entry.js";

export { SubagentParams };

export function resetAgentCache() {
  resetAgentDiscoveryCache();
}

function normalizeWorkspaceRoot(cwd: string | undefined): string | undefined {
  if (typeof cwd !== "string") return undefined;
  const root = cwd.trim();
  return root.length > 0 ? root : undefined;
}

function readSubagentJobsKey(): KeyId | undefined {
  const key = process.env.PI_SUBAGENT_JOBS_KEY?.trim();
  return key ? (key as KeyId) : undefined;
}

function restoreSessionUsageFromContext(ctx: ExtensionContext): void {
  try {
    const candidateRuns = ctx.sessionManager
      .getEntries()
      .map(extractPersistedUsageRun)
      .filter((run) => run !== undefined);
    restoreSessionRuns(candidateRuns);
  } catch {
    /* session restoration failures never disrupt host lifecycle or jobs */
  }
}

export default function registerSubagentExtension(pi: ExtensionAPI) {
  const jobsKey = readSubagentJobsKey();
  let activeWorkspaceRoot: string | undefined;
  const setActiveWorkspaceRoot = (
    cwd: string | undefined,
    fallback?: string,
  ) => {
    activeWorkspaceRoot = normalizeWorkspaceRoot(cwd ?? fallback);
  };
  const getRunArgumentCompletions = async (prefix: string) => {
    if (!activeWorkspaceRoot) return [];
    if (!(await isDirectoryAsync(activeWorkspaceRoot))) return [];
    return getCachedAgentCompletions(prefix, activeWorkspaceRoot);
  };
  pi.on("resources_discover", (event, ctx) => {
    setActiveWorkspaceRoot(ctx.cwd, event.cwd);
  });
  pi.on("session_start", (_event, ctx) => {
    setActiveWorkspaceRoot(ctx.cwd);
    restoreSessionUsageFromContext(ctx);
    installJobsLine(ctx, jobsKey);
  });
  pi.on("session_shutdown", () => {
    markHostSessionShutdown(pi);
    clearQueuedTasks();
  });
  pi.registerMessageRenderer("subagent-progress", renderSubagentProgress);
  pi.registerMessageRenderer("subagent-result", renderSubagentResultMessage);
  if (jobsKey) {
    pi.registerShortcut(jobsKey, {
      description: "Toggle subagent jobs inspector",
      handler: (ctx) => openJobsInspector(ctx, jobsKey),
    });
  }
  pi.registerCommand("run", {
    description: "Run a subagent directly: /run <agent> [task]",
    getArgumentCompletions: getRunArgumentCompletions,
    handler: async (args, ctx) => {
      setActiveWorkspaceRoot(ctx.cwd);
      return runCommandHandler(pi, ctx as ExtensionContext, args);
    },
  });
  pi.registerCommand("run-after", {
    description:
      "Queue a subagent to run after active jobs: /run-after [--debug] <agent> [task]",
    getArgumentCompletions: getRunArgumentCompletions,
    handler: async (args, ctx) => {
      setActiveWorkspaceRoot(ctx.cwd);
      return runAfterCommandHandler(pi, ctx as ExtensionContext, args);
    },
  });
  pi.registerCommand("run-queue", {
    description: "List or clear queued /run-after tasks: /run-queue [clear]",
    getArgumentCompletions: (prefix) =>
      "clear".startsWith(prefix) ? [{ value: "clear", label: "clear" }] : [],
    handler: async (args, ctx) =>
      runQueueCommandHandler(ctx as ExtensionContext, args),
  });
  pi.registerCommand("cancel-subagent", {
    description:
      "Cancel active /run subagents: /cancel-subagent [requestId|all]",
    handler: async (args, ctx) => cancelSubagentCommandHandler(ctx, args),
  });
  pi.registerCommand("jobs", {
    description: "List all /run jobs and their statuses: /jobs [live]",
    getArgumentCompletions: (prefix) =>
      "live".startsWith(prefix) ? [{ value: "live", label: "live" }] : [],
    handler: async (args, ctx) => jobsCommandHandler(ctx, args, jobsKey),
  });
  pi.registerCommand("stats", {
    description:
      "Show subagent usage statistics: /stats [requestId|instanceName]",
    handler: async (args, ctx) => statsCommandHandler(ctx, args),
  });
  pi.registerTool({
    name: SUBAGENT_TOOL_NAME,
    label: "Subagent",
    description: "Delegate a task to a subagent with isolated context.",
    parameters: SubagentParams,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const result = await startSubagentJob(
        pi,
        ctx,
        params,
        signal ?? undefined,
        onUpdate ?? undefined,
      );
      return formatSubagentToolResult(params.agent, result);
    },
    renderCall(args, theme, _context) {
      return renderSubagentCall(args, theme);
    },
    renderResult(result, display, theme, _context) {
      return renderSubagentToolResult(result, theme, display);
    },
  });
}
