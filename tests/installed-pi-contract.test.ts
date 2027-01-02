/**
 * Contract suite for the installed `pi` CLI: runs real child processes through
 * `runSingleAgent` against a scripted loopback provider and proves the parent
 * consumes the CLI's JSON event protocol across success, retry, overflow,
 * failure, Unicode, threshold-compaction, and parallel tool-update cases.
 * Every case runs with event diagnostics on and expects none.
 */

import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runSingleAgent } from "../src/child/process.js";
import { hasSubagentFailed } from "../src/shared/message-utils.js";
import type { SingleResult } from "../src/shared/types.js";
import {
  installFakePi,
  makeModelAgent,
  makeSubagentDetails,
  registryFixture,
  setupFakePi,
  setupHooks,
  shellQuote,
  withEnv,
} from "./helpers.js";

setupHooks();

const SCRIPTED_PROVIDER = "scripted";
const SCRIPTED_MODEL = "scripted-model";
const RETRY_BASE_DELAY_MS = 1_200;
const KEEP_RECENT_TOKENS = 10;
const DEFAULT_CONTEXT_WINDOW = 100_000;
const DEFAULT_RESERVE_TOKENS = 1_000;

/** Resolves the installed package's declared `pi` bin entry. */
function resolveInstalledPiBin(): string {
  const packageEntry = fileURLToPath(
    import.meta.resolve("@earendil-works/pi-coding-agent"),
  );
  const packageRoot = path.dirname(path.dirname(packageEntry));
  const manifest = JSON.parse(
    readFileSync(path.join(packageRoot, "package.json"), "utf8"),
  ) as { bin?: Record<string, string> };
  const bin = manifest.bin?.["pi"];
  if (!bin) throw new Error("installed pi package declares no pi bin");
  return path.join(packageRoot, bin);
}

function installedPiLauncher(): string {
  return `#!/bin/sh
exec ${shellQuote(process.execPath)} ${shellQuote(resolveInstalledPiBin())} "$@"
`;
}

const contractAgent = makeModelAgent({
  name: "scripted",
  description: "Scripted contract agent",
  provider: SCRIPTED_PROVIDER,
  model: SCRIPTED_MODEL,
  thinking: "off",
  tools: [],
  skills: false,
  extensions: [],
  context: false,
  systemPrompt: "You are a scripted contract agent.",
});

const parallelToolsAgent = makeModelAgent({
  ...contractAgent,
  tools: ["bash", "ls"],
});

type ScriptUsage = { prompt: number; completion: number };

type ScriptedStep = () => Response;

type ScriptedRequest = {
  path: string;
  toolNames: string[];
};

const CHAT_COMPLETION_ID = "chatcmpl-contract";

function chatChunk(
  delta: Record<string, unknown>,
  finishReason: string | null,
): Record<string, unknown> {
  return {
    id: CHAT_COMPLETION_ID,
    object: "chat.completion.chunk",
    created: 0,
    model: SCRIPTED_MODEL,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function usageChunk(usage: ScriptUsage): Record<string, unknown> {
  return {
    id: CHAT_COMPLETION_ID,
    object: "chat.completion.chunk",
    created: 0,
    model: SCRIPTED_MODEL,
    choices: [],
    usage: {
      prompt_tokens: usage.prompt,
      completion_tokens: usage.completion,
      total_tokens: usage.prompt + usage.completion,
    },
  };
}

function sseResponse(chunks: Record<string, unknown>[]): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, {
    headers: { "content-type": "text/event-stream" },
  });
}

function textResponse(text: string, usage: ScriptUsage): Response {
  return sseResponse([
    chatChunk({ role: "assistant", content: text }, null),
    chatChunk({}, "stop"),
    usageChunk(usage),
  ]);
}

type ScriptedToolCall = {
  id: string;
  name: string;
  args: Record<string, unknown>;
};

function toolCallsResponse(options: {
  text?: string;
  calls: ScriptedToolCall[];
  usage: ScriptUsage;
}): Response {
  const delta: Record<string, unknown> = { role: "assistant" };
  if (options.text !== undefined) delta["content"] = options.text;
  return sseResponse([
    chatChunk(delta, null),
    chatChunk(
      {
        tool_calls: options.calls.map(({ id, name, args }, index) => ({
          index,
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        })),
      },
      null,
    ),
    chatChunk({}, "tool_calls"),
    usageChunk(options.usage),
  ]);
}

function completeResponse(options: {
  text?: string;
  outcome: string;
  usage: ScriptUsage;
}): Response {
  const { outcome, ...rest } = options;
  return toolCallsResponse({
    ...rest,
    calls: [
      {
        id: "call_complete",
        name: "complete",
        args: { outcome, status: "favorable" },
      },
    ],
  });
}

function providerError(status: number, message: string): Response {
  return new Response(
    JSON.stringify({ error: { message, type: "invalid_request_error" } }),
    { status, headers: { "content-type": "application/json" } },
  );
}

type ScriptedModelOptions = {
  contextWindow?: number;
  reserveTokens?: number;
};

async function writeScriptedConfig(
  agentDir: string,
  port: number,
  options: ScriptedModelOptions,
): Promise<void> {
  const models = {
    providers: {
      [SCRIPTED_PROVIDER]: {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: "openai-completions",
        apiKey: "scripted-test-key",
        models: [
          {
            id: SCRIPTED_MODEL,
            name: "Scripted Model",
            reasoning: false,
            contextWindow: options.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
            maxTokens: 4_096,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    },
  };
  const settings = {
    retry: { baseDelayMs: RETRY_BASE_DELAY_MS, maxRetries: 3 },
    compaction: {
      keepRecentTokens: KEEP_RECENT_TOKENS,
      reserveTokens: options.reserveTokens ?? DEFAULT_RESERVE_TOKENS,
    },
  };
  await Promise.all([
    writeFile(path.join(agentDir, "models.json"), JSON.stringify(models)),
    writeFile(path.join(agentDir, "settings.json"), JSON.stringify(settings)),
  ]);
}

async function runScriptedScenario(
  steps: ScriptedStep[],
  modelOptions: ScriptedModelOptions = {},
  agent = contractAgent,
): Promise<{
  result: SingleResult;
  requests: ScriptedRequest[];
  activities: string[];
}> {
  const { agentDir, cwd, binDir } = await setupFakePi();
  await installFakePi(binDir, installedPiLauncher());
  const requests: ScriptedRequest[] = [];
  const activities: string[] = [];
  let stepIndex = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const body = (await request.json().catch(() => null)) as {
        tools?: { function?: { name?: string } }[];
      } | null;
      requests.push({
        path: url.pathname,
        toolNames: (body?.tools ?? [])
          .map((tool) => tool.function?.name)
          .filter((name): name is string => typeof name === "string"),
      });
      if (url.pathname !== "/v1/chat/completions") {
        return new Response("not found", { status: 404 });
      }
      const step = steps[stepIndex];
      stepIndex += 1;
      if (!step) return providerError(500, "unexpected scripted request");
      return step();
    },
  });
  const stderrWrite = spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const port = server.port;
    if (port === undefined) throw new Error("scripted server has no port");
    await writeScriptedConfig(agentDir, port, modelOptions);
    const result = await withEnv(
      {
        PI_OFFLINE: "1",
        PI_SUBAGENT_AGENT_END_GRACE_MS: undefined,
      },
      async () => {
        const { result } = await runSingleAgent(
          cwd,
          [agent],
          agent.name,
          "Run the contract task.",
          undefined,
          ({ content }) => activities.push(...content.map(({ text }) => text)),
          makeSubagentDetails,
          undefined,
          "off",
          true,
          { registry: registryFixture([]) },
        );
        return result;
      },
    );
    expect(stderrWrite.mock.calls.map(([chunk]) => String(chunk))).toEqual([]);
    return { result, requests, activities };
  } finally {
    stderrWrite.mockRestore();
    await server.stop(true);
  }
}

describe("installed pi CLI contract", () => {
  test("completes a clean run", async () => {
    const { result, requests } = await runScriptedScenario([
      () =>
        completeResponse({
          text: "clean answer",
          outcome: "clean done",
          usage: { prompt: 10, completion: 5 },
        }),
    ]);
    expect(requests).toHaveLength(1);
    expect(result.exitCode).toBe(0);
    expect(result.finalOutput).toBe("clean answer");
    expect(result.outcome).toBe("clean done");
    expect(result.errorMessage).toBeUndefined();
    expect(hasSubagentFailed(result)).toBe(false);
    expect(result.usage).toMatchObject({
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      turns: 1,
      contextTokens: 15,
    });
  }, 20_000);

  test("blocks one complete call without result text and accepts a retry with text", async () => {
    const { result, requests } = await runScriptedScenario([
      () =>
        completeResponse({
          outcome: "blocked outcome",
          usage: { prompt: 10, completion: 5 },
        }),
      () =>
        completeResponse({
          text: "written answer",
          outcome: "second outcome",
          usage: { prompt: 20, completion: 6 },
        }),
    ]);
    expect(requests).toHaveLength(2);
    expect(result.exitCode).toBe(0);
    expect(result.finalOutput).toBe("written answer");
    expect(result.outcome).toBe("second outcome");
    expect(result.errorMessage).toBeUndefined();
    expect(hasSubagentFailed(result)).toBe(false);
    expect(result.usage).toMatchObject({
      input: 30,
      output: 11,
      turns: 2,
      contextTokens: 26,
    });
  }, 20_000);

  test("collects complete after a blocked call and text-only reply", async () => {
    const { result, requests } = await runScriptedScenario([
      () =>
        completeResponse({
          outcome: "blocked outcome",
          usage: { prompt: 10, completion: 5 },
        }),
      () => textResponse("the written answer", { prompt: 20, completion: 4 }),
      () =>
        completeResponse({
          text: "Calling complete now",
          outcome: "second outcome",
          usage: { prompt: 30, completion: 6 },
        }),
    ]);
    expect(requests).toHaveLength(3);
    expect(result.exitCode).toBe(0);
    expect(result.finalOutput).toBe("the written answer");
    expect(result.outcome).toBe("second outcome");
    expect(result.errorMessage).toBeUndefined();
    expect(hasSubagentFailed(result)).toBe(false);
  }, 20_000);

  test("does not spend the block on an invalid complete call", async () => {
    const { result, requests } = await runScriptedScenario([
      () =>
        toolCallsResponse({
          calls: [
            {
              id: "call_invalid",
              name: "complete",
              args: { outcome: "", status: "favorable" },
            },
          ],
          usage: { prompt: 10, completion: 5 },
        }),
      () =>
        completeResponse({
          outcome: "blocked outcome",
          usage: { prompt: 20, completion: 5 },
        }),
      () =>
        completeResponse({
          text: "written answer",
          outcome: "second outcome",
          usage: { prompt: 30, completion: 6 },
        }),
    ]);
    expect(requests).toHaveLength(3);
    expect(result.exitCode).toBe(0);
    expect(result.finalOutput).toBe("written answer");
    expect(result.outcome).toBe("second outcome");
    expect(result.errorMessage).toBeUndefined();
    expect(hasSubagentFailed(result)).toBe(false);
  }, 20_000);

  test("recovers from a temporary provider failure with prior text and usage", async () => {
    const { result, requests } = await runScriptedScenario([
      () => textResponse("prior retry text", { prompt: 100, completion: 10 }),
      () => providerError(503, "Service temporarily unavailable"),
      () =>
        completeResponse({
          outcome: "recovered after retry",
          usage: { prompt: 200, completion: 20 },
        }),
    ]);
    expect(requests).toHaveLength(3);
    expect(result.exitCode).toBe(0);
    expect(result.finalOutput).toBe("prior retry text");
    expect(result.outcome).toBe("recovered after retry");
    expect(result.errorMessage).toBeUndefined();
    expect(hasSubagentFailed(result)).toBe(false);
    expect(result.usage).toMatchObject({
      input: 300,
      output: 30,
      turns: 3,
      contextTokens: 220,
    });
  }, 20_000);

  test("recovers from context overflow with prior text and usage", async () => {
    const { result, requests } = await runScriptedScenario([
      () =>
        textResponse("prior overflow text", { prompt: 100, completion: 10 }),
      () =>
        providerError(
          400,
          "This model's maximum context length is 100000 tokens. However, you requested about 130000 tokens (130000 in the messages).",
        ),
      () => textResponse("HISTORY SUMMARY", { prompt: 50, completion: 5 }),
      () => textResponse("TURN PREFIX SUMMARY", { prompt: 60, completion: 6 }),
      () =>
        completeResponse({
          outcome: "recovered from overflow",
          usage: { prompt: 200, completion: 20 },
        }),
    ]);
    expect(requests).toHaveLength(5);
    expect(result.exitCode).toBe(0);
    expect(result.finalOutput).toBe("prior overflow text");
    expect(result.outcome).toBe("recovered from overflow");
    expect(result.errorMessage).toBeUndefined();
    expect(hasSubagentFailed(result)).toBe(false);
    expect(result.usage).toMatchObject({
      input: 300,
      output: 30,
      turns: 3,
      contextTokens: 220,
    });
  }, 20_000);

  test("fails permanently with the provider error and last text", async () => {
    const { result, requests } = await runScriptedScenario([
      () => textResponse("before failure", { prompt: 100, completion: 10 }),
      () => providerError(400, "Invalid request: unsupported model parameter"),
    ]);
    expect(requests).toHaveLength(2);
    expect(result.exitCode).toBe(0);
    expect(result.finalOutput).toBe("before failure");
    expect(result.outcome).toBeUndefined();
    expect(result.errorMessage).toContain(
      "Invalid request: unsupported model parameter",
    );
    expect(hasSubagentFailed(result)).toBe(true);
    expect(result.usage).toMatchObject({
      input: 100,
      output: 10,
      turns: 2,
      contextTokens: 0,
    });
  }, 20_000);

  test("preserves literal Unicode line and paragraph separators in the answer", async () => {
    const answer = "alpha\u2028beta\u2029gamma";
    const { result, requests } = await runScriptedScenario([
      () =>
        completeResponse({
          text: answer,
          outcome: "unicode done",
          usage: { prompt: 10, completion: 5 },
        }),
    ]);
    expect(requests).toHaveLength(1);
    expect(result.exitCode).toBe(0);
    expect(result.finalOutput).toBe(answer);
    expect(result.outcome).toBe("unicode done");
    expect(hasSubagentFailed(result)).toBe(false);
  }, 20_000);

  test("does not request threshold compaction summary after a successful complete", async () => {
    const { result, requests } = await runScriptedScenario(
      [
        () =>
          completeResponse({
            text: "threshold answer",
            outcome: "threshold done",
            usage: { prompt: 950, completion: 50 },
          }),
      ],
      { contextWindow: 1_000, reserveTokens: 100 },
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.toolNames).toContain("complete");
    expect(result.exitCode).toBe(0);
    expect(result.finalOutput).toBe("threshold answer");
    expect(result.outcome).toBe("threshold done");
    expect(hasSubagentFailed(result)).toBe(false);
  }, 20_000);

  test("resolves a parallel tool update to its own call", async () => {
    const { result, requests, activities } = await runScriptedScenario(
      [
        () =>
          toolCallsResponse({
            calls: [
              {
                id: "call_bash",
                name: "bash",
                args: { command: "echo ready" },
              },
              { id: "call_ls", name: "ls", args: { path: "." } },
            ],
            usage: { prompt: 10, completion: 5 },
          }),
        () =>
          completeResponse({
            text: "parallel answer",
            outcome: "parallel done",
            usage: { prompt: 20, completion: 5 },
          }),
      ],
      {},
      parallelToolsAgent,
    );
    expect(requests).toHaveLength(2);
    expect(hasSubagentFailed(result)).toBe(false);
    expect(result.finalOutput).toBe("parallel answer");
    // `ls` comes last in the message, so only a `tool_execution_update` matched
    // by `toolCallId` can surface the `bash` call.
    expect(activities).toContain("bash: echo ready");
    expect(activities).not.toContain("bash");
  }, 20_000);
});
