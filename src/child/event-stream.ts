/**
 * Wires a spawned child `pi` process to subagent state: parses its JSON
 * event stream, captures `stderr`, and routes termination requests.
 */

import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { Message } from "@earendil-works/pi-ai";
import type { getSubagentRuntimeLimits } from "../shared/utils.js";
import {
  type ChildEventParseResult,
  type ChildKnownEvent,
  extractUsageTreeFromToolResultMessage,
  parseChildEventLine,
  TOOL_EXECUTION_END_EVENT,
  TOOL_EXECUTION_START_EVENT,
  TOOL_EXECUTION_UPDATE_EVENT,
} from "./child-events.js";
import { appendWithByteLimit } from "./process-utils.js";
import { addMessageToResult, type RuntimeResult } from "./result-builder.js";
import type { EmitUpdateFn } from "./streaming-progress.js";
import { terminateChildProcess } from "./termination.js";

type RuntimeLimits = ReturnType<typeof getSubagentRuntimeLimits>;

export interface SubagentState {
  result: RuntimeResult;
  runtimeLimits: RuntimeLimits;
  spawnError?: Error;
  wasAborted: boolean;
  agentEndGraceTimer?: ReturnType<typeof setTimeout>;
  terminationPromise?: Promise<unknown>;
}

export function makeRequestTerminator(
  proc: ChildProcess,
  terminateOptions: {
    tree: boolean;
    platform: NodeJS.Platform;
    processTreeDetached: boolean;
  },
  state: SubagentState,
): (reason: string) => Promise<unknown> {
  return (reason: string) => {
    state.terminationPromise ??= terminateChildProcess(proc, {
      ...terminateOptions,
      reason,
    }).then((metadata) => {
      state.result.termination = metadata;
    });
    return state.terminationPromise;
  };
}

export function clearGraceTimer(state: SubagentState): void {
  clearTimeout(state.agentEndGraceTimer);
  delete state.agentEndGraceTimer;
}

function armGraceTimer(
  state: SubagentState,
  requestTermination: (reason: string) => Promise<unknown>,
): void {
  if (state.agentEndGraceTimer || state.terminationPromise) return;
  state.agentEndGraceTimer = setTimeout(() => {
    delete state.agentEndGraceTimer;
    void requestTermination("agent_end_timeout");
  }, state.runtimeLimits.agentEndGraceMs);
  state.agentEndGraceTimer.unref?.();
}

function deliverChildUsageTree(
  tree: unknown,
  onChildUsageTree: ((usageTree: unknown) => void) | undefined,
): void {
  if (tree === undefined || !onChildUsageTree) return;
  try {
    onChildUsageTree(tree);
  } catch {
    /* descendant usage delivery failures never disrupt child event handling */
  }
}

function handleKnownEvent(
  event: ChildKnownEvent,
  state: SubagentState,
  emitUpdate: EmitUpdateFn,
  requestTermination: (reason: string) => Promise<unknown>,
  onChildUsageTree?: (usageTree: unknown) => void,
): void {
  switch (event.type) {
    case "message_end":
      if (!event.message) return;
      addMessageToResult(state.result, event.message as Message);
      deliverChildUsageTree(
        extractUsageTreeFromToolResultMessage(event.message),
        onChildUsageTree,
      );
      emitUpdate();
      return;
    case TOOL_EXECUTION_START_EVENT:
      emitUpdate({
        kind: "start",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
      });
      return;
    case TOOL_EXECUTION_UPDATE_EVENT:
      deliverChildUsageTree(event.usageTree, onChildUsageTree);
      emitUpdate({
        kind: "update",
        toolCallId: event.toolCallId,
        toolActivity: event.toolActivity,
      });
      return;
    case TOOL_EXECUTION_END_EVENT:
      deliverChildUsageTree(event.usageTree, onChildUsageTree);
      emitUpdate({ kind: "end", toolCallId: event.toolCallId });
      return;
    case "agent_settled":
      // Pi settles only after retries, overflow recovery, and compaction finish.
      armGraceTimer(state, requestTermination);
  }
}

function formatUnknownEventDiagnostic(
  line: string,
  parseResult: Extract<ChildEventParseResult, { kind: "invalid" | "unknown" }>,
): string {
  if (parseResult.kind === "invalid" && !line.trim()) {
    return "[pi-subagent:unknown-event] blank";
  }
  if (parseResult.kind === "invalid") {
    return `[pi-subagent:unknown-event] malformed: ${line}`;
  }
  return `[pi-subagent:unknown-event] unknown: ${JSON.stringify(parseResult.event)}`;
}

/**
 * Splits `stream` into LF-framed records: one optional CR before LF drops,
 * split UTF-8 survives the decoder, and a final unterminated record fires on
 * stream end.
 */
function consumeStdoutRecords(
  stream: Readable,
  onRecord: (record: string) => void,
): void {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  const drainRecords = () => {
    let newlineIndex = pending.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = pending.slice(0, newlineIndex);
      pending = pending.slice(newlineIndex + 1);
      onRecord(line.endsWith("\r") ? line.slice(0, -1) : line);
      newlineIndex = pending.indexOf("\n");
    }
  };
  stream.on("data", (chunk: Buffer) => {
    pending += decoder.write(chunk);
    drainRecords();
  });
  stream.once("end", () => {
    pending += decoder.end();
    if (pending) onRecord(pending);
  });
}

function processEventLine(
  line: string,
  state: SubagentState,
  emitUpdate: EmitUpdateFn,
  requestTermination: (reason: string) => Promise<unknown>,
  debugEventDiagnostics: boolean,
  onChildUsageTree?: (usageTree: unknown) => void,
): void {
  const parseResult = parseChildEventLine(line);
  if (parseResult.kind === "ignored") return;
  if (parseResult.kind !== "known") {
    if (debugEventDiagnostics) {
      process.stderr.write(
        `${formatUnknownEventDiagnostic(line, parseResult)}\n`,
      );
    }
    return;
  }
  handleKnownEvent(
    parseResult.event,
    state,
    emitUpdate,
    requestTermination,
    onChildUsageTree,
  );
}

export function setupChildProcess(
  proc: ChildProcess,
  state: SubagentState,
  emitUpdate: EmitUpdateFn,
  requestTermination: (reason: string) => Promise<unknown>,
  debugEventDiagnostics: boolean,
  onChildUsageTree?: (usageTree: unknown) => void,
): void {
  proc.once("error", (error) => {
    state.spawnError = error;
    state.result.stderr = appendWithByteLimit(
      state.result.stderr,
      error.message,
      state.runtimeLimits.maxStderrBytes,
    );
  });
  if (proc.stdout) {
    consumeStdoutRecords(proc.stdout, (record) =>
      processEventLine(
        record,
        state,
        emitUpdate,
        requestTermination,
        debugEventDiagnostics,
        onChildUsageTree,
      ),
    );
  }
  if (proc.stderr) {
    proc.stderr.on("data", (data: Buffer) => {
      state.result.stderr = appendWithByteLimit(
        state.result.stderr,
        data,
        state.runtimeLimits.maxStderrBytes,
      );
    });
  }
}
