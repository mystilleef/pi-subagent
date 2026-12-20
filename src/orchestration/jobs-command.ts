import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { openJobsInspector } from "../output/jobs-inspector.js";
import { renderRunsBoard } from "../output/runs-board.js";
import { notifyBoard } from "../output/ui.js";
import {
  getAllProgressStates,
  type SubagentProgressState,
} from "../progress/progress-state.js";
import type { UsageInstanceNode } from "../shared/types.js";
import { listRunJobs } from "./run-registry.js";
import { queryInstanceUsage, querySessionUsage } from "./usage-ledger.js";

export async function jobsCommandHandler(
  ctx: ExtensionCommandContext,
  args: string,
  userKey?: KeyId,
): Promise<void> {
  if (args.trim() === "live") {
    await openJobsInspector(ctx, userKey);
    return;
  }
  const activeRequestIds = new Set(listRunJobs().map((j) => j.requestId));
  const active: SubagentProgressState[] = [];
  const completed: SubagentProgressState[] = [];
  for (const s of getAllProgressStates()) {
    if (activeRequestIds.has(s.requestId)) active.push(s);
    else if (s.status !== "running") completed.push(s);
  }
  const all = [...active, ...completed];
  if (all.length === 0) {
    ctx.ui.notify("No /run jobs in this session.");
    return;
  }
  const instances = new Map<string, UsageInstanceNode>();
  for (const { requestId } of all) {
    const held = queryInstanceUsage(requestId);
    if (held) instances.set(requestId, held.instance);
  }
  const usage = { session: querySessionUsage(), instances };
  await notifyBoard(ctx, (theme, width) =>
    renderRunsBoard(all, theme, width, usage),
  );
}
