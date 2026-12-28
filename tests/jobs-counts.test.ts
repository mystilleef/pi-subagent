import { describe, expect, test } from "bun:test";
import { formatBatchCounts } from "../src/output/jobs-counts.js";
import type {
  ProgressStatus,
  SubagentProgressState,
} from "../src/progress/progress-state.js";
import { createDefaultFakeTheme } from "./fixtures.js";

const theme = createDefaultFakeTheme();

function states(...statuses: ProgressStatus[]): SubagentProgressState[] {
  return statuses.map((status, index) => ({
    requestId: `${status}-${index}`,
    agent: "agent",
    taskPreview: "task",
    status,
    startTime: index,
    toolCount: 0,
  }));
}

describe("batch counts formatting", () => {
  test.each([
    {
      name: "serializes no states as empty counts",
      input: states(),
      styled: "",
    },
    {
      name: "aggregates nonzero counts in status count order",
      input: states(
        "success",
        "running",
        "unfavorable",
        "success",
        "error",
        "running",
        "cancelled",
        "running",
      ),
      styled:
        "[success]✓2[/success] [warning]△1[/warning] [error]✗1[/error] [error]⊘1[/error] [accent]⟳3[/accent]",
    },
    {
      name: "omits statuses without states",
      input: states("running"),
      styled: "[accent]⟳1[/accent]",
    },
  ])("$name", (row) => {
    expect(formatBatchCounts(row.input, theme)).toBe(row.styled);
  });
});
