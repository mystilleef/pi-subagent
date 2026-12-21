import { describe, expect, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
import type { RuntimeResult } from "../src/child/result-builder.js";
import {
  addMessageToResult,
  initRuntimeResult,
} from "../src/child/result-builder.js";
import { TOOL_RESULT_FAILED_MESSAGE } from "../src/shared/types.js";
import { setupFixtureHooks } from "./fixtures.js";

setupFixtureHooks();

describe("runtime finalOutput construction invariants", () => {
  function makeResult(model?: string): RuntimeResult {
    return initRuntimeResult("agent", "user", "task", model ?? "display-model");
  }

  function makeTextMessage(text: string): Message {
    return {
      role: "assistant",
      content: [{ type: "text", text }],
    } as unknown as Message;
  }

  function makeToolCallMessage(
    name: string,
    args: Record<string, unknown>,
  ): Message {
    return {
      role: "assistant",
      content: [{ type: "toolCall", id: "tc-1", name, arguments: args }],
    } as unknown as Message;
  }

  function makeToolResultMessage(isError: boolean): Message {
    return {
      role: "toolResult",
      toolCallId: "tc-1",
      isError,
      content: [{ type: "text", text: "tool output" }],
    } as unknown as Message;
  }

  test("initRuntimeResult starts with empty finalOutput", () => {
    const result = makeResult();
    expect(result.finalOutput).toBe("");
    expect(result.messages).toHaveLength(0);
  });

  test("addMessageToResult updates finalOutput from assistant text", () => {
    const result = makeResult();
    addMessageToResult(result, makeTextMessage("first"));
    expect(result.finalOutput).toBe("first");
    addMessageToResult(result, makeTextMessage("second"));
    expect(result.finalOutput).toBe("second");
  });

  test("addMessageToResult updates finalOutput when assistant text follows a tool call", () => {
    const result = makeResult();
    addMessageToResult(result, makeToolCallMessage("bash", { command: "ls" }));
    expect(result.finalOutput).toBe("");
    addMessageToResult(result, makeTextMessage("done"));
    expect(result.finalOutput).toBe("done");
  });

  test("addMessageToResult keeps finalOutput empty for tool-only complete outcome", () => {
    const result = makeResult();
    addMessageToResult(
      result,
      makeToolCallMessage("complete", { outcome: "Completed" }),
    );
    expect(result.finalOutput).toBe("");
    addMessageToResult(result, makeToolResultMessage(false));
    expect(result.finalOutput).toBe("");
  });

  test("addMessageToResult truncates finalOutput to configured output limits", () => {
    process.env.PI_SUBAGENT_MAX_OUTPUT_LINES = "2";
    process.env.PI_SUBAGENT_MAX_OUTPUT_BYTES = "100000";
    try {
      const result = makeResult();
      const long = "line1\nline2\nline3";
      addMessageToResult(result, makeTextMessage(long));
      expect(result.finalOutput).toContain("[TRUNCATED:");
      expect(result.finalOutput).toContain("line1");
      expect(result.finalOutput).not.toContain("line3");
    } finally {
      delete process.env.PI_SUBAGENT_MAX_OUTPUT_LINES;
      delete process.env.PI_SUBAGENT_MAX_OUTPUT_BYTES;
    }
  });

  test("addMessageToResult records toolResult errors and assistant error messages", () => {
    const result = makeResult();
    addMessageToResult(result, makeToolResultMessage(true));
    expect(result.errorMessage).toBe(TOOL_RESULT_FAILED_MESSAGE);
    addMessageToResult(result, makeTextMessage("retry") as unknown as Message);
    expect(result.errorMessage).toBeUndefined();
    addMessageToResult(result, {
      role: "assistant",
      content: [{ type: "text", text: "api error" }],
      errorMessage: "provider error",
    } as unknown as Message);
    expect(result.errorMessage).toBe("provider error");
  });

  test.each([
    { action: "clears", stopReason: "stop", expected: undefined },
    { action: "clears", stopReason: "toolUse", expected: undefined },
    { action: "keeps", stopReason: "error", expected: "provider error" },
    { action: "keeps", stopReason: "aborted", expected: "provider error" },
  ])(
    "addMessageToResult $action a provider error when a $stopReason response follows",
    ({ stopReason, expected }) => {
      const result = makeResult();
      for (const message of [
        { stopReason: "error", errorMessage: "provider error" },
        { stopReason },
      ]) {
        addMessageToResult(result, {
          role: "assistant",
          content: [],
          ...message,
        } as unknown as Message);
      }
      expect(result.errorMessage).toBe(expected);
    },
  );
});
