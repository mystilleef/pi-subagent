import { afterAll, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { restoreTestGlobals } from "./test-globals.js";

// Keep dependency transpile caches out of the isolated test temp root.
process.env.JITI_FS_CACHE = "false";

// Tests never deliver real desktop notifications; cases that exercise
// delivery opt in with `withEnv` and fake spawn dependencies.
process.env.PI_SUBAGENT_DESKTOP_NOTIFICATIONS = "0";

// Tests never inherit a receiver URL: an inherited value would let any suite
// file post to a live endpoint. Webhook cases opt in with `withEnv` and a
// fake fetch.
delete process.env["PI_SUBAGENT_WEBHOOK_URL"];

// Tests never inherit a jobs hint opt-out from the host environment.
delete process.env["PI_SUBAGENT_JOBS_HINT"];
// Tests never inherit an opt-in shortcut key from the host environment.
delete process.env["PI_SUBAGENT_JOBS_KEY"];
// Tests never inherit a jobs line opt-out from the host environment.
delete process.env["PI_SUBAGENT_JOBS_WIDGET"];

const testRoot = mkdtempSync(path.join(tmpdir(), "pi-subagent-test-"));
const testHome = path.join(testRoot, "home");
const agentHome = path.join(testRoot, "agent");
mkdirSync(testHome);
mkdirSync(agentHome);

// Isolate host-resolved user data (such as ~/.agents/skills) from the real home.
process.env["HOME"] = testHome;
process.env.PI_CODING_AGENT_DIR = agentHome;

// Covers every case, including suites without fixture or harness hooks.
afterEach(restoreTestGlobals);

// Synchronous removal keeps the home out of temp roots even when assertions
// fail or asynchronous work is still pending at run or process end.
const removeTestRoot = (): void => {
  rmSync(testRoot, { recursive: true, force: true });
};

afterAll(removeTestRoot);
process.on("exit", removeTestRoot);
