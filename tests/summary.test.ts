import { describe, expect, test } from "bun:test";
import { extractSemanticToolTarget } from "../src/output/normalize.js";
import {
  FEEDBACK_UI_SUMMARY_MAX_CHARS,
  formatSubagentFailureForParent,
  formatSubagentResultForParent,
  summarizeFeedbackUiFinalOutput,
} from "../src/output/summary.js";
import { sanitizeResultDetails } from "../src/progress/details-sanitizer.js";
import {
  clearProgressState,
  createProgressState,
  finalizeProgressState,
  getProgressState,
} from "../src/progress/progress-state.js";
import { getFeedbackSummaryText } from "../src/progress/result-details.js";
import type { SingleResult } from "../src/shared/types.js";
import {
  CANONICAL_SUMMARY_FIXTURES,
  makeChildFailure,
  makeSingleResult,
  unconfirmedWarning,
} from "./fixtures.js";

function result(overrides: Partial<SingleResult>): SingleResult {
  return makeSingleResult(overrides);
}

test.each([
  {
    name: "parent formatter returns all non-noise lines",
    finalOutput: "line one\nline two\nline three\nline four",
    expected: "line one\nline two\nline three\nline four",
  },
  {
    name: "parent formatter remains raw formatted content",
    finalOutput: "Outcome: Shipped fix.\nVerification: bun test",
    expected: "Outcome: Shipped fix.\nVerification: bun test",
  },
])("$name", (row) => {
  expect(
    formatSubagentResultForParent(result({ finalOutput: row.finalOutput })),
  ).toBe(row.expected);
});

test.each([
  {
    name: "parent formatter preserves transcript-like and diagnostic lines",
    finalOutput:
      "Hello! I can help.\nError: bad import\nFailed: command exited\nTraceback (most recent call last):\nat Object.<anonymous> (/tmp/test.ts:1:1)\nActual result here.",
  },
  {
    name: "parent formatter preserves blank lines and surrounding whitespace",
    finalOutput: "  \n\n  padded result  \n\n",
  },
])("$name", (row) => {
  const output = row.finalOutput;
  expect(formatSubagentResultForParent(result({ finalOutput: output }))).toBe(
    output,
  );
});

test("parent formatter returns empty string for empty output", () => {
  expect(formatSubagentResultForParent(result({ finalOutput: "" }))).toBe("");
});

test("parent formatter returns plain prose without label extraction", () => {
  expect(
    formatSubagentResultForParent(
      result({
        finalOutput:
          "Migration applied to 3 tables. All tests pass. No rollback needed.",
      }),
    ),
  ).toBe("Migration applied to 3 tables. All tests pass. No rollback needed.");
});

test("feedback UI summarizer strips labels and cleans markdown", () => {
  expect(
    summarizeFeedbackUiFinalOutput(
      "## Summary:\n- Outcome: **Rendered custom card body from message content.**",
    ),
  ).toBe("outcome: **rendered custom card body from message content.**");
  expect(
    summarizeFeedbackUiFinalOutput("```\nResult: `Updated src/ui.ts`.\n```"),
  ).toBe("updated src/ui.ts");
});

test.each([
  {
    name: "feedback UI summarizer prefers concrete action candidates",
    finalOutput:
      "Verification: bun test passed.\nProject summary: Routed run result cards through summarized message content.",
    expected: "routed run result cards through summarized message content",
  },
  {
    name: "feedback UI summarizer does not prefer legacy outcome label, so summary label wins",
    finalOutput:
      "Summary: Updated fallback rendering.\nOutcome: Preserved outcome precedence for feedback cards.",
    expected: "updated fallback rendering",
  },
  {
    name: "feedback UI summarizer does not prefer legacy outcome label, so status label wins",
    finalOutput:
      "Status: Added summary candidates.\nOutcome: Selected outcome before status labels.",
    expected: "added summary candidates",
  },
  {
    name: "feedback UI summarizer prefers new labels over unlabeled candidates",
    finalOutput:
      "Plain fallback candidate works.\nMessage: Recognized message label first.",
    expected: "recognized message label first",
  },
])("$name", (row) => {
  expect(summarizeFeedbackUiFinalOutput(row.finalOutput)).toBe(row.expected);
});

test("feedback UI summarizer lower-cases and trims punctuation clutter without outcome-specific stripping", () => {
  expect(
    summarizeFeedbackUiFinalOutput("Outcome: Shipped RESULT CARD FIX!!!"),
  ).toBe("outcome: shipped result card fix");
});

test("feedback UI summarizer truncates compact output", () => {
  const summary = summarizeFeedbackUiFinalOutput(
    `Outcome: Implemented ${"semantic result ".repeat(20)}for run cards.`,
  );
  expect(Array.from(summary).length).toBe(FEEDBACK_UI_SUMMARY_MAX_CHARS);
  expect(summary.endsWith("…")).toBe(true);
});

test("feedback UI summarizer falls back for generic status-only output", () => {
  expect(summarizeFeedbackUiFinalOutput("Summary\nStatus: success\nDone")).toBe(
    "completed task",
  );
});

test("extractSemanticToolTarget hides secret and non-string args", () => {
  const secretArgs = {
    token: "secret-token",
    password: "secret-password",
    nested: { value: "hidden" },
  };
  expect(extractSemanticToolTarget(secretArgs)).toBe("");
});

test.each([
  {
    name: "parent formatter prepends thinking warning when present",
    finalOutput: "task completed",
    expected:
      '[thinking] Thinking level "xhigh" is not supported; using "high" instead (provider: openai, model: gpt-4o)\n\ntask completed',
  },
  {
    name: "parent formatter prepends warning even when finalOutput is empty",
    finalOutput: "",
    expected:
      '[thinking] Thinking level "xhigh" is not supported; using "high" instead (provider: openai, model: gpt-4o)\n\n',
  },
  {
    name: "parent formatter prepends warning even when finalOutput is only whitespace",
    finalOutput: "  \n\n  ",
    expected:
      '[thinking] Thinking level "xhigh" is not supported; using "high" instead (provider: openai, model: gpt-4o)\n\n  \n\n  ',
  },
])("$name", (row) => {
  expect(
    formatSubagentResultForParent(
      result({
        finalOutput: row.finalOutput,
        thinkingWarning:
          'Thinking level "xhigh" is not supported; using "high" instead (provider: openai, model: gpt-4o)',
      }),
    ),
  ).toBe(row.expected);
});

test("parent formatter returns output unchanged when no thinking warning", () => {
  expect(
    formatSubagentResultForParent(result({ finalOutput: "task completed" })),
  ).toBe("task completed");
});

test("parent formatter returns output unchanged when thinking warning is empty", () => {
  expect(
    formatSubagentResultForParent(
      result({ finalOutput: "task completed", thinkingWarning: "" }),
    ),
  ).toBe("task completed");
});

describe("unconfirmed thinking parent summary propagation", () => {
  test("parent formatter prepends exact unconfirmed warning for non-off request", () => {
    const warning = unconfirmedWarning("high", "unknown", "unknown");
    expect(
      formatSubagentResultForParent(
        result({
          finalOutput: "task completed",
          thinkingWarning: warning,
        }),
      ),
    ).toBe(`[thinking] ${warning}\n\ntask completed`);
  });

  test("parent formatter omits thinking prefix for unresolved off request", () => {
    expect(
      formatSubagentResultForParent(
        result({
          finalOutput: "task completed",
          thinkingWarning: undefined,
        }),
      ),
    ).toBe("task completed");
  });

  test("failure formatter includes exact unconfirmed warning in formatted output", () => {
    const warning = unconfirmedWarning("medium", undefined, undefined);
    expect(
      formatSubagentFailureForParent(
        "child failed",
        result({
          finalOutput: "partial output",
          thinkingWarning: warning,
        }),
      ),
    ).toBe(`(failed) child failed\n\n[thinking] ${warning}\n\npartial output`);
  });
});

test("extractSemanticToolTarget keeps known safe targets", () => {
  expect(extractSemanticToolTarget({ command: "bun test" })).toBe("bun test");
  expect(extractSemanticToolTarget({ path: "src/index.ts" })).toBe(
    "src/index.ts",
  );
  expect(
    extractSemanticToolTarget({
      agent: "reviewer",
      task: "**Check UI**",
      agentScope: "project",
    }),
  ).toBe("reviewer");
});

test("extractSemanticToolTarget uses semantic key priority order", () => {
  expect(extractSemanticToolTarget({ query: "typescript" })).toBe("typescript");
  expect(extractSemanticToolTarget({ url: "https://example.com" })).toBe(
    "https://example.com",
  );
  expect(extractSemanticToolTarget({ action: "click" })).toBe("click");
  expect(extractSemanticToolTarget({ name: "custom-tool" })).toBe(
    "custom-tool",
  );
});

test("extractSemanticToolTarget falls back to empty when no semantic key has a non-blank string", () => {
  expect(
    extractSemanticToolTarget({
      token: "secret",
      nested: { value: "hidden" },
    }),
  ).toBe("");
  expect(extractSemanticToolTarget({ command: "  \n\t  " })).toBe("");
});

test("extractSemanticToolTarget falls back to first safe non-blank string", () => {
  expect(extractSemanticToolTarget({ project: "my-project" })).toBe(
    "my-project",
  );
  expect(extractSemanticToolTarget({ project: "my-project", count: 42 })).toBe(
    "my-project",
  );
});

test("extractSemanticToolTarget skips secret-like keys in fallback", () => {
  expect(
    extractSemanticToolTarget({
      token: "x",
      project: "my-project",
    }),
  ).toBe("my-project");
  expect(
    extractSemanticToolTarget({
      password: "pw",
      auth: "bearer-token",
      data: "safe-data",
    }),
  ).toBe("safe-data");
});

test("extractSemanticToolTarget suppresses fallback when all keys are secret-like", () => {
  expect(
    extractSemanticToolTarget({
      token: "x",
      password: "y",
    }),
  ).toBe("");
});

test("extractSemanticToolTarget suppresses fallback for secret-like long values", () => {
  expect(
    extractSemanticToolTarget({
      project: "a".repeat(65),
    }),
  ).toBe("");
  expect(
    extractSemanticToolTarget({
      project:
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    }),
  ).toBe("");
});

test("extractSemanticToolTarget returns empty when args have only non-string values", () => {
  expect(
    extractSemanticToolTarget({
      nested: { value: "hidden" },
      count: 42,
      flag: true,
    }),
  ).toBe("");
});

test("summarizeFeedbackUiFinalOutput prefers explicit outcome parameter first", () => {
  expect(
    summarizeFeedbackUiFinalOutput("some final output", "My Typed Outcome!"),
  ).toBe("my typed outcome");
});

test("summarizeFeedbackUiFinalOutput with empty outcome falls back to finalOutput without outcome-specific stripping", () => {
  expect(summarizeFeedbackUiFinalOutput("Outcome: Some Text", "")).toBe(
    "outcome: some text",
  );
  expect(summarizeFeedbackUiFinalOutput("Outcome: Some Text", undefined)).toBe(
    "outcome: some text",
  );
});

test("summarizeFeedbackUiFinalOutput with long outcome truncates to 120 chars", () => {
  const longOutcome = `Implemented ${"special result ".repeat(20)}for card display.`;
  const result = summarizeFeedbackUiFinalOutput(
    "some final output",
    longOutcome,
  );
  expect(Array.from(result).length).toBe(FEEDBACK_UI_SUMMARY_MAX_CHARS);
  expect(result.endsWith("…")).toBe(true);
});

test("sanitized details preserves outcome and fails if dropped", () => {
  const mockResult = result({
    outcome: "Preserved outcome here",
  });
  const sanitized = sanitizeResultDetails(mockResult, false, undefined);
  expect(sanitized.outcome).toBe("Preserved outcome here");
});

test("feedback summary text preserves outcome and fails if dropped", () => {
  const mockSubagentResult = {
    content: [{ type: "text" as const, text: "ignored parent content" }],
    details: {
      mode: "single" as const,
      agentScope: "both" as const,
      projectAgentsDir: null,
      results: [
        result({
          finalOutput: "final output text",
          outcome: "Preserved outcome details",
        }),
      ],
    },
  };
  const summary = getFeedbackSummaryText(
    mockSubagentResult as unknown as Parameters<
      typeof getFeedbackSummaryText
    >[0],
  );
  expect(summary).toBe("preserved outcome details");
});

test("progress state preserves outcome and fails if dropped", () => {
  const requestId = `test-id-${Date.now()}`;
  createProgressState(requestId, "test-agent", "user", "test task");
  finalizeProgressState(
    requestId,
    "final output description",
    "Preserved task outcome",
  );
  const state = getProgressState(requestId);
  expect(state?.finalOutput).toBe("preserved task outcome");
  clearProgressState(requestId);
});

test("UI summary preserves outcome and fails if dropped", () => {
  const outcomeText = "My explicit outcome";
  const summary = summarizeFeedbackUiFinalOutput("ignored output", outcomeText);
  expect(summary).toBe("my explicit outcome");
});

for (const fixture of CANONICAL_SUMMARY_FIXTURES) {
  test(`feedback summary matches canonical summary for ${fixture.name}`, () => {
    const toolResult = {
      content: [{ type: "text" as const, text: "stale streaming text" }],
      details: {
        mode: "single" as const,
        agentScope: "both" as const,
        projectAgentsDir: null,
        results: [
          result({
            finalOutput: fixture.finalOutput,
            outcome: fixture.outcome,
          }),
        ],
      },
    };
    const summary = getFeedbackSummaryText(
      toolResult as unknown as Parameters<typeof getFeedbackSummaryText>[0],
    );
    expect(summary).toBe(fixture.expectedSummary);
  });
}

test("feedback summary returns (no output) when result has no content", () => {
  const toolResult = {
    content: [{ type: "text" as const, text: "stale streaming text" }],
    details: {
      mode: "single" as const,
      agentScope: "both" as const,
      projectAgentsDir: null,
      results: [
        result({
          finalOutput: "   \n  ",
          outcome: " \t\r\n ",
        }),
      ],
    },
  };
  const summary = getFeedbackSummaryText(
    toolResult as unknown as Parameters<typeof getFeedbackSummaryText>[0],
  );
  expect(summary).toBe("(no output)");
});

test("failure formatter returns error message unchanged without latest result", () => {
  expect(formatSubagentFailureForParent("spawn failed")).toBe("spawn failed");
});

test.each([
  {
    name: "failure formatter returns only prefix for whitespace-only formatted output",
    finalOutput: "  \n\n  ",
    expected: "(failed) child failed",
  },
  {
    name: "failure formatter appends formatted final output after one blank line",
    finalOutput: "partial output\nmore output",
    expected: "(failed) child failed\n\npartial output\nmore output",
  },
])("$name", (row) => {
  expect(
    formatSubagentFailureForParent(
      "child failed",
      result({ finalOutput: row.finalOutput }),
    ),
  ).toBe(row.expected);
});

test("failure formatter includes thinking warning in appended formatted output", () => {
  expect(
    formatSubagentFailureForParent(
      "child failed",
      result({
        finalOutput: "partial output",
        thinkingWarning: 'Thinking level "xhigh" not supported',
      }),
    ),
  ).toBe(
    '(failed) child failed\n\n[thinking] Thinking level "xhigh" not supported\n\npartial output',
  );
});

test("parent success formatter preserves raw final output", () => {
  const output = "Result: implemented fix\nDetails: none";
  expect(
    formatSubagentResultForParent(makeSingleResult({ finalOutput: output })),
  ).toBe(output);
});

test("parent failure formatter follows shared contract", () => {
  expect(formatSubagentFailureForParent("spawn failed")).toBe("spawn failed");
  expect(
    formatSubagentFailureForParent(
      "child failed",
      makeSingleResult({ finalOutput: "partial output" }),
    ),
  ).toBe("(failed) child failed\n\npartial output");
  expect(
    formatSubagentFailureForParent(
      "child failed",
      makeSingleResult({ finalOutput: "  \n\n  " }),
    ),
  ).toBe("(failed) child failed");
});

describe("nested failure formatting", () => {
  test("failure formatter appends ordered nested failure section after complete failure text", () => {
    const warning = 'Thinking level "xhigh" is not supported';
    const first = {
      agent: "explorer",
      instanceName: "brave-otter",
      ordinal: 1,
      exitCode: 1,
      turns: 3,
      stopReason: "error",
      lastToolPreview: "read: docs/missing.md",
      durationMs: 400,
      cause: "Agent failed: missing doc",
    };
    const second = {
      agent: "reviewer",
      instanceName: "calm-heron",
      ordinal: 3,
      exitCode: 2,
      turns: 1,
      stopReason: "length",
      lastToolPreview: "bash: bun test",
      durationMs: 65_000,
      cause: "Provider error: upstream timeout",
    };
    expect(
      formatSubagentFailureForParent(
        "Agent failed: missing doc",
        result({
          verdict: "failed",
          finalOutput: "partial output",
          thinkingWarning: warning,
          childFailures: [first, second],
        }),
      ),
    ).toBe(
      [
        "(failed) Agent failed: missing doc",
        "",
        `[thinking] ${warning}`,
        "",
        "partial output",
        "",
        "Nested failure:",
        "- explorer #1 brave-otter (exit 1 · 3 turns · stop reason error · last tool read: docs/missing.md · 400ms)",
        "  cause: Agent failed: missing doc",
        "- reviewer #3 calm-heron (exit 2 · 1 turn · stop reason length · last tool bash: bun test · 65000ms)",
        "  cause: Provider error: upstream timeout",
      ].join("\n"),
    );
  });

  test("failure formatter places nested failures after a blank-body reason without missing placeholders", () => {
    expect(
      formatSubagentFailureForParent(
        "child failed",
        result({
          verdict: "failed",
          finalOutput: "  \n\n  ",
          childFailures: [
            {
              agent: "reviewer",
              exitCode: 0,
              turns: 0,
              cause: "child failed",
            },
            {
              agent: "explorer",
              instanceName: "able-falcon",
              exitCode: 1,
              turns: 1,
              stopReason: "error",
              cause: "setup failed",
            },
            {
              agent: "explorer",
              ordinal: 2,
              exitCode: 1,
              turns: 1,
              cause: "timeout",
            },
          ],
        }),
      ),
    ).toBe(
      [
        "(failed) child failed",
        "",
        "Nested failure:",
        "- reviewer (exit 0 · 0 turns)",
        "  cause: child failed",
        "- explorer able-falcon (exit 1 · 1 turn · stop reason error)",
        "  cause: setup failed",
        "- explorer #2 (exit 1 · 1 turn)",
        "  cause: timeout",
      ].join("\n"),
    );
  });

  test("failure formatter includes 0ms duration and omits blank cause lines", () => {
    expect(
      formatSubagentFailureForParent(
        "child failed",
        result({
          verdict: "failed",
          finalOutput: "",
          childFailures: [
            {
              agent: "reviewer",
              exitCode: 0,
              turns: 0,
              durationMs: 0,
              cause: "   \n  ",
            },
          ],
        }),
      ),
    ).toBe(
      [
        "(failed) child failed",
        "",
        "Nested failure:",
        "- reviewer (exit 0 · 0 turns · 0ms)",
      ].join("\n"),
    );
  });

  test("failure formatter trims surrounding whitespace from non-blank cause lines", () => {
    expect(
      formatSubagentFailureForParent(
        "child failed",
        result({
          verdict: "failed",
          finalOutput: "",
          childFailures: [
            {
              agent: "reviewer",
              exitCode: 1,
              turns: 1,
              cause: "  root cause  ",
            },
          ],
        }),
      ),
    ).toBe(
      [
        "(failed) child failed",
        "",
        "Nested failure:",
        "- reviewer (exit 1 · 1 turn)",
        "  cause: root cause",
      ].join("\n"),
    );
  });

  test("failure formatter omits nested failure section for an empty leaf list", () => {
    expect(
      formatSubagentFailureForParent(
        "child failed",
        result({
          verdict: "failed",
          finalOutput: "partial output",
          childFailures: [],
        }),
      ),
    ).toBe("(failed) child failed\n\npartial output");
  });

  test.each(["favorable", "unfavorable"] as const)(
    "failure formatter keeps (no result text) outcome for blank %s body",
    (verdict) => {
      expect(
        formatSubagentFailureForParent(
          "child failed",
          result({
            verdict,
            outcome: "missing docs",
            finalOutput: "  \n",
          }),
        ),
      ).toBe("(failed) child failed\n\n(no result text) missing docs");
    },
  );

  test("failure formatter never adds (no result text) for failures with leaves", () => {
    expect(
      formatSubagentFailureForParent(
        "child failed",
        result({
          verdict: "failed",
          outcome: "some reason",
          finalOutput: "",
          childFailures: [makeChildFailure()],
        }),
      ),
    ).toBe(
      [
        "(failed) child failed",
        "",
        "Nested failure:",
        "- reviewer (exit 1 · 2 turns)",
        "  cause: child failed",
      ].join("\n"),
    );
  });

  test("parent success formatter omits nested failure section", () => {
    expect(
      formatSubagentResultForParent(
        result({
          verdict: "failed",
          finalOutput: "partial output",
          childFailures: [makeChildFailure()],
        }),
      ),
    ).toBe("partial output");
  });
});

describe("blank result text fallback for verdicts", () => {
  test.each(["favorable", "unfavorable"] as const)(
    "formats blank %s result as (no result text) <outcome>",
    (verdict) => {
      expect(
        formatSubagentResultForParent(
          result({
            verdict,
            outcome: "  2 blocking gaps  ",
            finalOutput: "  \n  ",
          }),
        ),
      ).toBe("(no result text) 2 blocking gaps");
    },
  );

  test("places (no result text) <outcome> after thinkingWarning", () => {
    expect(
      formatSubagentResultForParent(
        result({
          verdict: "unfavorable",
          outcome: "missing docs",
          finalOutput: "",
          thinkingWarning: "clamped to high",
        }),
      ),
    ).toBe("[thinking] clamped to high\n\n(no result text) missing docs");
  });

  test.each([
    { name: "failed verdict", verdict: "failed" as const },
    { name: "no verdict", verdict: undefined },
  ])("does not add (no result text) for $name", ({ verdict }) => {
    expect(
      formatSubagentResultForParent(
        result({
          verdict,
          outcome: "some reason",
          finalOutput: "",
        }),
      ),
    ).toBe("");
    expect(
      formatSubagentFailureForParent(
        "child failed",
        result({
          verdict,
          outcome: "some reason",
          finalOutput: "",
        }),
      ),
    ).toBe("(failed) child failed");
  });

  test("does not repeat outcome when result text is nonblank", () => {
    expect(
      formatSubagentResultForParent(
        result({
          verdict: "unfavorable",
          outcome: "2 blocking gaps",
          finalOutput: "Full review body.",
        }),
      ),
    ).toBe("Full review body.");
  });
});
