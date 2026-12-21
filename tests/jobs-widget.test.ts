import { afterAll, beforeAll, describe, expect, jest, test } from "bun:test";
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
  settleRunQueue,
} from "../src/orchestration/run-queue.js";
import {
  attachChildSubtree,
  registerRootInstance,
  resetUsageLedger,
} from "../src/orchestration/usage-ledger.js";
import { openJobsInspector } from "../src/output/jobs-inspector.js";
import { installJobsLine } from "../src/output/jobs-line.js";
import {
  cancelProgressState,
  clearProgressState,
  createProgressState,
  failProgressState,
  finalizeProgressState,
  markProgressResultPosted,
  patchProgressState,
  resetProgressStore,
} from "../src/progress/progress-state.js";
import type { OmittedUsage } from "../src/shared/types.js";
import {
  type FakeTheme,
  type InspectorFixture,
  type InspectorFixtureOptions,
  makeInspectorContext,
  setupFixtureHooks,
  type WidgetComponent,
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
 * segments.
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

function makeOmittedDescendants(count: number): OmittedUsage {
  return {
    count,
    totals: {
      instances: count,
      statuses: { running: 0, success: count, error: 0, cancelled: 0 },
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        turns: 0,
      },
      durationMs: 0,
      byAgent: {
        worker: {
          instances: count,
          statuses: { running: 0, success: count, error: 0, cancelled: 0 },
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            cost: 0,
            turns: 0,
          },
          durationMs: 0,
        },
      },
    },
  };
}

function enqueueDummy(agentName: string): void {
  appendQueuedTask({
    agentName,
    task: `queued ${agentName}`,
    launch: async () => ({ kind: "started" }),
  });
}

function dropQueued(count: number, reason: "errored" | "cancelled"): void {
  for (let i = 0; i < count; i += 1) enqueueDummy(`queued-${i}`);
  settleRunQueue({
    status: reason === "cancelled" ? "cancelled" : "error",
    drained: true,
    agentName: "opener",
    notify: () => {},
  });
}

/** Joins `leftCenter` and `right` flush-right inside `width - 2` columns. */
function expectPinnedRow(
  rendered: string,
  leftCenter: string,
  right: string,
  width: number,
  bar = "▎",
): void {
  const plain = stripTerminalSequences(rendered);
  const available = width - 2;
  const gap = available - visibleWidth(leftCenter) - visibleWidth(right);
  expect(gap).toBeGreaterThanOrEqual(1);
  expect(plain).toBe(`${bar} ${leftCenter}${" ".repeat(gap)}${right}`);
  expect(visibleWidth(plain)).toBe(width);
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

  test("shows every expanded card in ascending start order including settled posted cards", async () => {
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
    finalizeProgressState("card-ok", "tests passed");
    markProgressResultPosted("card-ok");
    failProgressState("card-err", "build failed");
    cancelProgressState("card-stopped", "user cancelled");

    const fixture = makeInspectorContext({ rows: 100 });
    const opening = startInspector(fixture);
    const lines = fixture.component().render(120);
    const text = lines.join("\n");

    expect(lines[0]).toContain("✓1 ✗1 ⊘1 ⟳1");

    const titles = [
      "scout swift-otter",
      "review bold-owl",
      "fixer calm-fox",
      "stopper dusk-elk",
    ];
    const positions = titles.map((title) => text.indexOf(title));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));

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
  test("hides before any batch, at width <= 2, under five seconds, and after sub-5s settlement", () => {
    const { line } = makeJobsLine();
    expect(line.render(80)).toEqual([]);

    jest.setSystemTime(1000);
    createProgressState("line-wait", "scout", "inspect parser", "swift-otter");
    jest.setSystemTime(5999);
    expect(line.render(80)).toEqual([]);

    jest.setSystemTime(6000);
    expect(line.render(1)).toEqual([]);
    expect(line.render(2)).toEqual([]);
    const shown = line.render(80);
    expect(shown).toHaveLength(1);
    expectPinnedRow(
      shown[0] ?? "",
      "⟳1 · scout swift-otter → thinking",
      "5s │ /jobs live",
      80,
    );

    jest.setSystemTime(66_000);
    expectPinnedRow(
      line.render(80)[0] ?? "",
      "⟳1 · scout swift-otter → thinking quiet 1m 5s",
      "1m 5s │ /jobs live",
      80,
    );

    // Sub-5s batch never lingers.
    resetProgressStore();
    jest.setSystemTime(100_000);
    createProgressState("short-job", "scout", "quick task", "swift-otter");
    jest.setSystemTime(104_999);
    finalizeProgressState("short-job", "done");
    expect(line.render(80)).toEqual([]);
  });

  test("anchors batchClock and 5s reveal to opener.startTime when the opener settles first", () => {
    jest.setSystemTime(1000);
    createProgressState("line-anchor-open", "scout", "first", "swift-otter");
    jest.setSystemTime(4000);
    createProgressState("line-anchor-late", "review", "second", "bold-owl");
    finalizeProgressState("line-anchor-open", "done");
    const { line } = makeJobsLine();

    jest.setSystemTime(5999);
    expect(line.render(80)).toEqual([]);

    jest.setSystemTime(6000);
    const rows = line.render(80);
    expect(rows).toHaveLength(1);
    expectPinnedRow(
      rows[0] ?? "",
      "✓1 ⟳1 · review bold-owl → thinking",
      "5s │ /jobs live",
      80,
    );
  });

  test("styles left bar, muted cancelled counts/glyphs, high-context warning, and neutral quiet metadata", () => {
    jest.setSystemTime(1000);
    createProgressState(
      "line-style-run",
      "scout",
      "inspect parser",
      "swift-otter",
    );
    patchProgressState("line-style-run", {
      activeToolActivity: {
        toolName: "read",
        inputSummary: "read: src/index.ts",
      },
      contextTokens: 85,
      contextWindowTokens: 100,
    });
    jest.setSystemTime(2000);
    createProgressState("line-style-ok", "review", "check tests", "bold-owl");
    jest.setSystemTime(3000);
    createProgressState("line-style-err", "fixer", "repair build", "calm-fox");
    jest.setSystemTime(4000);
    createProgressState(
      "line-style-cancel",
      "stopper",
      "stop work",
      "dusk-elk",
    );
    finalizeProgressState("line-style-ok", "done");
    failProgressState("line-style-err", "build failed");
    cancelProgressState("line-style-cancel", "user cancelled");

    const { line } = makeJobsLine({ theme: makeMarkerTheme() });
    jest.setSystemTime(35_000);
    const rows = line.render(MARKUP_WIDTH);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("<error>▎</error> ");
    expect(rows[0]).toContain(
      "<success>✓1</success> <error>✗1</error> <muted>⊘1</muted> <accent>⟳1</accent>",
    );
    expect(rows[1]).toContain("<error>▎</error> ");
    expect(rows[1]).toContain(
      "<error>✗</error> <toolTitle>fixer</toolTitle> <accent>calm-fox</accent> <error>(build failed)</error>",
    );
    expect(rows[1]).toContain(
      "<muted>⊘</muted> <toolTitle>stopper</toolTitle> <accent>dusk-elk</accent>",
    );
    expect(rows[1]).toContain("<warning>85% ctx</warning>");
    expect(rows[1]).toContain("<dim>quiet 34s</dim>");
    expect(rows[1]).toContain("<dim>→</dim> <text>read</text>");
    expect(rows[1]).not.toContain("src/index.ts");
    expect(rows[1]).not.toContain("review");
  });

  test.each([
    {
      name: "error beats warning and running",
      setup: () => {
        jest.setSystemTime(1000);
        createProgressState("sev-a", "a", "t");
        createProgressState("sev-b", "b", "t");
        patchProgressState("sev-a", {
          contextTokens: 90,
          contextWindowTokens: 100,
        });
        failProgressState("sev-b", "boom");
        jest.setSystemTime(6000);
      },
      expectedBar: "<error>▎</error>",
    },
    {
      name: "warning for high context on running job beats running",
      setup: () => {
        jest.setSystemTime(1000);
        createProgressState("sev-a", "a", "t");
        patchProgressState("sev-a", {
          contextTokens: 80,
          contextWindowTokens: 100,
        });
        jest.setSystemTime(6000);
      },
      expectedBar: "<warning>▎</warning>",
    },
    {
      name: "settled high-context job does not escalate bar severity",
      setup: () => {
        jest.setSystemTime(1000);
        createProgressState("sev-a", "a", "t");
        createProgressState("sev-b", "b", "t");
        patchProgressState("sev-a", {
          contextTokens: 95,
          contextWindowTokens: 100,
        });
        finalizeProgressState("sev-a", "done");
        jest.setSystemTime(6000);
      },
      expectedBar: "<accent>▎</accent>",
    },
    {
      name: "warning for activeDrop during linger beats cancelled and success",
      setup: () => {
        jest.setSystemTime(1000);
        createProgressState("sev-a", "a", "t");
        jest.setSystemTime(3000);
        dropQueued(2, "cancelled");
        jest.setSystemTime(6000);
        cancelProgressState("sev-a", "stop");
      },
      expectedBar: "<warning>▎</warning>",
    },
    {
      name: "activeDrop while running does not escalate bar to warning",
      setup: () => {
        jest.setSystemTime(1000);
        createProgressState("sev-a", "a", "t");
        jest.setSystemTime(3000);
        dropQueued(2, "errored");
        jest.setSystemTime(6000);
      },
      expectedBar: "<accent>▎</accent>",
    },
    {
      name: "running beats cancelled when no error or high context",
      setup: () => {
        jest.setSystemTime(1000);
        createProgressState("sev-run", "run", "t");
        createProgressState("sev-cancel", "cancel", "t");
        cancelProgressState("sev-cancel", "stop");
        jest.setSystemTime(6000);
      },
      expectedBar: "<accent>▎</accent>",
    },
    {
      name: "cancelled bar beats success when lingering without error or drop",
      setup: () => {
        jest.setSystemTime(1000);
        createProgressState("sev-ok", "ok", "t");
        createProgressState("sev-cancel", "cancel", "t");
        jest.setSystemTime(6000);
        finalizeProgressState("sev-ok", "done");
        cancelProgressState("sev-cancel", "stop");
      },
      expectedBar: "<muted>▎</muted>",
    },
    {
      name: "cancelled bar is muted when lingering without error or drop",
      setup: () => {
        jest.setSystemTime(1000);
        createProgressState("sev-a", "a", "t");
        jest.setSystemTime(6000);
        cancelProgressState("sev-a", "stop");
      },
      expectedBar: "<muted>▎</muted>",
    },
    {
      name: "success bar is green when lingering cleanly",
      setup: () => {
        jest.setSystemTime(1000);
        createProgressState("sev-a", "a", "t");
        jest.setSystemTime(6000);
        finalizeProgressState("sev-a", "done");
      },
      expectedBar: "<success>▎</success>",
    },
  ])("colors left bar: $name", ({ setup, expectedBar }) => {
    setup();
    const { line } = makeJobsLine({ theme: makeMarkerTheme() });
    const rows = line.render(MARKUP_WIDTH);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]).toStartWith(`${expectedBar} `);
  });

  test("shows the pi-style user key hint and sheds only its description first", () => {
    jest.setSystemTime(1000);
    createProgressState("line-key-job", "scout", "task", "swift-otter");
    const { line } = makeJobsLine({ userKey: "alt+j" });
    jest.setSystemTime(6000);
    const wide = line.render(120)[0] ?? "";
    expect(wide).toEndWith(rawKeyHint("alt+j", "jobs"));
    expectPinnedRow(
      wide,
      "⟳1 · scout swift-otter → thinking",
      "5s │ alt+j jobs",
      120,
    );

    // Tight enough to shed "jobs" description, keeping "alt+j" with no trailing space.
    const tight = stripTerminalSequences(line.render(47)[0] ?? "");
    expect(tight).toEndWith("5s │ alt+j");
  });

  test("matches card identity formatting for unnamed and ordinal instances", () => {
    jest.setSystemTime(1000);
    createProgressState("line-ident-plain", "scout", "task");
    const plain = makeJobsLine({ theme: makeMarkerTheme() });
    jest.setSystemTime(6000);
    const plainRow = plain.line.render(MARKUP_WIDTH)[0] ?? "";
    expect(plainRow).toContain(
      "<accent>⟳1</accent> · <toolTitle>scout</toolTitle> <dim>→</dim> <dim>thinking</dim>",
    );

    resetProgressStore();
    jest.setSystemTime(10_000);
    createProgressState(
      "line-ident-ordinal",
      "scout",
      "task",
      "swift-otter",
      2,
    );
    const ordinal = makeJobsLine({ theme: makeMarkerTheme() });
    jest.setSystemTime(15_000);
    const ordinalRow = ordinal.line.render(MARKUP_WIDTH)[0] ?? "";
    expect(ordinalRow).toContain(
      "<accent>⟳1</accent> · <toolTitle>scout</toolTitle> <dim>#2</dim> <accent>swift-otter</accent> <dim>→</dim> <dim>thinking</dim>",
    );
  });

  test("escalates to two rows for queued tasks, renders q:<N>, and lingers dropped <N> queued only for current batch", () => {
    jest.setSystemTime(500);
    dropQueued(3, "errored");

    jest.setSystemTime(1000);
    createProgressState("q-job", "scout", "task", "swift-otter");
    enqueueDummy("after-a");
    enqueueDummy("after-b");
    const { line } = makeJobsLine({ theme: makeMarkerTheme() });

    jest.setSystemTime(6000);
    const escalated = line.render(MARKUP_WIDTH);
    expect(escalated).toHaveLength(2);
    expect(escalated[0]).toContain("<dim>q:2</dim>");
    expect(escalated[1]).toContain("<toolTitle>scout</toolTitle>");

    // Earlier drop (droppedAt=500 < opener.startTime=1000) is ignored during linger.
    finalizeProgressState("q-job", "done");
    const cleanLinger = line.render(MARKUP_WIDTH);
    expect(cleanLinger).toHaveLength(1);
    expect(cleanLinger[0]).not.toContain("dropped");
    expect(cleanLinger[0]).toContain("<dim>done in 5.0s</dim>");

    // Drop occurring at or after opener.startTime surfaces in linger.
    resetProgressStore();
    resetRunQueue();
    jest.setSystemTime(20_000);
    createProgressState("drop-job", "scout", "task", "swift-otter");
    jest.setSystemTime(22_000);
    dropQueued(2, "errored");
    jest.setSystemTime(26_000);
    failProgressState("drop-job", "boom");
    const dropLinger = line.render(MARKUP_WIDTH);
    expect(dropLinger).toHaveLength(1);
    expect(dropLinger[0]).toContain("<error>▎</error> ");
    expect(dropLinger[0]).toContain("<warning>dropped 2 queued</warning>");
    expect(dropLinger[0]).toContain("<dim>done in 6.0s</dim>");
  });

  test("surfaces dropped queued count in linger when droppedAt equals opener.startTime", () => {
    jest.setSystemTime(10_000);
    createProgressState("eq-drop-job", "scout", "task", "swift-otter");
    dropQueued(1, "errored");
    jest.setSystemTime(15_000);
    finalizeProgressState("eq-drop-job", "done");

    const { line } = makeJobsLine({ theme: makeMarkerTheme() });
    const rows = line.render(MARKUP_WIDTH);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toStartWith("<warning>▎</warning> ");
    expect(rows[0]).toContain("<warning>dropped 1 queued</warning>");
  });

  test("requires at least one column between left content and the linger short hint", () => {
    jest.setSystemTime(1000);
    createProgressState("linger-gap-boundary", "scout", "task", "swift-otter");
    jest.setSystemTime(6000);
    finalizeProgressState("linger-gap-boundary", "done");

    const { line } = makeJobsLine();
    expectPinnedRow(line.render(25)[0] ?? "", "✓1 · done in 5.0s", "/jobs", 25);
    expect(stripTerminalSequences(line.render(24)[0] ?? "")).toBe(
      "▎ ✓1 · done in 5.0s",
    );
  });

  test("keeps dropped queued warning after shedding done elapsed in narrow linger", () => {
    jest.setSystemTime(10_000);
    createProgressState("narrow-drop-linger", "scout", "task", "swift-otter");
    jest.setSystemTime(11_000);
    dropQueued(2, "errored");
    jest.setSystemTime(15_000);
    finalizeProgressState("narrow-drop-linger", "done");

    const { line } = makeJobsLine();
    expect(stripTerminalSequences(line.render(28)[0] ?? "")).toBe(
      "▎ ✓1 · dropped 2 queued",
    );
  });

  test("hides settled batch when now precedes settledAt", () => {
    jest.setSystemTime(10_000);
    createProgressState("future-settle", "scout", "task", "swift-otter");
    jest.setSystemTime(16_000);
    finalizeProgressState("future-settle", "done");

    const { line } = makeJobsLine();
    jest.setSystemTime(15_999);
    expect(line.render(80)).toEqual([]);
  });

  test("escalates to two rows when two jobs run with no errors, cancels, or queue", () => {
    jest.setSystemTime(1000);
    createProgressState("two-a", "scout", "task a", "swift-otter");
    jest.setSystemTime(1500);
    createProgressState("two-b", "review", "task b", "bold-owl");

    const { line } = makeJobsLine();
    jest.setSystemTime(6000);
    const rows = line.render(120);
    expect(rows).toHaveLength(2);
    expect(stripTerminalSequences(rows[0] ?? "")).toContain("⟳2");
    expect(stripTerminalSequences(rows[1] ?? "")).toContain("review bold-owl");
    expect(stripTerminalSequences(rows[1] ?? "")).toContain(
      "scout swift-otter",
    );
  });

  test("escalates to two rows when one running job shares the batch with a cancelled job", () => {
    jest.setSystemTime(1000);
    createProgressState("cancel-esc-a", "scout", "task a", "swift-otter");
    jest.setSystemTime(1500);
    createProgressState("cancel-esc-b", "review", "task b", "bold-owl");
    cancelProgressState("cancel-esc-b", "user cancelled");

    const { line } = makeJobsLine();
    jest.setSystemTime(6000);
    const rows = line.render(120);
    expect(rows).toHaveLength(2);
    expect(stripTerminalSequences(rows[0] ?? "")).toContain("⊘1 ⟳1");
    expect(stripTerminalSequences(rows[1] ?? "")).toBe(
      "▎ ⊘ review bold-owl · ⟳ scout swift-otter → thinking",
    );
  });

  test.each([
    {
      name: "rounds 79.5% up to 80% ctx warning",
      contextTokens: 159,
      contextWindowTokens: 200,
      expectedBar: "<warning>▎</warning>",
      expectedBadge: "<warning>80% ctx</warning>",
    },
    {
      name: "ignores non-finite contextTokens",
      contextTokens: Number.POSITIVE_INFINITY,
      contextWindowTokens: 100,
      expectedBar: "<accent>▎</accent>",
      expectedBadge: undefined,
    },
    {
      name: "ignores zero contextWindowTokens with positive contextTokens",
      contextTokens: 90,
      contextWindowTokens: 0,
      expectedBar: "<accent>▎</accent>",
      expectedBadge: undefined,
    },
  ])(
    "computes context percentage safely: $name",
    ({ contextTokens, contextWindowTokens, expectedBar, expectedBadge }) => {
      jest.setSystemTime(1000);
      createProgressState("ctx-job", "scout", "task", "swift-otter");
      patchProgressState("ctx-job", { contextTokens, contextWindowTokens });

      const { line } = makeJobsLine({ theme: makeMarkerTheme() });
      jest.setSystemTime(6000);
      const row = line.render(MARKUP_WIDTH)[0] ?? "";
      expect(row).toStartWith(`${expectedBar} `);
      if (expectedBadge !== undefined) {
        expect(row).toContain(expectedBadge);
      } else {
        expect(row).not.toContain("% ctx");
      }
    },
  );

  test("breaks high-ctx Row 2 ties by startTime asc", () => {
    jest.setSystemTime(1000);
    createProgressState("hc-stale", "hc-stale", "t");
    patchProgressState("hc-stale", {
      contextTokens: 85,
      contextWindowTokens: 100,
    });

    jest.setSystemTime(2000);
    createProgressState("hc-fresh", "hc-fresh", "t");
    patchProgressState("hc-fresh", {
      contextTokens: 85,
      contextWindowTokens: 100,
    });

    const { line } = makeJobsLine();
    jest.setSystemTime(6000);
    const rows = line.render(400);
    expect(rows).toHaveLength(2);
    const row2 = stripTerminalSequences(rows[1] ?? "");
    expect(row2).toBe(
      "▎ ⟳ hc-stale → thinking 85% ctx · ⟳ hc-fresh → thinking 85% ctx",
    );
  });

  test("keeps Row 2 runner order steady while child events alternate", () => {
    const ids = ["steady-a", "steady-b", "steady-c"];
    ids.forEach((id, index) => {
      jest.setSystemTime(1000 + index);
      createProgressState(id, id, "t");
    });
    const { line } = makeJobsLine();

    ["steady-c", "steady-a", "steady-b"].forEach((id, index) => {
      jest.setSystemTime(6000 + index * 1000);
      patchProgressState(id, { toolCount: index + 1 });
      expect(stripTerminalSequences(line.render(120)[1] ?? "")).toBe(
        "▎ ⟳ steady-a → thinking · ⟳ steady-b → thinking · ⟳ steady-c → thinking",
      );
    });
  });

  test("keeps unnamed job identity when shedding nickname and clips narrow single-row identity", () => {
    jest.setSystemTime(1000);
    createProgressState("unnamed-shed", "explorer", "task");

    const { line } = makeJobsLine();
    jest.setSystemTime(6000);
    const full = stripTerminalSequences(line.render(24)[0] ?? "");
    expect(full).toBe("▎ ⟳1 · explorer       5s");

    const clipped = stripTerminalSequences(line.render(10)[0] ?? "");
    expect(visibleWidth(clipped)).toBeLessThanOrEqual(10);
    expect(clipped).toBe("▎ ⟳1 · ex…");
  });

  test("omits the single-row identity separator when zero columns remain after counts", () => {
    jest.setSystemTime(1000);
    createProgressState("zero-room-ident", "explorer", "task");

    const { line } = makeJobsLine();
    jest.setSystemTime(6000);
    expect(stripTerminalSequences(line.render(7)[0] ?? "")).toBe("▎ ⟳1");
  });

  test("truncates escalated Row 2 first slot while preserving +N more suffix", () => {
    jest.setSystemTime(1000);
    createProgressState("trunc-a", "very-long-agent-alpha", "t");
    createProgressState("trunc-b", "very-long-agent-beta", "t");
    failProgressState("trunc-a", "an extremely long failure message");

    const { line } = makeJobsLine();
    jest.setSystemTime(6000);
    const rows = line.render(24);
    expect(rows).toHaveLength(2);
    const row2 = stripTerminalSequences(rows[1] ?? "");
    expect(visibleWidth(row2)).toBeLessThanOrEqual(24);
    expect(row2).toEndWith("… · +1 more");
  });

  describe("with a long error summary", () => {
    const LONG_ERROR =
      "Command failed with exit code 1 while running the integration suite";

    function setupLongErrorBatch(): WidgetComponent {
      jest.setSystemTime(1000);
      createProgressState("long-err-a", "scout", "t", "swift-otter");
      createProgressState("long-err-b", "review", "t", "bold-owl");
      createProgressState("long-err-c", "fixer", "t", "calm-fox");
      failProgressState("long-err-c", LONG_ERROR);
      jest.setSystemTime(6000);
      return makeJobsLine().line;
    }

    test.each([
      {
        name: "keeps the full summary when Row 2 fits",
        width: 160,
        row2: `▎ ✗ fixer calm-fox (${LONG_ERROR}) · ⟳ scout swift-otter → thinking · ⟳ review bold-owl → thinking`,
      },
      {
        name: "clips the summary to leftover width before hiding runners",
        width: 80,
        row2: "▎ ✗ fixer (Command failed with exit…) · ⟳ scout → thinking · ⟳ review → thinking",
      },
      {
        name: "holds every runner while the summary sits at its floor",
        width: 67,
        row2: "▎ ✗ fixer (Command fai…) · ⟳ scout → thinking · ⟳ review → thinking",
      },
      {
        name: "drops a trailing runner below the summary floor",
        width: 66,
        row2: "▎ ✗ fixer (Command failed with ex…) · ⟳ scout → thinking · +1 more",
      },
    ])("$name at width $width", ({ width, row2 }) => {
      const rows = setupLongErrorBatch().render(width);
      expect(rows).toHaveLength(2);
      expectPinnedRow(rows[0] ?? "", "✗1 ⟳2", "5s │ /jobs live", width);
      expect(stripTerminalSequences(rows[1] ?? "")).toBe(row2);
      expect(visibleWidth(rows[1] ?? "")).toBeLessThanOrEqual(width);
    });

    test("clips only the longer of two summaries when the shorter fits", () => {
      const line = setupLongErrorBatch();
      jest.setSystemTime(6001);
      createProgressState("long-err-d", "tester", "t");
      failProgressState("long-err-d", "disk full");
      const row2 = stripTerminalSequences(line.render(100)[1] ?? "");
      expect(row2).toStartWith("▎ ✗ tester (disk full) · ✗ fixer (Command");
      expect(row2).toEndWith("…) · ⟳ scout → thinking · ⟳ review → thinking");
    });
  });

  test("falls back to leading first-slot text when Row 2 fits at most one column past +N more", () => {
    jest.setSystemTime(1000);
    createProgressState("tiny-trunc-a", "very-long-agent-alpha", "t");
    createProgressState("tiny-trunc-b", "very-long-agent-beta", "t");
    failProgressState("tiny-trunc-a", "boom");

    const { line } = makeJobsLine();
    jest.setSystemTime(6000);
    const rows = line.render(13);
    expect(rows).toHaveLength(2);
    const row2 = stripTerminalSequences(rows[1] ?? "");
    expect(visibleWidth(row2)).toBeLessThanOrEqual(13);
    expect(row2).toBe("▎ ✗ very-lon…");
  });

  test("keeps queued count on escalated Row 1 when Row 2 overflows every shed stage", () => {
    jest.setSystemTime(1000);
    createProgressState("q-fallback", "very-long-agent", "t");
    enqueueDummy("queued-1");

    const { line } = makeJobsLine();
    jest.setSystemTime(6000);
    const rows = line.render(12);
    expect(rows).toHaveLength(2);
    expect(stripTerminalSequences(rows[0] ?? "")).toBe("▎ ⟳1 · q:1");
  });

  test("renders sole escalated Row 2 slot without +0 more suffix when Row 1 overflows", () => {
    jest.setSystemTime(1000);
    createProgressState("solo-esc", "a", "t");
    for (let i = 0; i < 10; i += 1) enqueueDummy(`queued-${i}`);

    const { line } = makeJobsLine();
    jest.setSystemTime(6000);
    const rows = line.render(10);
    expect(rows).toHaveLength(2);
    expect(stripTerminalSequences(rows[0] ?? "")).toBe("▎ ⟳1");
    expect(stripTerminalSequences(rows[1] ?? "")).toBe("▎ ⟳ a");
  });

  test("renders exact ↳<N> descendant badge including omitted rollups", () => {
    jest.setSystemTime(1000);
    createProgressState("desc-job", "scout", "task", "swift-otter");
    attachChild("desc-job", "explorer", "able-fox", makeOmittedDescendants(3));
    const { line } = makeJobsLine();

    jest.setSystemTime(6000);
    const row = stripTerminalSequences(line.render(120)[0] ?? "");
    expect(row).toContain("scout swift-otter → thinking ↳4");
  });

  test("orders Row 2 by error desc, cancelled desc, high-ctx desc, then running startTime asc", () => {
    jest.setSystemTime(1000);
    createProgressState("ok-job", "ok-agent", "done");

    jest.setSystemTime(1100);
    createProgressState("err-old", "err-old", "old err");

    jest.setSystemTime(1200);
    createProgressState("err-new", "err-new", "new err");

    jest.setSystemTime(1300);
    createProgressState("can-old", "can-old", "old cancel");

    jest.setSystemTime(1400);
    createProgressState("can-new", "can-new", "new cancel");

    jest.setSystemTime(1500);
    createProgressState("run-stale", "run-stale", "quiet runner");

    jest.setSystemTime(1600);
    createProgressState("run-fresh", "run-fresh", "fresh runner");

    jest.setSystemTime(1700);
    createProgressState("run-ctx-80", "run-ctx-80", "80pct");
    patchProgressState("run-ctx-80", {
      contextTokens: 80,
      contextWindowTokens: 100,
    });

    jest.setSystemTime(1800);
    createProgressState("run-ctx-92", "run-ctx-92", "92pct");
    patchProgressState("run-ctx-92", {
      contextTokens: 92,
      contextWindowTokens: 100,
    });

    jest.setSystemTime(1900);
    createProgressState("run-ctx-79", "run-ctx-79", "79pct");
    patchProgressState("run-ctx-79", {
      contextTokens: 79,
      contextWindowTokens: 100,
    });

    // Settle after all batch members are created so they stay in one batch.
    finalizeProgressState("ok-job", "finished");
    failProgressState("err-old", "ignored");
    patchProgressState("err-old", { errorText: "" });
    failProgressState("err-new", "disk full");
    cancelProgressState("can-old", "stopped");
    cancelProgressState("can-new", "stopped");

    // Only run-fresh reports late; every other runner stays silent > 30s.
    jest.setSystemTime(40_000);
    patchProgressState("run-fresh", {
      activeToolActivity: { toolName: "bash", inputSummary: "bash: ls" },
    });

    const { line } = makeJobsLine();
    jest.setSystemTime(41_000);
    const rows = line.render(400);
    expect(rows).toHaveLength(2);
    const row2 = stripTerminalSequences(rows[1] ?? "");
    const expectedOrder = [
      "✗ err-new (disk full)",
      "✗ err-old (failed)",
      "⊘ can-new",
      "⊘ can-old",
      "⟳ run-ctx-92 → thinking 92% ctx quiet 39s",
      "⟳ run-ctx-80 → thinking 80% ctx quiet 39s",
      "⟳ run-stale → thinking quiet 39s",
      "⟳ run-fresh → bash",
      "⟳ run-ctx-79 → thinking quiet 39s",
    ];
    expect(row2).toBe(`▎ ${expectedOrder.join(" · ")}`);
    expect(row2).not.toContain("ok-agent");
    expect(row2).not.toContain("79% ctx");

    // Patching run-stale clears its quiet readout immediately.
    patchProgressState("run-stale", {
      activeToolActivity: { toolName: "grep", inputSummary: "grep: foo" },
    });
    const refreshedRow2 = stripTerminalSequences(line.render(400)[1] ?? "");
    expect(refreshedRow2).toContain("⟳ run-stale → grep");
    expect(refreshedRow2).not.toContain("run-stale → grep quiet");
  });

  test("handles quiet threshold strictly at 30000 ms without escalating bar or priority", () => {
    jest.setSystemTime(1000);
    createProgressState("quiet-a", "alpha", "task", "swift-otter");
    const { line } = makeJobsLine({ theme: makeMarkerTheme() });

    jest.setSystemTime(30_999);
    const before = stripTerminalSequences(line.render(120)[0] ?? "");
    expect(before).not.toContain("quiet");

    jest.setSystemTime(31_000);
    const atThreshold = line.render(MARKUP_WIDTH)[0] ?? "";
    expect(atThreshold).toStartWith("<accent>▎</accent> ");
    expect(atThreshold).toContain("<dim>quiet 30s</dim>");

    patchProgressState("quiet-a", { toolCount: 1 });
    const reset = stripTerminalSequences(line.render(120)[0] ?? "");
    expect(reset).not.toContain("quiet");
  });

  test("lingers for exactly 15 seconds after a >= 5s batch settles and clears on next batch open", () => {
    jest.setSystemTime(1000);
    createProgressState("linger-a", "scout", "task", "swift-otter");
    jest.setSystemTime(6000);
    finalizeProgressState("linger-a", "done");
    const { line } = makeJobsLine();

    // settledAt = 6000, duration = 5000 >= 5000
    expect(line.render(80)).toHaveLength(1);
    expectPinnedRow(
      line.render(80)[0] ?? "",
      "✓1 · done in 5.0s",
      "/jobs live",
      80,
    );

    jest.setSystemTime(20_999);
    expect(line.render(80)).toHaveLength(1);

    jest.setSystemTime(21_000);
    expect(line.render(80)).toEqual([]);

    // Next batch replaces linger immediately.
    jest.setSystemTime(22_000);
    createProgressState("linger-b", "review", "task", "bold-owl");
    jest.setSystemTime(27_000);
    finalizeProgressState("linger-b", "done");
    expect(line.render(80)).toHaveLength(1);
    jest.setSystemTime(28_000);
    createProgressState("linger-c", "fixer", "task", "calm-fox");
    expect(line.render(80)).toEqual([]);
  });

  test("anchors multi-job linger duration and expiry to the latest settled job", () => {
    jest.setSystemTime(1000);
    createProgressState("multi-linger-open", "scout", "first", "swift-otter");
    jest.setSystemTime(2000);
    createProgressState("multi-linger-late", "review", "second", "bold-owl");
    jest.setSystemTime(3000);
    finalizeProgressState("multi-linger-open", "done first");
    jest.setSystemTime(7000);
    finalizeProgressState("multi-linger-late", "done second");

    const { line } = makeJobsLine();
    expectPinnedRow(
      line.render(80)[0] ?? "",
      "✓2 · done in 6.0s",
      "/jobs live",
      80,
    );

    jest.setSystemTime(21_999);
    expect(line.render(80)).toHaveLength(1);

    jest.setSystemTime(22_000);
    expect(line.render(80)).toEqual([]);
  });

  test("projects abridged leaf action only without mutating stored ToolActivity", () => {
    jest.setSystemTime(1000);
    createProgressState("line-nested", "scout", "task", "swift-otter");
    const nestedActivity = {
      toolName: "subagent",
      inputSummary: "subagent: explorer",
      instanceName: "able-fox",
      ordinal: 1,
      child: { toolName: "bash", inputSummary: "bash: rm -rf /tmp/secret.txt" },
    };
    patchProgressState("line-nested", { activeToolActivity: nestedActivity });
    const { line } = makeJobsLine();
    jest.setSystemTime(6000);
    expectPinnedRow(
      line.render(80)[0] ?? "",
      "⟳1 · scout swift-otter → bash",
      "5s │ /jobs live",
      80,
    );
    expect(nestedActivity.child.inputSummary).toBe(
      "bash: rm -rf /tmp/secret.txt",
    );

    patchProgressState("line-nested", {
      activeToolActivity: {
        toolName: "tool",
        inputSummary: "(running...)",
      },
    });
    expectPinnedRow(
      line.render(80)[0] ?? "",
      "⟳1 · scout swift-otter → (hidden)",
      "5s │ /jobs live",
      80,
    );

    patchProgressState("line-nested", {
      activeToolActivity: {
        toolName: "tool",
        inputSummary: "password=123",
      },
    });
    expectPinnedRow(
      line.render(80)[0] ?? "",
      "⟳1 · scout swift-otter → (hidden)",
      "5s │ /jobs live",
      80,
    );
  });

  test("sheds single-row elements in risk-first order and keeps visibleWidth <= width across 1..120", () => {
    jest.setSystemTime(1000);
    createProgressState("shed-run", "scout", "inspect", "swift-otter", 2);
    attachChild("shed-run", "explorer", "able-fox");
    patchProgressState("shed-run", {
      activeToolActivity: {
        toolName: "read",
        inputSummary: "read: src/index.ts",
      },
      contextTokens: 88,
      contextWindowTokens: 100,
    });
    jest.setSystemTime(35_000);
    const { line } = makeJobsLine();

    const stages: string[] = [];
    for (let width = 120; width >= 1; width -= 1) {
      const rows = line.render(width);
      expect(rows.length).toBeLessThanOrEqual(1);
      for (const row of rows) {
        expect(visibleWidth(row)).toBeLessThanOrEqual(width);
      }
      if (width <= 2) {
        expect(rows).toEqual([]);
      } else {
        expect(rows).toHaveLength(1);
        stages.push(stripTerminalSequences(rows[0] ?? ""));
      }
    }

    const findStage = (pred: (s: string) => boolean): number => {
      const idx = stages.findIndex(pred);
      expect(idx).toBeGreaterThanOrEqual(0);
      return idx;
    };

    const shedHintDesc = findStage((s) => !s.includes("/jobs live"));
    const shedHint = findStage((s) => !s.includes("/jobs"));
    const shedNickname = findStage(
      (s) => s.includes("scout #2") && !s.includes("swift-otter"),
    );
    const shedQuiet = findStage((s) => !s.includes("quiet"));
    const shedAction = findStage((s) => !s.includes("→ read"));
    const shedDesc = findStage((s) => !s.includes("↳1"));
    const shedCtx = findStage((s) => !s.includes("88% ctx"));
    const shedClock = findStage((s) => !s.includes("34s"));
    const clippedCounts = findStage((s) => !s.includes("⟳1"));

    expect(shedHintDesc).toBeLessThan(shedHint);
    expect(shedHint).toBeLessThan(shedNickname);
    expect(shedNickname).toBeLessThan(shedQuiet);
    expect(shedQuiet).toBeLessThan(shedAction);
    expect(shedAction).toBeLessThan(shedDesc);
    expect(shedDesc).toBeLessThan(shedCtx);
    expect(shedCtx).toBeLessThan(shedClock);
    expect(shedClock).toBeLessThan(clippedCounts);
  });

  test("keeps escalated two-row and linger widths within 1..120 and uses +<K> more overflow", () => {
    jest.setSystemTime(1000);
    createProgressState("esc-a", "scout", "t", "swift-otter", 2);
    createProgressState("esc-b", "review", "t", "bold-owl");
    createProgressState("esc-c", "fixer", "t", "calm-fox");
    failProgressState("esc-c", "something went terribly wrong here");
    patchProgressState("esc-a", {
      activeToolActivity: { toolName: "bash", inputSummary: "bash: ls" },
      contextTokens: 91,
      contextWindowTokens: 100,
    });
    enqueueDummy("queued-one");
    jest.setSystemTime(35_000);
    const { line } = makeJobsLine();

    let sawOverflow = false;
    for (let width = 1; width <= 120; width += 1) {
      const rows = line.render(width);
      if (width <= 2) {
        expect(rows).toEqual([]);
        continue;
      }
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(visibleWidth(row)).toBeLessThanOrEqual(width);
      }
      const row2 = stripTerminalSequences(rows[1] ?? "");
      if (row2.includes("+") && row2.includes("more")) sawOverflow = true;
    }
    expect(sawOverflow).toBe(true);

    // Linger width invariant across 1..120.
    jest.setSystemTime(36_000);
    dropQueued(1, "errored");
    finalizeProgressState("esc-a", "done");
    finalizeProgressState("esc-b", "done");
    for (let width = 1; width <= 120; width += 1) {
      const rows = line.render(width);
      if (width <= 2) {
        expect(rows).toEqual([]);
        continue;
      }
      expect(rows).toHaveLength(1);
      expect(visibleWidth(rows[0] ?? "")).toBeLessThanOrEqual(width);
    }
  });

  test("sheds escalated Row 2 nicknames before slots while Row 1 keeps clock and hint", () => {
    jest.setSystemTime(1000);
    createProgressState("slot-shed-a", "a", "t", "verylongnick");
    jest.setSystemTime(1100);
    createProgressState("slot-shed-b", "b", "t", "one");
    jest.setSystemTime(6000);
    const { line } = makeJobsLine();

    const rows = line.render(36);
    expect(rows).toHaveLength(2);
    expectPinnedRow(rows[0] ?? "", "⟳2", "5s │ /jobs live", 36);
    expect(stripTerminalSequences(rows[1] ?? "")).toBe(
      "▎ ⟳ a → thinking · ⟳ b → thinking",
    );
  });

  test("keeps the short key hint on escalated Row 1 when the full hint overflows", () => {
    jest.setSystemTime(1000);
    createProgressState("esc-short-hint", "a", "t");
    enqueueDummy("queued-1");
    jest.setSystemTime(6000);
    const { line } = makeJobsLine({ userKey: "alt+shift+j" });

    const rows = line.render(29);
    expect(rows).toHaveLength(2);
    expectPinnedRow(rows[0] ?? "", "⟳1 · q:1", "5s │ alt+shift+j", 29);
    expect(stripTerminalSequences(rows[1] ?? "")).toBe("▎ ⟳ a → thinking");
  });

  test("keeps the maximum fitting escalated Row 2 slots before appending +more", () => {
    jest.setSystemTime(1000);
    createProgressState("max-slot-a", "a", "t");
    jest.setSystemTime(1100);
    createProgressState("max-slot-b", "b", "t");
    jest.setSystemTime(1200);
    createProgressState("max-slot-c", "c", "t");
    jest.setSystemTime(6000);
    const { line } = makeJobsLine();

    const rows = line.render(45);
    expect(rows).toHaveLength(2);
    expect(stripTerminalSequences(rows[1] ?? "")).toBe(
      "▎ ⟳ a → thinking · ⟳ b → thinking · +1 more",
    );
  });

  test("drops trailing escalated Row 2 slots to +more before shedding quiet or action badges", () => {
    jest.setSystemTime(1000);
    createProgressState("drop-slot-a", "scout", "t", "swift-otter");
    attachChild("drop-slot-a", "explorer", "able-fox");
    patchProgressState("drop-slot-a", {
      activeToolActivity: { toolName: "bash", inputSummary: "bash: ls" },
      contextTokens: 88,
      contextWindowTokens: 100,
    });
    jest.setSystemTime(2000);
    createProgressState("drop-slot-b", "review", "t", "bold-owl");
    jest.setSystemTime(31_000);
    const { line } = makeJobsLine();

    const rows = line.render(50);
    expect(rows).toHaveLength(2);
    expectPinnedRow(rows[0] ?? "", "⟳2", "30s │ /jobs live", 50);
    expect(stripTerminalSequences(rows[1] ?? "")).toBe(
      "▎ ⟳ scout → bash ↳1 88% ctx quiet 30s · +1 more",
    );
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
      name: "progress store reset clears the opener",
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
});
