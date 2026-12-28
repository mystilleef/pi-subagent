import {
  afterAll,
  beforeAll,
  describe,
  expect,
  jest,
  spyOn,
  test,
} from "bun:test";
import { initTheme, rawKeyHint } from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  KeybindingsManager,
  setKeybindings,
  stripTerminalSequences,
  TUI_KEYBINDINGS,
  type TuiMouseEvent,
  visibleWidth,
} from "@earendil-works/pi-tui";
import {
  appendQueuedTask,
  resetRunQueue,
} from "../src/orchestration/run-queue.js";
import {
  attachChildSubtree,
  registerRootInstance,
  resetUsageLedger,
  transitionInstanceStatus,
} from "../src/orchestration/usage-ledger.js";
import { openJobsInspector } from "../src/output/jobs-inspector.js";
import { installJobsLine } from "../src/output/jobs-line.js";
import {
  cancelProgressState,
  clearProgressState,
  createProgressState,
  failProgressState,
  finalizeProgressState,
  getProgressState,
  markProgressResultPosted,
  patchProgressState,
  resetProgressStore,
} from "../src/progress/progress-state.js";
import type { OmittedUsage, ToolActivity } from "../src/shared/types.js";
import {
  type FakeTheme,
  type InspectorFixture,
  type InspectorFixtureOptions,
  makeInspectorContext,
  settleRoot,
  setupFixtureHooks,
  type WidgetComponent,
  waitForNextTick,
  withEnv,
} from "./fixtures.js";

setupFixtureHooks(
  disposeActiveWidgets,
  resetProgressStore,
  resetUsageLedger,
  resetRunQueue,
);

const KEY_UP = "\x1b[A";
const KEY_DOWN = "\x1b[B";
const KEY_PAGE_UP = "\x1b[5~";
const KEY_PAGE_DOWN = "\x1b[6~";
const KEY_ESCAPE = "\x1b";
const KEY_CTRL_C = "\x03";

/**
 * Width fitting a marker-themed jobs line: unlike pi's zero-width ANSI
 * styling, marker tags count toward `visibleWidth`, so narrower renders shed
 * fragments.
 */
const MARKUP_WIDTH = 400;

function makeMarkerTheme(): FakeTheme {
  return {
    fg: (color, text) => `<${color}>${text}</${color}>`,
    bg: (color, text) => `[${color}]${text}[/${color}]`,
    bold: (text) => text,
    italic: (text) => text,
    underline: (text) => text,
    strikethrough: (text) => text,
  };
}

function startInspector(fixture: InspectorFixture): Promise<void> {
  return openJobsInspector(fixture.ctx, fixture.userKey);
}

function makeJobsLine(options: InspectorFixtureOptions = {}): {
  fixture: InspectorFixture;
  line: WidgetComponent;
} {
  const fixture = makeInspectorContext(options);
  installJobsLine(fixture.ctx, fixture.userKey);
  const line = fixture.buildWidget("subagent-jobs");
  activeWidgets.push(line);
  return { fixture, line };
}

const activeWidgets: WidgetComponent[] = [];

function disposeActiveWidgets(): void {
  while (activeWidgets.length > 0) {
    activeWidgets.pop()?.dispose?.();
  }
}

function mouseEvent(
  overrides: Partial<TuiMouseEvent> & { type: TuiMouseEvent["type"] },
): TuiMouseEvent {
  return {
    button: "left",
    x: 0,
    y: 0,
    screenX: 0,
    screenY: 0,
    width: 120,
    height: 1,
    shift: false,
    alt: false,
    ctrl: false,
    ...overrides,
  };
}

function attachChild(
  requestId: string,
  agent: string,
  instanceName: string,
  omitted?: OmittedUsage,
): void {
  const root = registerRootInstance({
    id: requestId,
    agent: "root-agent",
    instanceName: "root-instance",
    startedAt: 500,
  });
  expect(root.ok).toBe(true);
  const attached = attachChildSubtree(requestId, {
    id: `${requestId}-child`,
    agent,
    instanceName,
    ordinal: 1,
    startedAt: 600,
    status: "running",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0.01,
      turns: 1,
    },
    children: [],
    ...(omitted !== undefined ? { omitted } : {}),
  });
  expect(attached.ok).toBe(true);
}

function makeOmittedDescendants(statuses: {
  running: number;
  success: number;
}): OmittedUsage {
  const count = statuses.running + statuses.success;
  const totals = {
    instances: count,
    statuses: { ...statuses, unfavorable: 0, error: 0, cancelled: 0 },
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      turns: 0,
    },
    durationMs: 0,
  };
  return { count, totals: { ...totals, byAgent: { worker: totals } } };
}

/** Launches one root at `startTime`, leaving the clock there. */
function launchRoot(
  requestId: string,
  agent: string,
  startTime: number,
  instanceName?: string,
  ordinal?: number,
): void {
  jest.setSystemTime(startTime);
  createProgressState(requestId, agent, "task", instanceName, ordinal);
}

/** Launches `count` concurrent roots `bulk-0`, `bulk-1`, … at 1 s. */
function launchRoots(count: number): void {
  for (let i = 0; i < count; i += 1) {
    launchRoot(`bulk-${i}`, "scout", 1000, "swift-otter", i + 1);
  }
}

function setContext(requestId: string, percent: number): void {
  patchProgressState(requestId, {
    contextTokens: percent,
    contextWindowTokens: 100,
  });
}

function enqueueTasks(count: number): void {
  for (let i = 0; i < count; i += 1) {
    appendQueuedTask({
      agentName: `queued-${i}`,
      task: `queued task ${i}`,
      launch: async () => ({ kind: "started" }),
    });
  }
}

function dropQueued(
  count: number,
  status: "unfavorable" | "error" | "cancelled",
): void {
  enqueueTasks(count);
  settleRoot(status);
}

/** Plain text of the only rendered row, which always fills the width. */
function rowText(line: WidgetComponent, width: number): string {
  const rows = line.render(width);
  expect(rows).toHaveLength(1);
  const row = stripTerminalSequences(rows[0] ?? "");
  expect(row).not.toContain("\n");
  expect(visibleWidth(row)).toBe(width);
  return row;
}

/** Splits a plain-theme row where its counts, and so its right side, begin. */
function splitRow(line: WidgetComponent, width: number): [string, string] {
  const row = rowText(line, width);
  const start = row.search(/[!✓△✗⊘⟳○]\d/);
  if (start < 0) throw new Error(`row has no counts: ${row}`);
  return [row.slice(2, start).trimEnd(), row.slice(start)];
}

function leftText(line: WidgetComponent, width: number): string {
  return splitRow(line, width)[0];
}

function rightText(line: WidgetComponent, width: number): string {
  return splitRow(line, width)[1];
}

/** Asserts `left` and a flush-right `right` inside `width - 2` columns. */
function expectPinnedRow(
  rendered: string,
  left: string,
  right: string,
  width: number,
): void {
  const plain = stripTerminalSequences(rendered);
  const available = width - 2;
  const gap = available - visibleWidth(left) - visibleWidth(right);
  expect(gap).toBeGreaterThanOrEqual(1);
  expect(plain).toBe(`▎ ${left}${" ".repeat(gap)}${right}`);
}

/** Asserts every given card title renders, in this top-to-bottom order. */
function expectCardOrder(
  lines: readonly string[],
  titles: readonly string[],
): void {
  const text = stripTerminalSequences(lines.join("\n"));
  const shown = titles
    .filter((title) => text.includes(title))
    .sort((a, b) => text.indexOf(a) - text.indexOf(b));
  expect(shown).toEqual([...titles]);
}

function setupScrollableBatch(): void {
  jest.setSystemTime(1000);
  createProgressState(
    "scroll-a",
    "scout",
    "inspect the parser module",
    "swift-otter",
  );
  jest.setSystemTime(2000);
  createProgressState("scroll-b", "review", "check the test suite", "bold-owl");
  attachChild("scroll-a", "explorer", "able-fox");
  attachChild("scroll-b", "worker", "calm-fox");
  patchProgressState("scroll-a", {
    toolCount: 2,
    activeToolActivity: { toolName: "bash", inputSummary: "bash: ls -la" },
    lastToolPreview: "bash: ls -la",
    modelDisplay: "provider/alpha:high",
  });
  patchProgressState("scroll-b", {
    toolCount: 1,
    activeToolActivity: {
      toolName: "read",
      inputSummary: "read: src/index.ts",
    },
    lastToolPreview: "read: src/index.ts",
    modelDisplay: "provider/beta:low",
  });
  jest.setSystemTime(5000);
}

/** `ctx` whose overlay open rejects with `error`, reporting through `notify`. */
function withFailingOverlay(
  ctx: InspectorFixture["ctx"],
  error: unknown,
  notify: InspectorFixture["ctx"]["ui"]["notify"] = ctx.ui.notify,
): InspectorFixture["ctx"] {
  return {
    ...ctx,
    ui: {
      ...ctx.ui,
      notify,
      custom: (): Promise<undefined> => Promise.reject(error),
    },
  } as unknown as InspectorFixture["ctx"];
}

function wheelEvent(wheelDelta: number): TuiMouseEvent {
  return mouseEvent({ type: "wheel", button: "none", wheelDelta });
}

let originalKeybindings: KeybindingsManager | undefined;

beforeAll(() => {
  initTheme("dark");
  originalKeybindings = getKeybindings();
  setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));
});

afterAll(() => {
  if (originalKeybindings) setKeybindings(originalKeybindings);
});

describe("jobs inspector overlay", () => {
  test("opens one focused overlay with shared status counts and close hint", async () => {
    jest.setSystemTime(1000);
    createProgressState("status-success", "alpha", "task a", "one");
    jest.setSystemTime(2000);
    createProgressState("status-error", "beta", "task b", "two");
    jest.setSystemTime(3000);
    createProgressState("status-cancelled", "gamma", "task c", "three");
    jest.setSystemTime(4000);
    createProgressState("status-running", "delta", "task d", "four");
    finalizeProgressState("status-success", "done");
    failProgressState("status-error", "build failed");
    cancelProgressState("status-cancelled", "user cancelled");

    const fixture = makeInspectorContext({
      rows: 24,
      theme: makeMarkerTheme(),
    });
    const opening = startInspector(fixture);

    expect(fixture.customCalls).toEqual([
      {
        options: {
          overlay: true,
          overlayOptions: { width: "100%", maxHeight: "80%" },
        },
      },
    ]);

    const lines = fixture.component().render(120);
    expect(stripTerminalSequences(lines[0] ?? "")).toBe(
      "<success>✓1</success> <error>✗1</error> <error>⊘1</error> <accent>⟳1</accent> · escape/ctrl+c close",
    );

    fixture.component().handleInput(KEY_ESCAPE);
    await opening;
    expect(fixture.isClosed()).toBe(true);
  });

  test("header renders the host keybinding hint for close", async () => {
    const previous = getKeybindings();
    setKeybindings(
      new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.cancel": "q" }),
    );
    try {
      createProgressState("hint-job", "hint-agent", "task", "inst");
      const fixture = makeInspectorContext({ rows: 24 });
      const opening = startInspector(fixture);
      const header = fixture.component().render(80)[0] ?? "";
      expect(stripTerminalSequences(header)).toBe("⟳1 · q close");
      fixture.component().handleInput(KEY_ESCAPE);
      await opening;
    } finally {
      setKeybindings(previous);
    }
  });

  test("renders a hint-only header when the batch clears while open", async () => {
    jest.setSystemTime(1000);
    createProgressState("emptied-batch", "scout", "task", "swift-otter");
    const fixture = makeInspectorContext({ rows: 24 });
    const opening = startInspector(fixture);
    const component = fixture.component();

    clearProgressState("emptied-batch");
    const emptied = component.render(80);
    expect(emptied).toHaveLength(1);
    expect(stripTerminalSequences(emptied[0] ?? "")).toBe(
      "escape/ctrl+c close",
    );

    component.handleInput(KEY_ESCAPE);
    await opening;
  });

  test("clips the header to the render width with an ellipsis", async () => {
    createProgressState("clipped-header", "scout", "task", "swift-otter");
    const fixture = makeInspectorContext({ rows: 24 });
    const opening = startInspector(fixture);

    const header = fixture.component().render(10)[0] ?? "";
    expect(stripTerminalSequences(header)).toBe("⟳1 · esca…");

    fixture.component().handleInput(KEY_ESCAPE);
    await opening;
  });

  test("clips a running card's activity to the render width", async () => {
    createProgressState("clipped-card", "scout", "task", "swift-otter");
    patchProgressState("clipped-card", {
      activeToolActivity: {
        toolName: "bash",
        inputSummary: "bash: echo alpha beta gamma delta",
      },
    });
    const fixture = makeInspectorContext({ rows: 100 });
    const opening = startInspector(fixture);

    const text = stripTerminalSequences(
      fixture.component().render(28).join("\n"),
    );
    expect(text).toContain("bash echo alpha bet…");

    fixture.component().handleInput(KEY_ESCAPE);
    await opening;
  });

  test("shows every expanded card with the running root before settled and posted cards", async () => {
    jest.setSystemTime(1000);
    createProgressState("card-run", "scout", "inspect parser", "swift-otter");
    jest.setSystemTime(2000);
    createProgressState("card-ok", "review", "check tests", "bold-owl");
    jest.setSystemTime(3000);
    createProgressState("card-err", "fixer", "repair build", "calm-fox");
    jest.setSystemTime(4000);
    createProgressState("card-stopped", "stopper", "stop work", "dusk-elk");
    attachChild("card-run", "explorer", "able-fox");
    attachChild("card-ok", "worker", "bold-owl");
    attachChild("card-err", "tester", "calm-fox");
    attachChild("card-stopped", "reviewer", "dusk-elk");
    patchProgressState("card-run", {
      toolCount: 2,
      activeToolActivity: { toolName: "bash", inputSummary: "bash: ls -la" },
      lastToolPreview: "bash: ls -la",
      modelDisplay: "provider/run:high",
    });
    patchProgressState("card-ok", { modelDisplay: "provider/ok:low" });
    patchProgressState("card-err", { modelDisplay: "provider/err:low" });
    patchProgressState("card-stopped", {
      modelDisplay: "provider/stopped:low",
    });
    jest.setSystemTime(5000);
    finalizeProgressState("card-ok", "tests passed");
    markProgressResultPosted("card-ok");
    jest.setSystemTime(6000);
    cancelProgressState("card-stopped", "user cancelled");
    jest.setSystemTime(7000);
    failProgressState("card-err", "build failed");

    const fixture = makeInspectorContext({ rows: 100 });
    const opening = startInspector(fixture);
    const lines = fixture.component().render(120);
    const text = lines.join("\n");

    expect(lines[0]).toContain("✓1 ✗1 ⊘1 ⟳1");

    expectCardOrder(lines, [
      "scout swift-otter",
      "fixer calm-fox",
      "stopper dusk-elk",
      "review bold-owl",
    ]);

    for (const expected of [
      "[running]",
      "[success]",
      "[error]",
      "[cancelled]",
      "inspect parser",
      "check tests",
      "repair build",
      "stop work",
      "bash ls -la",
      "tests passed",
      "build failed",
      "user cancelled",
      "explorer able-fox",
      "worker bold-owl",
      "tester calm-fox",
      "reviewer dusk-elk",
      "provider/run:high",
      "provider/ok:low",
      "provider/err:low",
      "provider/stopped:low",
    ]) {
      expect(text).toContain(expected);
    }
    expect(text.match(/spawned/g)).toHaveLength(4);

    fixture.component().handleInput(KEY_ESCAPE);
    await opening;
  });

  test("reorders cards on redraw as roots settle, post results, and launch", async () => {
    const ada = "scout ada";
    const bob = "review bob";
    const cyd = "fixer cyd";
    const dee = "tester dee";
    jest.setSystemTime(1000);
    createProgressState("order-a", "scout", "first task", "ada");
    jest.setSystemTime(2000);
    createProgressState("order-b", "review", "second task", "bob");
    jest.setSystemTime(3000);
    createProgressState("order-c", "fixer", "third task", "cyd");
    const fixture = makeInspectorContext({ rows: 100 });
    const opening = startInspector(fixture);
    const component = fixture.component();
    expectCardOrder(component.render(120), [ada, bob, cyd]);

    jest.setSystemTime(4000);
    finalizeProgressState("order-b", "tests passed");
    expectCardOrder(component.render(120), [ada, cyd, bob]);
    markProgressResultPosted("order-b");
    expectCardOrder(component.render(120), [ada, cyd, bob]);

    jest.setSystemTime(5000);
    failProgressState("order-a", "build failed");
    expectCardOrder(component.render(120), [cyd, ada, bob]);

    jest.setSystemTime(6000);
    createProgressState("order-d", "tester", "fourth task", "dee");
    expectCardOrder(component.render(120), [cyd, dee, ada, bob]);

    jest.setSystemTime(7000);
    cancelProgressState("order-c", "user cancelled");
    expectCardOrder(component.render(120), [dee, cyd, ada, bob]);

    component.handleInput(KEY_ESCAPE);
    await opening;
  });

  test("re-reads membership and progress each render and replaces the batch live", async () => {
    jest.setSystemTime(1000);
    createProgressState("live-a", "alpha", "first task", "able-falcon");
    patchProgressState("live-a", {
      activeToolActivity: { toolName: "bash", inputSummary: "bash: echo one" },
      lastToolPreview: "bash: echo one",
    });
    const fixture = makeInspectorContext({ rows: 30 });
    const opening = startInspector(fixture);
    const component = fixture.component();

    const first = component.render(120).join("\n");
    expect(first).toContain("alpha able-falcon");
    expect(first).toContain("first task");
    expect(first).toContain("echo one");
    expect(first).toContain("⟳1");

    patchProgressState("live-a", {
      activeToolActivity: { toolName: "bash", inputSummary: "bash: echo two" },
      lastToolPreview: "bash: echo two",
    });
    const updated = component.render(120).join("\n");
    expect(updated).toContain("echo two");
    expect(updated).not.toContain("echo one");

    finalizeProgressState("live-a", "finished one");
    const settled = component.render(120).join("\n");
    expect(settled).toContain("✓1");
    expect(settled).not.toContain("⟳1");
    expect(settled).toContain("finished one");

    jest.setSystemTime(5000);
    createProgressState("live-b", "beta", "second task", "bold-owl");
    const replaced = component.render(120).join("\n");
    expect(replaced).toContain("beta bold-owl");
    expect(replaced).toContain("second task");
    expect(replaced).toContain("⟳1");
    expect(replaced).not.toContain("alpha able-falcon");
    expect(replaced).not.toContain("first task");
    expect(replaced).not.toContain("finished one");
    expect(replaced).not.toContain("✓1");

    component.handleInput(KEY_ESCAPE);
    await opening;
  });

  test("caps header plus content at 80% of terminal rows and scrolls one row or page", async () => {
    setupScrollableBatch();
    const fixture = makeInspectorContext({ rows: 1000 });
    const opening = startInspector(fixture);
    const component = fixture.component();
    const full = component.render(120);
    const header = full[0];
    const content = full.slice(1);
    expect(content.length).toBeGreaterThan(10);

    fixture.setRows(10);
    const cap = Math.floor((10 * 80) / 100);
    const visible = cap - 1;
    const windowed = component.render(120);
    expect(windowed).toHaveLength(cap);
    expect(windowed[0]).toBe(header);
    expect(windowed.slice(1)).toEqual(content.slice(0, visible));

    component.handleInput(KEY_DOWN);
    const down = component.render(120);
    expect(down[0]).toBe(header);
    expect(down.slice(1)).toEqual(content.slice(1, 1 + visible));

    component.handleInput(KEY_UP);
    expect(component.render(120).slice(1)).toEqual(content.slice(0, visible));

    component.handleInput(KEY_PAGE_DOWN);
    expect(component.render(120).slice(1)).toEqual(
      content.slice(visible, visible + visible),
    );

    const maxOffset = Math.max(0, content.length - visible);
    for (let i = 0; i < Math.ceil(maxOffset / visible) + 1; i += 1) {
      component.handleInput(KEY_PAGE_DOWN);
    }
    expect(component.render(120).slice(1)).toEqual(
      content.slice(maxOffset, maxOffset + visible),
    );

    component.handleInput(KEY_PAGE_UP);
    const pageUpOffset = Math.max(0, maxOffset - visible);
    expect(component.render(120).slice(1)).toEqual(
      content.slice(pageUpOffset, pageUpOffset + visible),
    );

    component.handleInput(KEY_ESCAPE);
    await opening;
  });

  test("rounds a fractional 80% row cap down to whole rows", async () => {
    setupScrollableBatch();
    const fixture = makeInspectorContext({ rows: 12 });
    const opening = startInspector(fixture);
    const component = fixture.component();
    expect(component.render(120)).toHaveLength(9);
    component.handleInput(KEY_ESCAPE);
    await opening;
  });

  test("keeps the window at zero content rows when the terminal is one row tall", async () => {
    setupScrollableBatch();
    const fixture = makeInspectorContext({ rows: 1 });
    const opening = startInspector(fixture);
    const component = fixture.component();
    expect(component.render(120)).toHaveLength(1);
    component.handleInput(KEY_DOWN);
    expect(component.render(120)).toHaveLength(1);
    component.handleInput(KEY_PAGE_DOWN);
    expect(component.render(120)).toHaveLength(1);
    component.handleInput(KEY_ESCAPE);
    await opening;
  });
  test("clamps scroll offset on resize and batch shrinkage", async () => {
    setupScrollableBatch();
    const fixture = makeInspectorContext({ rows: 1000 });
    const opening = startInspector(fixture);
    const component = fixture.component();
    const full = component.render(120);
    const content = full.slice(1);

    fixture.setRows(10);
    const visible = Math.floor((10 * 80) / 100) - 1;
    for (let i = 0; i < content.length; i += 1) {
      component.handleInput(KEY_DOWN);
    }
    expect(component.render(120).slice(1)).toEqual(
      content.slice(content.length - visible),
    );

    fixture.setRows(200);
    const resized = component.render(120);
    expect(resized).toEqual(full);

    fixture.setRows(10);
    expect(component.render(120).slice(1)).toEqual(content.slice(0, visible));

    for (let i = 0; i < content.length; i += 1) {
      component.handleInput(KEY_DOWN);
    }
    expect(component.render(120).slice(1)).toEqual(
      content.slice(content.length - visible),
    );

    finalizeProgressState("scroll-a", "done one");
    finalizeProgressState("scroll-b", "done two");
    jest.setSystemTime(9000);
    createProgressState("scroll-small", "tiny", "small task", "tiny-inst");
    const shrunk = component.render(120);
    expect(shrunk.length).toBeGreaterThan(1);
    const shrunkText = shrunk.join("\n");
    expect(shrunkText).toContain("tiny tiny-inst");
    expect(shrunkText).toContain("small task");
    expect(shrunkText).not.toContain("scout swift-otter");

    component.handleInput(KEY_ESCAPE);
    await opening;
  });

  test("moves content by signed wheel delta only in fullscreen mode", async () => {
    setupScrollableBatch();
    const fixture = makeInspectorContext({ rows: 1000 });
    const opening = startInspector(fixture);
    const component = fixture.component();
    const full = component.render(120);
    const content = full.slice(1);

    fixture.setRows(10);
    const visible = Math.floor((10 * 80) / 100) - 1;
    expect(content.length).toBeGreaterThan(visible + 4);
    expect(component.render(120).slice(1)).toEqual(content.slice(0, visible));

    expect(component.handleMouse(wheelEvent(-2))).toEqual({ handled: true });
    expect(component.render(120).slice(1)).toEqual(content.slice(0, visible));

    expect(component.handleMouse(wheelEvent(4))).toEqual({ handled: true });
    expect(component.render(120).slice(1)).toEqual(
      content.slice(4, 4 + visible),
    );

    expect(component.handleMouse(wheelEvent(-3))).toEqual({ handled: true });
    expect(component.render(120).slice(1)).toEqual(
      content.slice(1, 1 + visible),
    );

    expect(
      component.handleMouse(mouseEvent({ type: "click" })),
    ).toBeUndefined();

    fixture.setMode("regular");
    expect(component.handleMouse(wheelEvent(4))).toBeUndefined();
    expect(component.render(120).slice(1)).toEqual(
      content.slice(1, 1 + visible),
    );

    component.handleInput(KEY_ESCAPE);
    await opening;
  });

  test("treats a wheel event without a delta as zero scroll", async () => {
    setupScrollableBatch();
    const fixture = makeInspectorContext({ rows: 1000 });
    const opening = startInspector(fixture);
    const component = fixture.component();
    const top = component.render(120).slice(1);

    fixture.setRows(10);
    expect(component.handleMouse(wheelEvent(4))).toEqual({ handled: true });
    const scrolled = component.render(120).slice(1);
    expect(scrolled).not.toEqual(top);

    expect(
      component.handleMouse(mouseEvent({ type: "wheel", button: "none" })),
    ).toEqual({ handled: true });
    expect(component.render(120).slice(1)).toEqual(scrolled);

    component.handleInput(KEY_ESCAPE);
    await opening;
  });

  test("closes on default cancel keys and allows reopening", async () => {
    createProgressState("cancel-job", "cancel-agent", "task");
    const fixture = makeInspectorContext({ rows: 24 });

    const first = startInspector(fixture);
    fixture.component().handleInput(KEY_ESCAPE);
    await first;
    expect(fixture.isClosed()).toBe(true);
    expect(fixture.customCalls).toHaveLength(1);

    const second = startInspector(fixture);
    expect(fixture.customCalls).toHaveLength(2);
    fixture.component().handleInput(KEY_CTRL_C);
    await second;
    expect(fixture.isClosed()).toBe(true);
  });

  test("closes on the configured user key and allows reopening", async () => {
    createProgressState("user-key-job", "key-agent", "task");
    const fixture = makeInspectorContext({ rows: 24, userKey: "alt+j" });

    const first = startInspector(fixture);
    const component = fixture.component();
    component.handleInput("j");
    component.handleInput("\x1bx");
    expect(fixture.isClosed()).toBe(false);

    component.handleInput("\x1bj");
    await first;
    expect(fixture.isClosed()).toBe(true);
    expect(fixture.customCalls).toHaveLength(1);

    const second = startInspector(fixture);
    expect(fixture.customCalls).toHaveLength(2);
    fixture.component().handleInput("\x1bj");
    await second;
    expect(fixture.isClosed()).toBe(true);
  });

  test("does not close on a user-key press when no key is configured", async () => {
    createProgressState("unkeyed-job", "unkeyed-agent", "task");
    const fixture = makeInspectorContext({ rows: 24 });

    const opening = startInspector(fixture);
    fixture.component().handleInput("\x1bj");
    expect(fixture.isClosed()).toBe(false);

    fixture.component().handleInput(KEY_ESCAPE);
    await opening;
    expect(fixture.isClosed()).toBe(true);
  });

  test("notifies instead of opening before any batch", async () => {
    const fixture = makeInspectorContext();
    await startInspector(fixture);
    expect(fixture.notices).toEqual(["No /run jobs in this session."]);
    expect(fixture.customCalls).toEqual([]);
    expect(fixture.peekComponent()).toBeUndefined();
  });

  test("rejects duplicate opens while showing and reopens after close", async () => {
    createProgressState("dup-job", "dup-agent", "task");
    const first = makeInspectorContext();
    const second = makeInspectorContext();
    const opening = startInspector(first);
    const duplicate = startInspector(second);
    await duplicate;
    expect(first.customCalls).toHaveLength(1);
    expect(second.customCalls).toEqual([]);
    expect(second.notices).toEqual([]);

    first.component().handleInput(KEY_ESCAPE);
    await opening;

    const reopened = startInspector(second);
    expect(second.customCalls).toHaveLength(1);
    second.component().handleInput(KEY_ESCAPE);
    await reopened;
  });
  test("releases the open guard when the overlay open rejects so later opens still work", async () => {
    createProgressState("reject-job", "reject-agent", "task");
    const fixture = makeInspectorContext();
    const failingCtx = withFailingOverlay(
      fixture.ctx,
      new Error("overlay open failed"),
    );
    await expect(
      openJobsInspector(failingCtx, fixture.userKey),
    ).rejects.toThrow("overlay open failed");

    const reopened = startInspector(fixture);
    expect(fixture.customCalls).toHaveLength(1);
    fixture.component().handleInput(KEY_ESCAPE);
    await reopened;
    expect(fixture.isClosed()).toBe(true);
  });
});

describe("jobs line widget", () => {
  describe("visibility", () => {
    test("hides before any batch, at width <= 2, under five seconds, and after sub-5s settlement", () => {
      const { line } = makeJobsLine();
      expect(line.render(80)).toEqual([]);

      launchRoot("line-wait", "scout", 1000, "swift-otter");
      jest.setSystemTime(5999);
      expect(line.render(80)).toEqual([]);

      jest.setSystemTime(6000);
      expect(line.render(1)).toEqual([]);
      expect(line.render(2)).toEqual([]);
      expect(line.render(3)).toHaveLength(1);
      expectPinnedRow(
        line.render(80)[0] ?? "",
        "scout swift-otter → thinking",
        "⟳1 · 1 agent | ↳1 |      5s | /jobs live",
        80,
      );

      // A batch ending within its first five seconds never shows.
      resetProgressStore();
      launchRoot("short-job", "scout", 100_000, "swift-otter");
      jest.setSystemTime(104_999);
      finalizeProgressState("short-job", "done");
      expect(line.render(80)).toEqual([]);
      jest.setSystemTime(106_000);
      expect(line.render(80)).toEqual([]);
    });

    test("times the reveal and clock from the first launch after that root settles", () => {
      launchRoot("anchor-open", "scout", 1000, "swift-otter");
      launchRoot("anchor-late", "review", 4000, "bold-owl");
      finalizeProgressState("anchor-open", "done");
      const { line } = makeJobsLine();

      jest.setSystemTime(5999);
      expect(line.render(80)).toEqual([]);

      jest.setSystemTime(6000);
      expectPinnedRow(
        line.render(80)[0] ?? "",
        "review bold-owl → thinking",
        "✓1 ⟳1 · 1 agent | ↳1 |      5s | /jobs live",
        80,
      );
    });

    test("lingers unchanged for exactly 15 seconds after the last root settles", () => {
      launchRoot("linger-open", "scout", 1000, "swift-otter");
      launchRoot("linger-late", "review", 2000, "bold-owl");
      jest.setSystemTime(3000);
      finalizeProgressState("linger-open", "done first");
      jest.setSystemTime(7000);
      finalizeProgressState("linger-late", "done second");
      const { line } = makeJobsLine();

      for (const now of [7000, 14_000, 21_999]) {
        jest.setSystemTime(now);
        expectPinnedRow(
          line.render(80)[0] ?? "",
          "done",
          "✓2 |      6s | /jobs live",
          80,
        );
      }
      jest.setSystemTime(22_000);
      expect(line.render(80)).toEqual([]);
    });

    test("replaces a lingering batch once the next one launches", () => {
      launchRoot("replace-a", "scout", 1000);
      jest.setSystemTime(6000);
      finalizeProgressState("replace-a", "done");
      const { line } = makeJobsLine();
      expect(line.render(80)).toHaveLength(1);

      launchRoot("replace-b", "review", 7000);
      expect(line.render(80)).toEqual([]);
      jest.setSystemTime(12_000);
      expect(rowText(line, 80)).toContain("review → thinking");
    });

    test("hides an ended batch while the clock precedes its end", () => {
      launchRoot("future-settle", "scout", 10_000);
      jest.setSystemTime(16_000);
      finalizeProgressState("future-settle", "done");
      const { line } = makeJobsLine();

      jest.setSystemTime(15_999);
      expect(line.render(80)).toEqual([]);
    });

    test("keeps one row, counts, and clock across dequeue, slow approval, launch, and final drop", async () => {
      const approval = Promise.withResolvers<void>();
      launchRoot("drain-a", "scout", 1000, "swift-otter");
      appendQueuedTask({
        agentName: "review",
        task: "queued review",
        launch: async (onRootCreated) => {
          await approval.promise;
          launchRoot("drain-b", "review", 61_000, "bold-owl");
          onRootCreated();
          return { kind: "started" };
        },
      });
      enqueueTasks(2);
      const { line } = makeJobsLine();

      jest.setSystemTime(7000);
      expectPinnedRow(
        line.render(100)[0] ?? "",
        "scout swift-otter → thinking",
        "⟳1 ○3 · 1 agent | ↳1 |      6s | /jobs live",
        100,
      );

      jest.setSystemTime(8000);
      finalizeProgressState("drain-a", "done");
      settleRoot("success");
      expectPinnedRow(
        line.render(100)[0] ?? "",
        "starting",
        "✓1 ○3 · 0 agents | ↳- |      7s | /jobs live",
        100,
      );

      await waitForNextTick();
      jest.setSystemTime(60_000);
      expectPinnedRow(
        line.render(100)[0] ?? "",
        "starting",
        "✓1 ○3 · 0 agents | ↳- |     59s | /jobs live",
        100,
      );

      approval.resolve();
      await waitForNextTick();
      expectPinnedRow(
        line.render(100)[0] ?? "",
        "review bold-owl → thinking",
        "✓1 ⟳1 ○2 · 1 agent | ↳1 |   1m 0s | /jobs live",
        100,
      );

      jest.setSystemTime(65_000);
      failProgressState("drain-b", "disk full");
      settleRoot("error");
      for (const now of [65_000, 79_999]) {
        jest.setSystemTime(now);
        expectPinnedRow(
          line.render(100)[0] ?? "",
          "failed: review bold-owl (disk full) · dropped 2 queued",
          "✓1 ✗1 |   1m 4s | /jobs live",
          100,
        );
      }
      jest.setSystemTime(80_000);
      expect(line.render(100)).toEqual([]);
    });
  });

  describe("batch summary", () => {
    test("holds the earliest running root through updates and launches until it settles", () => {
      // Equal starts fall back to launch order.
      launchRoot("focus-a", "alpha", 1000);
      launchRoot("focus-b", "beta", 1000);
      launchRoot("focus-c", "gamma", 2000);
      const { line } = makeJobsLine();
      const focusAt = (now: number): string => {
        jest.setSystemTime(now);
        return leftText(line, 120);
      };

      expect(focusAt(6000)).toBe("alpha → thinking");
      patchProgressState("focus-c", { toolCount: 1 });
      patchProgressState("focus-b", { toolCount: 1 });
      expect(focusAt(7000)).toBe("alpha → thinking");
      launchRoot("focus-d", "delta", 8000);
      expect(focusAt(8000)).toBe("alpha → thinking");

      finalizeProgressState("focus-a", "done");
      expect(focusAt(9000)).toBe("beta → thinking");
      failProgressState("focus-b", "boom");
      expect(focusAt(10_000)).toBe("gamma → thinking");
      cancelProgressState("focus-c");
      expect(focusAt(11_000)).toBe("delta → thinking");
    });

    test("focuses the earliest start over launch order after the clock steps back", () => {
      launchRoot("clock-later", "alpha", 2000);
      launchRoot("clock-earlier", "beta", 1000);
      jest.setSystemTime(7000);
      expect(leftText(makeJobsLine().line, 120)).toBe("beta → thinking");
    });

    test("orders and styles every count with high context included in running", () => {
      launchRoot("count-high", "scout", 1000);
      launchRoot("count-run", "scout", 1000);
      launchRoot("count-ok", "scout", 1000);
      launchRoot("count-err", "scout", 1000);
      launchRoot("count-stop", "scout", 1000);
      setContext("count-high", 85);
      setContext("count-ok", 95);
      finalizeProgressState("count-ok", "done");
      failProgressState("count-err", "boom");
      cancelProgressState("count-stop", "stop");
      enqueueTasks(2);
      jest.setSystemTime(6000);

      expect(rightText(makeJobsLine().line, 120)).toStartWith(
        "!1 ✓1 ✗1 ⊘1 ⟳2 ○2 · 2 agents |",
      );
      const { line } = makeJobsLine({ theme: makeMarkerTheme() });
      expect(line.render(MARKUP_WIDTH)[0]).toContain(
        "<warning>!1</warning> <success>✓1</success> <error>✗1</error> <muted>⊘1</muted> <accent>⟳2</accent> <dim>○2</dim> · <dim>2 agents</dim><dim> | </dim><dim>↳1</dim><dim> | </dim><dim>     5s</dim><dim> | </dim><dim>/jobs live</dim>",
      );
    });

    test("counts a single waiting task", () => {
      launchRoot("waiting-job", "scout", 1000);
      enqueueTasks(1);
      jest.setSystemTime(6000);
      expect(rightText(makeJobsLine().line, 120)).toStartWith(
        "⟳1 ○1 · 1 agent |",
      );
    });

    test.each([
      { name: "79.5% rounding up", tokens: 159, window: 200, high: true },
      { name: "79.4% rounding down", tokens: 794, window: 1000, high: false },
      {
        name: "non-finite usage",
        tokens: Number.POSITIVE_INFINITY,
        window: 100,
        high: false,
      },
      { name: "an unknown window", tokens: 90, window: 0, high: false },
    ])("counts $name as high context: $high", ({ tokens, window, high }) => {
      launchRoot("ctx-job", "scout", 1000);
      patchProgressState("ctx-job", {
        contextTokens: tokens,
        contextWindowTokens: window,
      });
      jest.setSystemTime(6000);
      expect(rightText(makeJobsLine().line, 120)).toStartWith(
        high ? "!1 ⟳1 ·" : "⟳1 ·",
      );
    });

    test("counts running roots once plus only their running descendants", () => {
      launchRoot("agents-tree", "scout", 1000);
      attachChild(
        "agents-tree",
        "explorer",
        "able-fox",
        makeOmittedDescendants({ running: 3, success: 2 }),
      );
      launchRoot("agents-bare", "review", 1000);
      launchRoot("agents-settled", "fixer", 1000);
      attachChild("agents-settled", "worker", "calm-fox");
      finalizeProgressState("agents-settled", "done");
      jest.setSystemTime(6000);

      // Tree root, its child, three omitted runners, and the usage-free root.
      expect(rightText(makeJobsLine().line, 120)).toStartWith(
        "✓1 ⟳2 · 6 agents |",
      );
    });

    test("counts a running root whose usage record already settled", () => {
      launchRoot("agents-early", "scout", 1000);
      attachChild("agents-early", "explorer", "able-fox");
      expect(transitionInstanceStatus("agents-early", "success").ok).toBe(true);
      jest.setSystemTime(6000);
      expect(rightText(makeJobsLine().line, 120)).toStartWith("⟳1 · 1 agent |");
    });

    test.each([
      { total: 999, compact: "999" },
      { total: 1000, compact: "1.0k" },
      { total: 12_000, compact: "12k" },
    ])(
      "compacts $total waiting tasks and agents to $compact",
      ({ total, compact }) => {
        launchRoot("compact-job", "scout", 1000);
        attachChild(
          "compact-job",
          "explorer",
          "able-fox",
          makeOmittedDescendants({ running: total - 2, success: 0 }),
        );
        enqueueTasks(total);
        jest.setSystemTime(6000);
        expect(rightText(makeJobsLine().line, 120)).toStartWith(
          `⟳1 ○${compact} · ${compact} agents |`,
        );
      },
    );

    test.each([
      { total: 999, compact: "999" },
      { total: 1000, compact: "1.0k" },
    ])(
      "compacts $total high-context and running roots to $compact",
      ({ total, compact }) => {
        launchRoots(total);
        for (let i = 0; i < total; i += 1) setContext(`bulk-${i}`, 90);
        jest.setSystemTime(6000);
        expect(rightText(makeJobsLine().line, 120)).toStartWith(
          `!${compact} ⟳${compact} · ${compact} agents |`,
        );
      },
    );

    test("styles the same number of fragments at 10 and 1,000 jobs", () => {
      const callsFor = (roots: number, settle: boolean): number[] => {
        resetProgressStore();
        resetRunQueue();
        launchRoots(roots);
        jest.setSystemTime(6000);
        if (settle) {
          for (let i = 0; i < roots; i += 1)
            failProgressState(`bulk-${i}`, "disk full");
        }
        let calls = 0;
        const theme = makeMarkerTheme();
        const { line } = makeJobsLine({
          theme: {
            ...theme,
            fg: (_color, text) => {
              calls += 1;
              return text;
            },
          },
        });
        return [30, 60, 90, 120].map((width) => {
          calls = 0;
          expect(line.render(width)).toHaveLength(1);
          return calls;
        });
      };

      for (const settle of [false, true]) {
        const few = callsFor(10, settle);
        expect(Math.min(...few)).toBeGreaterThan(0);
        expect(callsFor(1000, settle)).toEqual(few);
      }
    });
  });

  describe("fit", () => {
    test("renders one row of exactly the width across widths and counts up to 1,000 roots plus 1,000 waiting", () => {
      for (const roots of [1, 10, 1000]) {
        for (const waiting of [0, 1, 1000]) {
          resetProgressStore();
          resetRunQueue();
          launchRoots(roots);
          enqueueTasks(waiting);
          setContext("bulk-0", 90);
          jest.setSystemTime(3_724_000);
          const { line } = makeJobsLine();
          for (let width = 3; width <= 160; width += 1) rowText(line, width);

          for (let i = 0; i < roots; i += 1)
            failProgressState(`bulk-${i}`, "构建失败: exit code 1 in tests");
          settleRoot("error");
          for (let width = 3; width <= 160; width += 1) rowText(line, width);
        }
      }
    });

    test("fits ANSI-styled fragments at every width exactly like unstyled ones", () => {
      launchRoot("ansi-job", "scout", 1000, "swift-otter");
      patchProgressState("ansi-job", {
        activeToolActivity: {
          toolName: "subagent",
          inputSummary: "subagent: explorer",
          instanceName: "able-fox",
          child: { toolName: "read", inputSummary: "read: src/index.ts" },
        },
      });
      jest.setSystemTime(35_000);
      const plain = makeJobsLine().line;
      const styled = makeJobsLine({
        theme: {
          ...makeMarkerTheme(),
          fg: (_color, text) => `\x1b[2m${text}\x1b[22m`,
        },
      }).line;

      for (let width = 3; width <= 120; width += 1) {
        expect(rowText(styled, width)).toBe(rowText(plain, width));
      }
    });

    test("keeps the right text and position identical for short and long identities", () => {
      const rightsFor = (agent: string, nickname?: string): string[] => {
        resetProgressStore();
        launchRoot("anchor-job", agent, 1000, nickname, 2);
        patchProgressState("anchor-job", {
          activeToolActivity: {
            toolName: "subagent",
            inputSummary: `subagent: ${agent}`,
            instanceName: nickname,
          },
        });
        jest.setSystemTime(40_000);
        const { line } = makeJobsLine();
        return Array.from({ length: 158 }, (_, index) => {
          const row = rowText(line, index + 3);
          const start = row.indexOf("⟳");
          return `${start}:${row.slice(start)}`;
        });
      };

      expect(rightsFor("a")).toEqual(
        rightsFor("very-long-agent-name-for-a-reviewer", "extraordinary-otter"),
      );
    });

    const KEYLESS = { full: " | /jobs live", short: " | /jobs" };
    const KEYED = { full: " | alt+j jobs", short: " | alt+j" };
    const liveForms = ({ full, short }: typeof KEYLESS): string[] => [
      `⟳1 · 1 agent | ↳1 |      5s${full}`,
      `⟳1 · 1 agent | ↳1 |      5s${short}`,
      "⟳1 · 1 agent | ↳1 |      5s",
      "⟳1 | ↳1 |      5s",
      "⟳1 |      5s",
      "⟳1",
    ];
    const endedForms = ({ full, short }: typeof KEYLESS): string[] => [
      `✓1 |      5s${full}`,
      `✓1 |      5s${short}`,
      "✓1 |      5s",
      "✓1",
    ];

    test.each([
      { name: "live without a key", ended: false, forms: liveForms(KEYLESS) },
      {
        name: "live with a key",
        ended: false,
        userKey: "alt+j" as const,
        forms: liveForms(KEYED),
      },
      { name: "ended without a key", ended: true, forms: endedForms(KEYLESS) },
      {
        name: "ended with a key",
        ended: true,
        userKey: "alt+j" as const,
        forms: endedForms(KEYED),
      },
    ])(
      "sheds right items in order at the 32-column left reserve: $name",
      ({ ended, userKey, forms }) => {
        launchRoot("ladder-job", "scout", 1000);
        jest.setSystemTime(6000);
        if (ended) finalizeProgressState("ladder-job", "done");
        const { line } = makeJobsLine(userKey ? { userKey } : {});

        forms.forEach((form, index) => {
          const barer = forms[index + 1];
          if (barer === undefined) return;
          // Bar prefix, reserved left side, and separating space.
          const narrowest = 2 + 32 + 1 + visibleWidth(form);
          expect(rightText(line, narrowest)).toBe(form);
          expect(rightText(line, narrowest - 1)).toBe(barer);
        });
      },
    );

    test("styles the configured key hint like pi", () => {
      launchRoot("key-job", "scout", 1000);
      jest.setSystemTime(6000);
      const { line } = makeJobsLine({ userKey: "alt+j" });
      expect(line.render(120)[0]).toEndWith(rawKeyHint("alt+j", "jobs"));
    });

    test("dims the short key hint once the full hint no longer fits", () => {
      launchRoot("short-key-job", "scout", 1000);
      jest.setSystemTime(6000);
      const fgCalls: Array<[string, string]> = [];
      const trackingTheme: FakeTheme = {
        ...makeMarkerTheme(),
        fg: (color, text) => {
          fgCalls.push([color, text]);
          return text;
        },
      };
      const { line } = makeJobsLine({
        theme: trackingTheme,
        userKey: "alt+j",
      });
      const right = "⟳1 · 1 agent | ↳1 |      5s | alt+j";
      // Bar prefix, reserved left side, and separating space.
      const narrowest = 2 + 32 + 1 + visibleWidth(right);
      expect(rightText(line, narrowest)).toBe(right);
      expect(fgCalls).toContainEqual(["dim", "alt+j"]);
    });

    test.each([
      {
        name: "live without a key",
        ended: false,
        expected: "⟳1 · 1 agent | ↳1 |      5s",
      },
      {
        name: "live with a key",
        ended: false,
        userKey: "alt+j" as const,
        expected: "⟳1 · 1 agent | ↳1 |      5s",
      },
      {
        name: "ended without a key",
        ended: true,
        expected: "✓1 |      5s",
      },
      {
        name: "ended with a key",
        ended: true,
        userKey: "alt+j" as const,
        expected: "✓1 |      5s",
      },
    ])(
      "hides the hint without a trailing divider when PI_SUBAGENT_JOBS_HINT=0: $name",
      ({ ended, userKey, expected }) => {
        launchRoot("no-hint-job", "scout", 1000);
        jest.setSystemTime(6000);
        if (ended) finalizeProgressState("no-hint-job", "done");
        const { line } = makeJobsLine(userKey ? { userKey } : {});
        withEnv({ PI_SUBAGENT_JOBS_HINT: "0" }, () => {
          expect(rightText(line, 120)).toBe(expected);
        });
      },
    );

    test.each([
      { name: "unset", value: undefined },
      { name: "empty", value: "" },
      { name: "1", value: "1" },
      { name: "false", value: "false" },
      { name: "off", value: "off" },
    ])("keeps the hint when PI_SUBAGENT_JOBS_HINT is $name", ({ value }) => {
      launchRoot("show-hint-job", "scout", 1000);
      jest.setSystemTime(6000);
      const { line } = makeJobsLine();
      withEnv({ PI_SUBAGENT_JOBS_HINT: value }, () => {
        expect(rightText(line, 120)).toBe(
          "⟳1 · 1 agent | ↳1 |      5s | /jobs live",
        );
      });
    });

    test.each([
      { width: 12, row: "▎ … ✓1 ✗1 ⟳1" },
      { width: 11, row: "▎  ✓1 ✗1 ⟳1" },
      { width: 10, row: "▎ ✓1 ✗1 ⟳1" },
      { width: 9, row: "▎ ✓1 ✗1 …" },
      { width: 4, row: "▎ ✓…" },
      { width: 3, row: "▎ …" },
    ])(
      "hides the left side, then clips the counts at width $width",
      ({ width, row }) => {
        launchRoot("narrow-ok", "scout", 1000);
        launchRoot("narrow-err", "scout", 1000);
        launchRoot("narrow-run", "scout", 1000);
        finalizeProgressState("narrow-ok", "done");
        failProgressState("narrow-err", "boom");
        jest.setSystemTime(6000);
        expect(rowText(makeJobsLine().line, width)).toBe(row);
      },
    );

    test("freezes the clock in live hours once a long batch ends", () => {
      launchRoot("hours-job", "scout", 1000);
      const { line } = makeJobsLine();
      jest.setSystemTime(8_101_000);
      expect(rightText(line, 120)).toBe(
        "⟳1 · 1 agent | ↳1 |  2h 15m | /jobs live",
      );
      finalizeProgressState("hours-job", "done");
      jest.setSystemTime(8_115_000);
      expect(rightText(line, 120)).toBe("✓1 |  2h 15m | /jobs live");
    });
  });

  describe("running left side", () => {
    const bash = { toolName: "bash", inputSummary: "bash: rm -rf /tmp/x.txt" };
    const redacted = { toolName: "tool", inputSummary: "(running...)" };
    const explorer = {
      toolName: "subagent",
      inputSummary: "subagent: explorer",
      instanceName: "able-fox",
      ordinal: 2,
    };
    const reviewer = {
      toolName: "subagent",
      inputSummary: "subagent: reviewer",
      instanceName: "calm-elk",
      ordinal: 1,
    };

    test.each<{
      name: string;
      activity: ToolActivity | undefined;
      left: string;
      level: number;
    }>([
      {
        name: "level 1 thinking",
        activity: undefined,
        left: "scout #2 swift-otter → thinking",
        level: 1,
      },
      {
        name: "level 1 running a tool",
        activity: bash,
        left: "scout #2 swift-otter → bash",
        level: 1,
      },
      {
        name: "level 1 running a redacted tool",
        activity: { toolName: "tool", inputSummary: "password=123" },
        left: "scout #2 swift-otter → (hidden)",
        level: 1,
      },
      {
        name: "level 1 calling an unnamed subagent",
        activity: { toolName: "subagent", inputSummary: "subagent" },
        left: "scout #2 swift-otter → subagent",
        level: 1,
      },
      {
        name: "level 2 before it reports a nickname",
        activity: { toolName: "subagent", inputSummary: "subagent: explorer" },
        left: "scout › explorer → thinking",
        level: 2,
      },
      {
        name: "level 2 running a tool",
        activity: { ...explorer, child: bash },
        left: "scout › explorer #2 able-fox → bash",
        level: 2,
      },
      {
        name: "level 2 running a redacted tool",
        activity: { ...explorer, child: redacted },
        left: "scout › explorer #2 able-fox → (hidden)",
        level: 2,
      },
      {
        name: "level 3 thinking",
        activity: { ...explorer, child: reviewer },
        left: "explorer › reviewer calm-elk → thinking",
        level: 3,
      },
      {
        name: "level 3 running a tool",
        activity: { ...explorer, child: { ...reviewer, child: bash } },
        left: "explorer › reviewer calm-elk → bash",
        level: 3,
      },
      {
        name: "level 3 running a redacted tool",
        activity: { ...explorer, child: { ...reviewer, child: redacted } },
        left: "explorer › reviewer calm-elk → (hidden)",
        level: 3,
      },
    ])("names the current agent at $name", ({ activity, left, level }) => {
      const stored = structuredClone(activity);
      launchRoot("lineage-job", "scout", 1000, "swift-otter", 2);
      patchProgressState("lineage-job", { activeToolActivity: activity });
      jest.setSystemTime(6000);
      expectPinnedRow(
        makeJobsLine().line.render(120)[0] ?? "",
        left,
        `⟳1 · 1 agent | ↳${level} |      5s | /jobs live`,
        120,
      );
      expect(getProgressState("lineage-job")?.activeToolActivity).toEqual(
        stored,
      );
    });

    test("follows a parallel handoff between children, then the caller thinking", () => {
      launchRoot("handoff-job", "scout", 1000);
      jest.setSystemTime(6000);
      const { line } = makeJobsLine();
      const leftFor = (activity: ToolActivity | undefined): string => {
        patchProgressState("handoff-job", { activeToolActivity: activity });
        return leftText(line, 120);
      };

      expect(leftFor({ ...explorer, child: bash })).toBe(
        "scout › explorer #2 able-fox → bash",
      );
      expect(leftFor(reviewer)).toBe("scout › reviewer calm-elk → thinking");
      expect(leftFor(undefined)).toBe("scout → thinking");
    });

    test("dims the parent and keeps card styling for the current agent", () => {
      launchRoot("styled-job", "scout", 1000, "swift-otter");
      patchProgressState("styled-job", {
        activeToolActivity: { ...explorer, child: bash },
      });
      jest.setSystemTime(6000);
      const { line } = makeJobsLine({ theme: makeMarkerTheme() });
      expect(line.render(MARKUP_WIDTH)[0]).toStartWith(
        "<accent>▎</accent> <dim>scout ›</dim> <toolTitle>explorer</toolTitle> <dim>#2</dim> <accent>able-fox</accent> <dim>→</dim> <text>bash</text>  ",
      );
    });

    test("marks the focus root quiet from 30 seconds without its own update", () => {
      launchRoot("quiet-a", "alpha", 1000);
      launchRoot("quiet-b", "beta", 1000);
      const { line } = makeJobsLine({ theme: makeMarkerTheme() });

      jest.setSystemTime(30_999);
      patchProgressState("quiet-b", { toolCount: 1 });
      expect(line.render(MARKUP_WIDTH)[0]).not.toContain("quiet");

      jest.setSystemTime(31_000);
      const quiet = line.render(MARKUP_WIDTH)[0] ?? "";
      expect(quiet).toStartWith("<accent>▎</accent> ");
      expect(quiet).toContain("<dim>thinking</dim> <dim>quiet 30s</dim>");

      jest.setSystemTime(3_721_000);
      expect(line.render(MARKUP_WIDTH)[0]).toContain("<dim>quiet 1h 2m</dim>");

      patchProgressState("quiet-a", { toolCount: 1 });
      expect(line.render(MARKUP_WIDTH)[0]).not.toContain("quiet");
    });

    test.each([
      { width: 88, left: "scout › explorer #2 able-fox → read quiet 34s" },
      { width: 87, left: "scout › explorer #2 → read quiet 34s" },
      { width: 41, left: "scout › explorer #2 → read quiet 34s" },
      { width: 40, left: "explorer #2 → read quiet 34s" },
      { width: 33, left: "explorer #2 → read quiet 34s" },
      { width: 32, left: "explorer #2 → read" },
      { width: 23, left: "explorer #2 → read" },
      { width: 22, left: "explorer #2" },
      { width: 16, left: "explorer #2" },
      { width: 15, left: "explorer …" },
    ])(
      "drops nickname, parent, quiet, then action before clipping at width $width",
      ({ width, left }) => {
        launchRoot("shed-job", "scout", 1000, "swift-otter");
        patchProgressState("shed-job", {
          activeToolActivity: {
            ...explorer,
            child: { toolName: "read", inputSummary: "read: src/index.ts" },
          },
        });
        jest.setSystemTime(35_000);
        expect(leftText(makeJobsLine().line, width)).toBe(left);
      },
    );
  });

  describe("finished left side", () => {
    test.each([
      {
        name: "done after every root succeeds",
        settle: () => {
          finalizeProgressState("end-a", "done");
          finalizeProgressState("end-b", "done");
        },
        left: "<dim>done</dim>",
      },
      {
        name: "starting while a task waits after every root settles",
        settle: () => {
          finalizeProgressState("end-a", "done");
          finalizeProgressState("end-b", "done");
          enqueueTasks(1);
        },
        left: "<dim>starting</dim>",
      },
      {
        name: "cancelled after any root cancels",
        settle: () => {
          finalizeProgressState("end-a", "done");
          cancelProgressState("end-b", "stop");
        },
        left: "<muted>cancelled</muted>",
      },
      {
        name: "the root that failed first, not the first launched",
        settle: () => {
          failProgressState("end-b", "disk full");
          jest.setSystemTime(7000);
          failProgressState("end-a", "boom");
        },
        left: "<error>failed:</error> <toolTitle>review</toolTitle> <accent>bold-owl</accent> <error>(disk full)</error>",
      },
      {
        name: "a failed root over an earlier cancelled one",
        settle: () => {
          cancelProgressState("end-a", "stop");
          failProgressState("end-b", "disk full");
        },
        left: "<error>failed:</error> <toolTitle>review</toolTitle> <accent>bold-owl</accent> <error>(disk full)</error>",
      },
      {
        name: "the first launched root when failures tie",
        settle: () => {
          failProgressState("end-b", "disk full");
          failProgressState("end-a", "network down");
        },
        left: "<error>failed:</error> <toolTitle>scout</toolTitle> <accent>swift-otter</accent> <error>(network down)</error>",
      },
      {
        name: "the ordinal of a failed repeat instance",
        settle: () => {
          createProgressState("end-c", "scout", "task", "calm-elk", 2);
          failProgressState("end-c", "disk full");
          finalizeProgressState("end-a", "done");
          finalizeProgressState("end-b", "done");
        },
        left: "<error>failed:</error> <toolTitle>scout</toolTitle> <dim>#2</dim> <accent>calm-elk</accent> <error>(disk full)</error>",
      },
      {
        name: "a failed root without error text by identity alone",
        settle: () => {
          finalizeProgressState("end-a", "done");
          failProgressState("end-b", "disk full");
          patchProgressState("end-b", { errorText: undefined });
        },
        left: "<error>failed:</error> <toolTitle>review</toolTitle> <accent>bold-owl</accent>",
      },
      {
        name: "the root that returned unfavorable first, not the first launched",
        settle: () => {
          finalizeProgressState(
            "end-b",
            "blocking gaps",
            undefined,
            "unfavorable",
          );
          jest.setSystemTime(7000);
          finalizeProgressState("end-a", "minor gap", undefined, "unfavorable");
        },
        left: "<warning>unfavorable:</warning> <toolTitle>review</toolTitle> <accent>bold-owl</accent> <warning>(blocking gaps)</warning>",
      },
      {
        name: "an unfavorable root over an earlier cancelled one",
        settle: () => {
          cancelProgressState("end-a", "stop");
          finalizeProgressState(
            "end-b",
            "blocking gaps",
            undefined,
            "unfavorable",
          );
        },
        left: "<warning>unfavorable:</warning> <toolTitle>review</toolTitle> <accent>bold-owl</accent> <warning>(blocking gaps)</warning>",
      },
      {
        name: "a failed root over an earlier unfavorable one",
        settle: () => {
          finalizeProgressState(
            "end-a",
            "blocking gaps",
            undefined,
            "unfavorable",
          );
          failProgressState("end-b", "disk full");
        },
        left: "<error>failed:</error> <toolTitle>review</toolTitle> <accent>bold-owl</accent> <error>(disk full)</error>",
      },
      {
        name: "the first launched root when unfavorable settlements tie",
        settle: () => {
          finalizeProgressState(
            "end-b",
            "second gap",
            undefined,
            "unfavorable",
          );
          finalizeProgressState("end-a", "first gap", undefined, "unfavorable");
        },
        left: "<warning>unfavorable:</warning> <toolTitle>scout</toolTitle> <accent>swift-otter</accent> <warning>(first gap)</warning>",
      },
      {
        name: "an unfavorable root without summary text by identity alone",
        settle: () => {
          finalizeProgressState("end-a", "done");
          finalizeProgressState(
            "end-b",
            "blocking gaps",
            undefined,
            "unfavorable",
          );
          patchProgressState("end-b", { finalOutput: undefined });
        },
        left: "<warning>unfavorable:</warning> <toolTitle>review</toolTitle> <accent>bold-owl</accent>",
      },
      {
        name: "a single dropped task beside the outcome",
        settle: () => {
          finalizeProgressState("end-a", "done");
          finalizeProgressState("end-b", "done");
          dropQueued(1, "error");
        },
        left: "<dim>done</dim> · <warning>dropped 1 queued</warning>",
      },
    ])("reports $name", ({ settle, left }) => {
      launchRoot("end-a", "scout", 1000, "swift-otter");
      launchRoot("end-b", "review", 2000, "bold-owl");
      jest.setSystemTime(6000);
      settle();
      const { line } = makeJobsLine({ theme: makeMarkerTheme() });
      const row = line.render(MARKUP_WIDTH)[0] ?? "";
      expect(row.slice(row.indexOf(" ") + 1)).toStartWith(`${left}  `);
    });

    test("reports only this batch's drops, including one at its opening instant", () => {
      jest.setSystemTime(1000);
      dropQueued(3, "error");
      launchRoot("drop-old", "scout", 1000);
      jest.setSystemTime(6000);
      finalizeProgressState("drop-old", "done");
      const { line } = makeJobsLine({ theme: makeMarkerTheme() });
      expect(line.render(MARKUP_WIDTH)[0]).not.toContain("dropped");

      launchRoot("drop-new", "scout", 10_000);
      dropQueued(1, "error");
      jest.setSystemTime(12_000);
      dropQueued(2, "cancelled");
      jest.setSystemTime(15_000);
      expect(line.render(MARKUP_WIDTH)[0]).not.toContain("dropped");
      finalizeProgressState("drop-new", "done");
      expect(line.render(MARKUP_WIDTH)[0]).toStartWith(
        "<warning>▎</warning> <dim>done</dim> · <warning>dropped 3 queued</warning> ",
      );
    });

    const FAILED = "failed: fixer calm-fox";
    const REASON = "Command failed with exit code 1";
    const DROPPED = "dropped 2 queued";
    test.each([
      { width: 103, drop: true, left: `${FAILED} (${REASON}) · ${DROPPED}` },
      { width: 102, drop: true, left: `${FAILED} (Command fai…) · ${DROPPED}` },
      { width: 84, drop: true, left: `${FAILED} (Command fai…) · ${DROPPED}` },
      { width: 83, drop: true, left: `${FAILED} · ${DROPPED}` },
      { width: 69, drop: true, left: `${FAILED} · ${DROPPED}` },
      { width: 68, drop: true, left: DROPPED },
      { width: 21, drop: true, left: DROPPED },
      { width: 20, drop: true, left: "dropped 2 queu…" },
      { width: 84, drop: false, left: `${FAILED} (${REASON})` },
      { width: 83, drop: false, left: `${FAILED} (Command fai…)` },
      { width: 65, drop: false, left: `${FAILED} (Command fai…)` },
      { width: 64, drop: false, left: FAILED },
      { width: 27, drop: false, left: FAILED },
      { width: 26, drop: false, left: "failed: fixer calm-f…" },
    ])(
      "narrows a failure to $left at width $width",
      ({ width, drop, left }) => {
        launchRoot("narrow-fail", "fixer", 1000, "calm-fox");
        jest.setSystemTime(6000);
        failProgressState("narrow-fail", REASON);
        if (drop) dropQueued(2, "error");
        expect(leftText(makeJobsLine().line, width)).toBe(left);
      },
    );

    test("narrows an unfavorable outcome with drops and sheds the outcome before the drop notice", () => {
      const UNFAV = "unfavorable: review bold-owl";
      const SUMMARY = "blocking gaps found in parser tests";
      const SHORT = "blocking ga…";
      const DROPPED = "dropped 2 queued";
      launchRoot("narrow-unfav", "review", 1000, "bold-owl");
      jest.setSystemTime(6000);
      finalizeProgressState("narrow-unfav", SUMMARY, undefined, "unfavorable");
      dropQueued(2, "unfavorable");
      const { line } = makeJobsLine();

      expect(leftText(line, 113)).toBe(`${UNFAV} (${SUMMARY}) · ${DROPPED}`);
      expect(leftText(line, 112)).toBe(`${UNFAV} (${SHORT}) · ${DROPPED}`);
      expect(leftText(line, 90)).toBe(`${UNFAV} (${SHORT}) · ${DROPPED}`);
      expect(leftText(line, 89)).toBe(`${UNFAV} · ${DROPPED}`);
      expect(leftText(line, 75)).toBe(`${UNFAV} · ${DROPPED}`);
      expect(leftText(line, 74)).toBe(DROPPED);
      expect(leftText(line, 21)).toBe(DROPPED);
    });

    test("drops a cancelled outcome before its drop notice", () => {
      launchRoot("narrow-stop", "fixer", 1000);
      jest.setSystemTime(6000);
      cancelProgressState("narrow-stop", "stop");
      dropQueued(2, "cancelled");
      const { line } = makeJobsLine();
      expect(leftText(line, 33)).toBe(`cancelled · ${DROPPED}`);
      expect(leftText(line, 32)).toBe(DROPPED);
    });
  });

  test.each([
    {
      name: "error over high context and running",
      setup: () => {
        launchRoot("sev-b", "b", 1000);
        setContext("sev-a", 90);
        failProgressState("sev-b", "boom");
      },
      color: "error",
    },
    {
      name: "error while starting after a root failed",
      setup: () => {
        launchRoot("sev-b", "b", 1000);
        failProgressState("sev-b", "boom");
        enqueueTasks(1);
        finalizeProgressState("sev-a", "done");
      },
      color: "error",
    },
    {
      name: "warning for a running root at 80% context",
      setup: () => setContext("sev-a", 80),
      color: "warning",
    },
    {
      name: "warning for a live batch with an unfavorable root",
      setup: () => {
        launchRoot("sev-b", "b", 1000);
        finalizeProgressState("sev-b", "gaps found", undefined, "unfavorable");
      },
      color: "warning",
    },
    {
      name: "warning for an ended batch with an unfavorable root",
      setup: () => {
        jest.setSystemTime(6000);
        finalizeProgressState("sev-a", "gaps found", undefined, "unfavorable");
      },
      color: "warning",
    },
    {
      name: "error for failed and unfavorable roots together",
      setup: () => {
        launchRoot("sev-b", "b", 1000);
        jest.setSystemTime(6000);
        finalizeProgressState("sev-a", "gaps found", undefined, "unfavorable");
        failProgressState("sev-b", "boom");
      },
      color: "error",
    },
    {
      name: "warning for a drop once the batch ends, over cancelled",
      setup: () => {
        jest.setSystemTime(6000);
        cancelProgressState("sev-a", "stop");
        dropQueued(2, "cancelled");
      },
      color: "warning",
    },
    {
      name: "warning for a single drop once the batch ends, over success",
      setup: () => {
        jest.setSystemTime(6000);
        finalizeProgressState("sev-a", "done");
        dropQueued(1, "error");
      },
      color: "warning",
    },
    {
      name: "error over a drop once the batch ends",
      setup: () => {
        jest.setSystemTime(6000);
        failProgressState("sev-a", "boom");
        dropQueued(2, "error");
      },
      color: "error",
    },
    {
      name: "running despite a drop while the batch lives",
      setup: () => dropQueued(2, "error"),
      color: "accent",
    },
    {
      name: "running over a settled high-context root",
      setup: () => {
        launchRoot("sev-b", "b", 1000);
        setContext("sev-a", 95);
        finalizeProgressState("sev-a", "done");
      },
      color: "accent",
    },
    {
      name: "running over cancelled",
      setup: () => {
        launchRoot("sev-b", "b", 1000);
        cancelProgressState("sev-b", "stop");
      },
      color: "accent",
    },
    {
      name: "running while starting after a cancellation",
      setup: () => {
        cancelProgressState("sev-a", "stop");
        enqueueTasks(1);
      },
      color: "accent",
    },
    {
      name: "muted for cancelled over success",
      setup: () => {
        launchRoot("sev-b", "b", 1000);
        jest.setSystemTime(6000);
        finalizeProgressState("sev-a", "done");
        cancelProgressState("sev-b", "stop");
      },
      color: "muted",
    },
    {
      name: "success for a clean batch",
      setup: () => {
        jest.setSystemTime(6000);
        finalizeProgressState("sev-a", "done");
      },
      color: "success",
    },
  ])("colors the left bar $color: $name", ({ setup, color }) => {
    launchRoot("sev-a", "a", 1000);
    setup();
    jest.setSystemTime(6000);
    const { line } = makeJobsLine({ theme: makeMarkerTheme() });
    expect(line.render(MARKUP_WIDTH)[0]).toStartWith(`<${color}>▎</${color}> `);
  });

  test("manages a single 1000 ms requestRender interval across visible, hidden, and dispose transitions", () => {
    jest.useFakeTimers({ now: 1000 });
    createProgressState("timer-job", "scout", "task", "swift-otter");
    const { fixture, line } = makeJobsLine();

    // Hidden under 5s: no timer.
    expect(line.render(80)).toEqual([]);
    jest.advanceTimersByTime(5000);
    expect(fixture.renderRequests()).toBe(0);

    // Visible at 6000ms: starts exactly one 1000ms interval even across repeated renders.
    expect(line.render(80)).toHaveLength(1);
    expect(line.render(80)).toHaveLength(1);
    jest.advanceTimersByTime(999);
    expect(fixture.renderRequests()).toBe(0);
    jest.advanceTimersByTime(1);
    expect(fixture.renderRequests()).toBe(1);
    jest.advanceTimersByTime(2000);
    expect(fixture.renderRequests()).toBe(3);

    // Returning [] (width <= 2) stops timer immediately.
    expect(line.render(2)).toEqual([]);
    jest.advanceTimersByTime(5000);
    expect(fixture.renderRequests()).toBe(3);

    // Visible again restarts timer.
    expect(line.render(80)).toHaveLength(1);
    jest.advanceTimersByTime(1000);
    expect(fixture.renderRequests()).toBe(4);

    // dispose() stops timer immediately.
    line.dispose?.();
    jest.advanceTimersByTime(5000);
    expect(fixture.renderRequests()).toBe(4);
  });

  test.each([
    {
      name: "linger expiry hides the widget",
      hide: () => {
        jest.setSystemTime(6000);
        finalizeProgressState("timer-stop-job", "done");
        jest.setSystemTime(21_000);
      },
    },
    {
      name: "progress store reset clears the batch",
      hide: () => {
        resetProgressStore();
      },
    },
  ])("stops the repaint timer when $name", ({ hide }) => {
    jest.useFakeTimers({ now: 1000 });
    createProgressState("timer-stop-job", "scout", "task", "swift-otter");
    const { fixture, line } = makeJobsLine();

    jest.setSystemTime(6000);
    expect(line.render(80)).toHaveLength(1);
    jest.advanceTimersByTime(1000);
    expect(fixture.renderRequests()).toBe(1);

    hide();
    expect(line.render(80)).toEqual([]);
    jest.advanceTimersByTime(5000);
    expect(fixture.renderRequests()).toBe(1);
  });

  test("leaves the repaint timer unreferenced so it never holds the process open", () => {
    const intervalSpy = spyOn(globalThis, "setInterval");
    launchRoot("timer-ref-job", "scout", 1000);
    jest.setSystemTime(6000);
    makeJobsLine().line.render(80);

    expect(intervalSpy).toHaveBeenCalledTimes(1);
    const timer = intervalSpy.mock.results[0]?.value as
      | ReturnType<typeof setInterval>
      | undefined;
    expect(timer?.hasRef()).toBe(false);
  });

  test("closes a click-opened inspector on the configured user key", async () => {
    launchRoot("line-key-job", "scout", 1000);
    const { fixture, line } = makeJobsLine({ rows: 24, userKey: "alt+j" });

    line.handleMouse(mouseEvent({ type: "click" }));
    const opening = fixture.openings.at(-1);
    if (!opening) throw new Error("inspector overlay did not open");
    fixture.component().handleInput("\x1bj");

    expect(fixture.isClosed()).toBe(true);
    await opening;
  });

  test("opens the inspector on a fullscreen primary click only", async () => {
    jest.setSystemTime(1000);
    createProgressState("line-click-job", "scout", "task", "swift-otter");
    jest.setSystemTime(6000);
    const { fixture, line } = makeJobsLine({ rows: 24 });

    expect(line.handleMouse(mouseEvent({ type: "press" }))).toEqual({
      handled: true,
      render: false,
    });
    expect(line.handleMouse(mouseEvent({ type: "release" }))).toBeUndefined();
    expect(line.handleMouse(mouseEvent({ type: "drag" }))).toBeUndefined();
    expect(
      line.handleMouse(mouseEvent({ type: "move", button: "none" })),
    ).toBeUndefined();
    expect(
      line.handleMouse(mouseEvent({ type: "wheel", wheelDelta: 3 })),
    ).toBeUndefined();
    expect(
      line.handleMouse(mouseEvent({ type: "click", button: "right" })),
    ).toBeUndefined();
    expect(
      line.handleMouse(mouseEvent({ type: "click", button: "middle" })),
    ).toBeUndefined();
    expect(fixture.customCalls).toEqual([]);
    expect(fixture.notices).toEqual([]);

    expect(line.handleMouse(mouseEvent({ type: "click" }))).toEqual({
      handled: true,
    });
    expect(fixture.customCalls).toHaveLength(1);
    const opening = fixture.openings.at(-1);
    if (!opening) throw new Error("inspector overlay did not open");

    expect(line.handleMouse(mouseEvent({ type: "click" }))).toEqual({
      handled: true,
    });
    expect(fixture.customCalls).toHaveLength(1);
    expect(fixture.notices).toEqual([]);

    fixture.component().handleInput(KEY_ESCAPE);
    await opening;
    expect(fixture.isClosed()).toBe(true);

    expect(line.handleMouse(mouseEvent({ type: "click" }))).toEqual({
      handled: true,
    });
    expect(fixture.customCalls).toHaveLength(2);
    const reopened = fixture.openings.at(-1);
    if (!reopened) throw new Error("inspector overlay did not reopen");
    fixture.component().handleInput(KEY_ESCAPE);
    await reopened;
    expect(fixture.isClosed()).toBe(true);

    fixture.setMode("regular");
    expect(line.handleMouse(mouseEvent({ type: "click" }))).toBeUndefined();
    expect(fixture.customCalls).toHaveLength(2);
  });

  test("notifies instead of opening on a click before any batch", () => {
    const { fixture, line } = makeJobsLine();
    expect(line.handleMouse(mouseEvent({ type: "click" }))).toEqual({
      handled: true,
    });
    expect(fixture.customCalls).toEqual([]);
    expect(fixture.notices).toEqual(["No /run jobs in this session."]);
  });

  test.each([
    {
      name: "Error rejection",
      rejection: new Error("overlay open failed"),
      expected: "Jobs inspector error: overlay open failed",
    },
    {
      name: "non-Error rejection",
      rejection: "string failure",
      expected: "Jobs inspector error: string failure",
    },
  ])(
    "reports a failed inspector open from a click as an error notice ($name)",
    async ({ rejection, expected }) => {
      jest.setSystemTime(1000);
      createProgressState("line-click-fail", "scout", "task", "swift-otter");
      jest.setSystemTime(6000);
      const fixture = makeInspectorContext();
      const { promise: reported, resolve } =
        Promise.withResolvers<readonly unknown[]>();
      installJobsLine(
        withFailingOverlay(fixture.ctx, rejection, (message, type) =>
          resolve([message, type]),
        ),
      );
      const line = fixture.buildWidget("subagent-jobs");

      expect(line.handleMouse(mouseEvent({ type: "click" }))).toEqual({
        handled: true,
      });
      expect(await reported).toEqual([expected, "error"]);
    },
  );

  test("shows warning-colored △<N> apart from ✓ and ✗ in widget summary and inspector header, hidden at zero", async () => {
    jest.setSystemTime(1000);
    createProgressState("unfav-ok", "scout", "task", "ok-owl");
    createProgressState("unfav-gap", "reviewer", "task", "gap-fox");
    createProgressState("unfav-err", "worker", "task", "err-jay");
    jest.setSystemTime(6000);
    finalizeProgressState("unfav-ok", "done");
    failProgressState("unfav-err", "boom");
    patchProgressState("unfav-gap", {
      status: "unfavorable",
      durationMs: 5000,
    });

    const { fixture, line } = makeJobsLine({
      rows: 40,
      theme: makeMarkerTheme(),
    });
    const widgetText = line.render(MARKUP_WIDTH).join("\n");
    expect(widgetText).toContain("<warning>△1</warning>");
    expect(widgetText).toContain("<success>✓1</success>");
    expect(widgetText).toContain("<error>✗1</error>");

    const opening = startInspector(fixture);
    const header = fixture.component().render(MARKUP_WIDTH)[0] ?? "";
    expect(header).toContain("✓1");
    expect(header).toContain("△1");
    expect(header).toContain("✗1");
    fixture.component().handleInput(KEY_ESCAPE);
    await opening;

    resetProgressStore();
    jest.setSystemTime(10_000);
    createProgressState("zero-ok", "scout", "task", "ok-only");
    jest.setSystemTime(16_000);
    finalizeProgressState("zero-ok", "done");
    const zeroWidgetText = line.render(MARKUP_WIDTH).join("\n");
    expect(zeroWidgetText).not.toContain("△");
  });
});
