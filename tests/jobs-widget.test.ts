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
import {
  type FakeTheme,
  type InspectorFixture,
  type InspectorFixtureOptions,
  makeInspectorContext,
  setupFixtureHooks,
  type WidgetComponent,
} from "./fixtures.js";

setupFixtureHooks(resetProgressStore, resetUsageLedger);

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
  return { fixture, line: fixture.buildWidget("subagent-jobs") };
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
  });
  expect(attached.ok).toBe(true);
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
  error: Error,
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
  test("renders zero rows before any batch, under five seconds, and after the last settlement", () => {
    const { line } = makeJobsLine();
    expect(line.render(80)).toEqual([]);

    jest.setSystemTime(1000);
    createProgressState("line-wait", "scout", "inspect parser", "swift-otter");
    jest.setSystemTime(5999);
    expect(line.render(80)).toEqual([]);

    jest.setSystemTime(6000);
    const shown = line.render(80);
    expect(shown).toHaveLength(1);
    expect(stripTerminalSequences(shown[0] ?? "")).toBe(
      " ⟳1 · scout swift-otter → thinking · 5s · /jobs live",
    );

    jest.setSystemTime(66_000);
    expect(stripTerminalSequences(line.render(80)[0] ?? "")).toBe(
      " ⟳1 · scout swift-otter → thinking · 1m 5s · /jobs live",
    );

    finalizeProgressState("line-wait", "done");
    jest.setSystemTime(600_000);
    expect(line.render(80)).toEqual([]);
  });

  test("shows the line five seconds after the batch opening when the opener settles first", () => {
    jest.setSystemTime(1000);
    createProgressState(
      "line-anchor-open",
      "scout",
      "first task",
      "swift-otter",
    );
    jest.setSystemTime(4000);
    createProgressState(
      "line-anchor-late",
      "review",
      "second task",
      "bold-owl",
    );
    finalizeProgressState("line-anchor-open", "done");
    const { line } = makeJobsLine();

    jest.setSystemTime(5999);
    expect(line.render(80)).toEqual([]);

    jest.setSystemTime(6000);
    expect(stripTerminalSequences(line.render(80)[0] ?? "")).toBe(
      " ✓1 ⟳1 · review bold-owl → thinking · 2s · /jobs live",
    );
  });

  test("renders shared counts, spotlight identity, activity, elapsed and dim hint in semantic styles", () => {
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
    jest.setSystemTime(6000);
    expect(line.render(MARKUP_WIDTH)).toEqual([
      " <success>✓1</success> <error>✗1</error> <error>⊘1</error> <accent>⟳1</accent> · <toolTitle>scout</toolTitle> <accent>swift-otter</accent> <dim>→</dim> <text>read</text><dim> src/index.ts</dim> · <dim>5s</dim> · <dim>/jobs live</dim>",
    ]);
  });

  test("shows the pi-style user key hint instead of /jobs live", () => {
    jest.setSystemTime(1000);
    createProgressState("line-key-job", "scout", "task", "swift-otter");
    const { line } = makeJobsLine({ userKey: "alt+j" });
    jest.setSystemTime(6000);
    const raw = line.render(120)[0] ?? "";
    expect(raw).toEndWith(rawKeyHint("alt+j", "jobs"));
    expect(stripTerminalSequences(raw)).toBe(
      " ⟳1 · scout swift-otter → thinking · 5s · alt+j jobs",
    );
  });

  test("matches card identity formatting for unnamed and ordinal instances", () => {
    jest.setSystemTime(1000);
    createProgressState("line-ident-plain", "scout", "task");
    const plain = makeJobsLine({ theme: makeMarkerTheme() });
    jest.setSystemTime(6000);
    expect(plain.line.render(MARKUP_WIDTH)).toEqual([
      " <accent>⟳1</accent> · <toolTitle>scout</toolTitle> <dim>→</dim> <dim>thinking</dim> · <dim>5s</dim> · <dim>/jobs live</dim>",
    ]);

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
    expect(ordinal.line.render(MARKUP_WIDTH)).toEqual([
      " <accent>⟳1</accent> · <toolTitle>scout</toolTitle> <dim>#2</dim> <accent>swift-otter</accent> <dim>→</dim> <dim>thinking</dim> · <dim>5s</dim> · <dim>/jobs live</dim>",
    ]);
  });

  test("updates counts, activity and elapsed each render and advances the spotlight only when it settles", () => {
    jest.setSystemTime(1000);
    createProgressState("line-live-a", "scout", "first task", "swift-otter");
    patchProgressState("line-live-a", {
      activeToolActivity: { toolName: "read", inputSummary: "read: src/a.ts" },
    });
    jest.setSystemTime(2000);
    createProgressState("line-live-b", "review", "second task", "bold-owl");
    patchProgressState("line-live-b", {
      activeToolActivity: { toolName: "bash", inputSummary: "bash: ls -la" },
    });
    jest.setSystemTime(3000);
    createProgressState("line-live-c", "fixer", "third task", "calm-fox");
    const { line } = makeJobsLine();

    jest.setSystemTime(6000);
    expect(line.render(120)[0]).toBe(
      " ⟳3 · scout swift-otter → read src/a.ts · 5s · /jobs live",
    );

    patchProgressState("line-live-a", {
      activeToolActivity: { toolName: "bash", inputSummary: "bash: echo hi" },
    });
    jest.setSystemTime(11_000);
    expect(line.render(120)[0]).toBe(
      " ⟳3 · scout swift-otter → bash echo hi · 10s · /jobs live",
    );

    finalizeProgressState("line-live-b", "done");
    jest.setSystemTime(12_000);
    expect(line.render(120)[0]).toBe(
      " ✓1 ⟳2 · scout swift-otter → bash echo hi · 11s · /jobs live",
    );

    finalizeProgressState("line-live-a", "done");
    jest.setSystemTime(15_000);
    expect(line.render(120)[0]).toBe(
      " ✓2 ⟳1 · fixer calm-fox → thinking · 12s · /jobs live",
    );

    finalizeProgressState("line-live-c", "done");
    jest.setSystemTime(20_000);
    expect(line.render(120)).toEqual([]);

    createProgressState("line-live-d", "planner", "fourth task", "warm-owl");
    jest.setSystemTime(25_000);
    expect(line.render(120)[0]).toBe(
      " ⟳1 · planner warm-owl → thinking · 5s · /jobs live",
    );
  });

  test("preserves nested and redacted running-card activity", () => {
    jest.setSystemTime(1000);
    createProgressState("line-nested", "scout", "task", "swift-otter");
    patchProgressState("line-nested", {
      activeToolActivity: {
        toolName: "subagent",
        inputSummary: "subagent: explorer",
        instanceName: "able-fox",
        ordinal: 1,
        child: { toolName: "bash", inputSummary: "bash: ls -la" },
      },
    });
    const { line } = makeJobsLine();
    jest.setSystemTime(6000);
    expect(stripTerminalSequences(line.render(120)[0] ?? "")).toBe(
      " ⟳1 · scout swift-otter → explorer able-fox › bash ls -la · 5s · /jobs live",
    );

    patchProgressState("line-nested", {
      activeToolActivity: {
        toolName: "bash",
        inputSummary: "bash: secret.txt",
      },
    });
    expect(stripTerminalSequences(line.render(120)[0] ?? "")).toBe(
      " ⟳1 · scout swift-otter → bash (hidden) · 5s · /jobs live",
    );

    patchProgressState("line-nested", {
      activeToolActivity: {
        toolName: "tool",
        inputSummary: "(running...)",
      },
    });
    expect(stripTerminalSequences(line.render(120)[0] ?? "")).toBe(
      " ⟳1 · scout swift-otter → (hidden) · 5s · /jobs live",
    );
  });

  test("sheds hint, activity, elapsed, identity and finally counts to fit each width and restore on resize", () => {
    jest.setSystemTime(1000);
    createProgressState(
      "line-width-run",
      "scout",
      "inspect parser",
      "swift-otter",
    );
    patchProgressState("line-width-run", {
      activeToolActivity: {
        toolName: "read",
        inputSummary: "read: src/index.ts",
      },
    });
    jest.setSystemTime(2000);
    createProgressState("line-width-ok", "review", "check tests", "bold-owl");
    finalizeProgressState("line-width-ok", "done");
    jest.setSystemTime(6000);
    const { line } = makeJobsLine();

    const cases: ReadonlyArray<readonly [number, string]> = [
      [64, " ✓1 ⟳1 · scout swift-otter → read src/index.ts · 5s · /jobs live"],
      [63, " ✓1 ⟳1 · scout swift-otter → read src/index.ts · 5s"],
      [51, " ✓1 ⟳1 · scout swift-otter → read src/index.ts · 5s"],
      [50, " ✓1 ⟳1 · scout swift-otter → read …c/index.ts · 5s"],
      [38, " ✓1 ⟳1 · scout swift-otter → read · 5s"],
      [37, " ✓1 ⟳1 · scout swift-otter · 5s"],
      [35, " ✓1 ⟳1 · scout swift-otter · 5s"],
      [34, " ✓1 ⟳1 · scout swift-otter · 5s"],
      [30, " ✓1 ⟳1 · scout swift-otter"],
      [25, " ✓1 ⟳1 · scout swift-ott…"],
      [10, " ✓1 ⟳1 · …"],
      [9, " ✓1 ⟳1"],
      [6, " ✓1 ⟳1"],
      [5, " ✓1 …"],
      [2, " …"],
    ];
    for (const [width, expected] of cases) {
      const lines = line.render(width);
      expect(lines).toHaveLength(1);
      expect(stripTerminalSequences(lines[0] ?? "")).toBe(expected);
      expect(visibleWidth(lines[0] ?? "")).toBeLessThanOrEqual(width);
    }

    for (let width = 1; width <= 80; width += 1) {
      const lines = line.render(width);
      expect(lines.length).toBeLessThanOrEqual(1);
      for (const rendered of lines) {
        expect(visibleWidth(rendered)).toBeLessThanOrEqual(width);
      }
    }
    expect(line.render(1)).toEqual([]);
    expect(line.render(64)).toEqual([
      " ✓1 ⟳1 · scout swift-otter → read src/index.ts · 5s · /jobs live",
    ]);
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

  test("reports a failed inspector open from a click as an error notice", async () => {
    jest.setSystemTime(1000);
    createProgressState("line-click-fail", "scout", "task", "swift-otter");
    jest.setSystemTime(6000);
    const fixture = makeInspectorContext();
    const { promise: reported, resolve } =
      Promise.withResolvers<readonly unknown[]>();
    installJobsLine(
      withFailingOverlay(
        fixture.ctx,
        new Error("overlay open failed"),
        (message, type) => resolve([message, type]),
      ),
    );
    const line = fixture.buildWidget("subagent-jobs");

    expect(line.handleMouse(mouseEvent({ type: "click" }))).toEqual({
      handled: true,
    });
    expect(await reported).toEqual([
      "Jobs inspector error: overlay open failed",
      "error",
    ]);
  });
});
