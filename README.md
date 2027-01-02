# Subagents for pi

> Official compatibility with the
> [SPAE framework](https://github.com/mystilleef/spae-framework).

Run sub-agents in [Pi](https://github.com/earendil-works/pi).

![Agents in action](https://raw.githubusercontent.com/mystilleef/pi-subagent/main/assets/parallel-agents-demo.gif)

---

## Installation

**Install from `npm`:**

```sh
pi install npm:@mystilleef/pi-subagent
```

**Try temporarily without installing:**

```sh
pi -e npm:@mystilleef/pi-subagent
```

---

## Features

- **Asynchronous:** Agents always run in the background.
- **Parallel:** Run many agents simultaneously.
- **Isolated:** Each delegated task receives a separate context window.
- **Nested:** `Subagents` can spawn other `subagents`.
- **Simple:** No complex orchestration syntax.
- **Bloat-free:** No bundled agents. Write your own. Or use those from
  the [SPAE Framework](https://github.com/mystilleef/spae-framework).

---

## Usage

**Run an agent with an optional task:**

```text
/run agent [optional task]
```

**Examples:**

```text
/run spec implement google login screen
/run plan
/run inspect
/run build
/run verify
```

**Queue an agent behind running jobs:**

```text
/run-after agent [optional task]
```

Queued tasks start one at a time, in order, each after every running job
returns a favorable verdict:

```text
/run build
/run-after review
/run-after commit
```

- With nothing running or queued, `/run-after` starts the agent at once,
  like `/run`.
- The queue also waits for jobs the main agent launches.
- When any job returns an unfavorable verdict, fails, or gets cancelled,
  Pi drops every queued task and names the dropped agents. A queued task
  that can't start drops the tasks behind it too.
- Project-local agents ask for trust when queued. Pi asks again at
  launch only when the name now resolves to a project agent from a
  directory you haven't approved for that task.
- Switching sessions, reloading, or exiting discards the queue.

**List or clear queued tasks:**

```text
/run-queue
/run-queue clear
```

Queued tasks appear in `/jobs` and `/cancel-subagent` only after they
start.

**Use natural language to launch agents in parallel:**

```text
use the work agent to write a poem about linux; use the commit agent to make
commits; use the query agent to summarize the project.
```

**Show active and completed jobs:**

```text
/jobs
```

`/jobs` groups runs into `ACTIVE`, `FAILED`, `UNFAVORABLE`, `CANCELLED`,
and `SUCCEEDED` sections (hiding empty sections).

**Open the live latest-batch inspector:**

```text
/jobs live
```

`/jobs` keeps the session-wide board for every trimmed argument except
`live`; `/jobs live` opens the latest-batch inspector, and `/jobs`
argument completion suggests `live`.

**Cancel running `subagents`:**

```text
/cancel-subagent
```

**Show active-session subagent usage stats:**

```text
/stats
```

**Show descendant-inclusive stats for a specific root run:**

```text
/stats <run>
```

Both `/stats` agent rows and `/stats <run>` headers include `△<N>` for
unfavorable runs alongside the other statuses (shown even at zero).

### Verdicts: favorable, unfavorable, and failed

Every subagent receives the `complete` tool and its instructions, and reports
one `status` with a non-blank `outcome` summary:

- `favorable`: completed and met the task's criteria. For a task without
  a judgment, delivering the requested work qualifies.
- `unfavorable`: finished the evaluation and reached a negative verdict,
  such as a review returning gaps rather than a pass. Pi returns the
  report without raising an error, marks it `△` `[unfavorable]`, and
  stops the `/run-after` queue.
- `failed`: could not finish or report the work, or left its own work
  partial or short of its requirements (for example, missing required
  access). Finding defects does not qualify. Pi shows
  `Agent failed: <reason>`.

A run returns its reported `favorable` or `unfavorable` verdict when the process
exits cleanly. The last valid `complete` call supplies the report. A run fails
when:

- The agent reports `status: "failed"`.
- The agent ends without a valid `complete` call.
- The process fails to start or exits with an error.

Cancellation carries no verdict and stays separate from all three.
Unfavorable and failed results appear distinctly in result cards,
`/jobs`, `/stats`, the jobs widget, and alerts, and both drop the
`/run-after` queue.

**Missing result text:**

- Calling `complete` before writing any text returns one error asking for the
  full result. The run continues, and every later call passes.
- Ending on text without calling `complete` prompts one reminder.
- A `favorable` or `unfavorable` run still lacking text shows
  `(no result text) <outcome>`.

**Nested failures:**

- A failed run lists up to three recent failures from its nested runs under
  `Nested failure:`, oldest first.
- Each entry names the deepest failed agent, its exit code, turns, and cause,
  plus its last tool and duration when known.
- A crash shows its `stderr` first, then any text the agent wrote.
- Redaction runs first, then causes stop at 1,000 characters.
- Favorable, unfavorable, and cancelled runs omit the section.
- An entry can name a failure the run recovered from before failing for another
  reason.

### Live jobs widget and inspector

```text
▎ scout › explorer able-fox → bash  ⟳1 ○3 · 2 agents | ↳2 |   1m 5s | /jobs live
▎ starting                          ✓1 ○3 · 0 agents | ↳- |   1m 5s | /jobs live
▎ failed: review bold-owl · dropped 2 queued        ✓1 ✗1 |   1m 9s | /jobs live
```

- **Latest batch:** every job launched from idle until no job runs and
  no queued task waits or starts. `/run-after` handoffs keep the batch,
  its counts, and its clock. Settled jobs stay in it until the next
  batch opens.
- **Visibility:** the widget takes one row over the editor, from `5 s`
  into a batch until `15 s` after it ends or another opens. Batches
  shorter than `5 s` never show.
- **Left bar (`▎`):** marks the most severe state: error, warning,
  running, cancelled, then success. Unfavorable roots, running jobs at
  `80%` context or more, and dropped tasks once the batch ends warn.
- **Running job:** `<parent> › <agent> #<n> <nickname> → <action>`
  follows the oldest running job until it settles, then the next oldest.
  - It names the innermost agent at work, after the agent that called
    it. The job's own agent shows no parent, and `#<n>` starts at `#2`.
  - Among parallel calls, the oldest running child agent leads, then the
    oldest other tool. After the last call ends, a finished tool stays
    shown until the next call starts, while a finished child agent gives
    way to `thinking`. Progress cards follow the same calls.
  - The action shows the tool name, `thinking`, or `(hidden)`, never
    arguments or paths.
  - `quiet <elapsed>` follows after `30 s` without an update from the
    job. Long tool calls and model turns also go quiet, so it signals no
    fault.
- **No running job:** `starting` shows while a queued task waits or
  starts. An ended batch shows its outcome:
  - `failed: <agent> #<n> <nickname> (<reason>)` for the first job to
    fail, else `unfavorable: <agent> #<n> <nickname> (<reason>)` for the
    first job to return unfavorable, else `cancelled` after any
    cancellation, else `done`.
  - `dropped <N> queued`: queued tasks Pi dropped during the batch.
- **Batch summary:** the right side shows these signals in order.
  Symbols with zero counts stay hidden, and large numbers shorten, as in
  `1.0k`.
  - `!<N>`: running jobs at `80%` context or more, also counted in `⟳`.
  - `✓<N>`, `△<N>`, `✗<N>`, `⊘<N>`, `⟳<N>`: favorable, unfavorable,
    failed, cancelled, and running jobs.
  - `○<N>`: queued tasks waiting or starting.
  - `<N> agents`: running jobs plus their running descendants, hidden
    once the batch ends.
  - `↳<N>`: nesting level of the agent on the left, from `1` for the
    job's own agent. Shows `↳-` without a running job and hides once the
    batch ends.
  - Clock: time since the batch's first launch, frozen once the batch
    ends.
  - `/jobs live`, or `<key> jobs` with `PI_SUBAGENT_JOBS_KEY` set.
- **Long durations:** running and settled times of one minute or more show
  their two largest units, up to days: `2m 5s`, `1h 2m`, or `4d 4h`.
- **Narrow terminals:** each side drops its least important parts, then
  clips with `…`.
  - The right side shortens, then drops the hint before agents, level,
    and clock until the left side gets 32 columns. Names on the left
    never move it.
  - A running job drops its nickname, parent, quiet time, then action.
  - An ended batch shortens the failure reason, drops it, then drops the
    outcome before the dropped-task notice.
- **Inspector:** `/jobs live`, the optional `PI_SUBAGENT_JOBS_KEY`
  shortcut, or clicking the widget in fullscreen mode opens one focused
  overlay. The overlay shows shared batch counts and every expanded
  progress card, including result-posted jobs, and blocks editor input
  while open. Running jobs lead in start order, then settled jobs from
  newest to oldest settlement. Before any batch, Pi notifies
  `No /run jobs in this session.`.
- **Fullscreen click:** in fullscreen mode, clicking the widget with the
  primary button opens the inspector. Other buttons and mouse events
  never open it, and regular mode leaves mouse input to the terminal.
- **Keyboard controls:** inside the focused inspector,
  `tui.select.up`/`tui.select.down` (default `up`/`down`) scroll one
  row, `tui.select.pageUp`/`tui.select.pageDown` (default
  `pageUp`/`pageDown`) scroll one visible page, and the mouse wheel
  scrolls by its delta in fullscreen mode. Header plus content caps at
  80% of terminal rows, with the header fixed. `tui.select.cancel`
  (default `Escape` or `ctrl+c`) or the user key closes the overlay and
  restores editor access.

---

## _SPAE_ Workflow

The official extension for the
[SPAE Framework](https://github.com/mystilleef/spae-framework). The
framework provides pre-built agents and skills for a structured, or
orchestrated, workflow.

### Structured

| Phase | Agent                     | Purpose                                       |
| ----- | ------------------------- | --------------------------------------------- |
| 1     | `/run spec <requirement>` | Distill requirements into `SPEC.md`           |
| 2     | `/run plan`               | Decompose `SPEC.md` into an atomic task graph |
| 3     | `/run inspect`            | Perform gap analysis and optimize `PLAN.md`   |
| 4     | `/run build`              | Carry out tasks from `PLAN.md`                |
| 5     | `/run verify`             | Verify implementation against `SPEC.md`       |

### Orchestrated

| Agent                            | Purpose                                       |
| -------------------------------- | --------------------------------------------- |
| `/run orchestrate <requirement>` | Run all phases of the `SPAE` workflow         |
| `/run prepare <requirement>`     | Run preparatory phases of the `SPAE` workflow |
| `/run spawn`                     | Spawn build agents for each task in a plan    |

---

## Agent definitions

This extension ships no agents. Define agents as Markdown files with
YAML `frontmatter` and a Markdown system prompt body.

### Discovery locations

- User-global agents: `~/.pi/agent/agents/*.md`
- Project-local agents: nearest `.pi/agents/*.md`

### Examples

See [examples/agents](examples/agents) for sample agent definitions.

### Required front matter

```yaml
name: review
description: Review code for correctness and maintainability.
```

### Optional front matter

```yaml
tools: read, bash, edit
skills: code-review
extensions: git-summary
context: false
thinking: medium
provider: deepseek
model: deepseek-v4-flash
temperature: 0.7
top_p: 0.9
replace_prompt: true
```

- `tools`: Specifies a comma-separated list of enabled tools. Omission
  defaults to the child process default `toolset`.
- `skills`: Specifies a comma-separated list of enabled skills. Setting
  `false` disables all skills. Omission inherits the active workspace
  skills.
- `extensions`: Specifies a comma-separated list of enabled extensions.
  Setting `false` disables all extensions except core subagent
  extensions. Omission inherits the active workspace extensions.
- `context`: Controls the inclusion of project context files,
  `AGENTS.md`. Setting `false` excludes default workspace files from the
  child context window.
- `thinking`: Controls the model thinking level (values: `off`,
  `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). `xhigh` and `max`
  are model-specific, opt-in levels. The child runner clamps unsupported
  levels to supported values and prints warnings.
- `provider`: Specifies the model provider. Requires setting the `model`
  field. Omission of the `model` field when defining a `provider`
  invalidates the agent configuration.
- `model`: Specifies the model identifier. Agent-level model settings
  override parent settings.
- `temperature`: Sets the sampling temperature. Accepts numeric values
  between `0.0` and `1.0` inclusive. Incorrect values trigger warnings
  during discovery and the system ignores them.
- `top_p`: Sets the sampling top-p value. Accepts numeric values between
  `0.0` and `1.0` inclusive. Incorrect values trigger warnings during
  discovery and the system ignores them.
- `replace_prompt`: Set `true` to replace the child system prompt base
  with the agent body. Omitted or `false` appends the body to the
  existing system prompt, `SYSTEM.md`, preserving current behavior.
  Requires a non-empty agent body; `replace_prompt: true` with an empty
  or whitespace-only body fails discovery. **Warning:** `true` replaces
  pi built-in defaults and any project/global `SYSTEM.md`, including
  their safety and behavior guardrails.

---

## Tool

The extension also registers a `subagent` tool for model-driven
delegation.

**Inputs:**

- `agent`: agent name.
- `task`: task prompt for the child agent.
- `agentScope`: optional lookup scope, one of `user`, `project`, or
  `both`.
- `debug`: optional flag that requests child diagnostic details. Full
  child messages and raw internals require `PI_SUBAGENT_DEBUG_ENABLED=1`
  in the host environment.

---

## Security

`Subagents` launch child `pi --mode json` processes. Agents, tools, and
extensions run with user permissions, so treat agent definitions like
executable automation.

**Trust guidance:**

- Review project-local agents before running them.
- Avoid delegating secrets unless the agent and tools need them.
- Treat child-agent prompts, tool arguments, nested failure causes, `stderr`,
  and debug transcripts as potentially sensitive.
- Limit debug details to trusted investigations:
  - Each run, nested runs included, needs its own `debug: true` or
    `/run --debug` request, plus `PI_SUBAGENT_DEBUG_ENABLED=1` in the host
    environment.
  - Debug details expose redacted transcripts, redacted `stderr`, and
    termination internals.
  - A crashed run's own failure message shows raw `stderr` without debug.
- Prefer trusted repositories for shared agent definitions.
- Remember that child agents can call their configured tools.

**Nested failure guidance:**

- Failed runs pass redacted causes up to the root session without debug. Usage
  trees and notifications never carry them.
- Redaction matches `secret`, `token`, and `password`, plus complete `PEM`
  private key blocks. Any other credential in crash text can reach the root
  session.
- These labeled values can leak in part:
  - Unquoted values holding spaces, such as `token: Bearer <value>`.
  - Quoted values spanning lines, when other text touches the closing quote.
  - Objects or lists holding spaces.
  - Values holding a comma or semicolon before text shaped like another field,
    such as `password=a,b=c`.
- Harmless text can disappear too, such as the word `token` in an error or the
  command in `DB_PASSWORD=x&&./migrate`.

**Webhook guidance:**

- Treat `PI_SUBAGENT_WEBHOOK_URL`, including any path or query token, as
  a secret.
- Spawned `Pi` subagents never inherit that setting.
- Plain `http:` exposes the token and every envelope field to the
  network; prefer `https:` on untrusted networks.
- Delivery failure stays silent. See [Notifications](#notifications).

---

## Notifications

Completion alerts leave through two independent channels: desktop alerts
and one optional JSON webhook receiver.

### Eligibility

- Only root subagents (depth `0`) alert; nested subagents stay silent.
- Favorable (`success`), unfavorable (`unfavorable`), and failed
  (`error`) jobs alert; cancelled jobs send neither desktop alerts,
  webhooks, nor terminal bells.

### Dispatch

- **Batch** (default, and any `PI_SUBAGENT_NOTIFY_PER_JOB` value except
  exact `1`): sends one alert when removing the finished job empties the
  run registry. That final job supplies the alert content, so a cancelled
  final job sends nothing.
- **Per job** (exact `PI_SUBAGENT_NOTIFY_PER_JOB=1`): sends one alert at
  each qualifying root job's completion, and none at drain.
- `PI_SUBAGENT_DESKTOP_NOTIFICATIONS` controls desktop alerts only (exact
  `0` disables them; any other value or unset enables them) and never
  gates webhooks.
- Delivery runs detached and best effort: nothing awaits the `POST`, a
  fixed `5000 ms` timeout aborts slow requests, no retries follow, and
  process exit flushes no in-flight alert.

### Receiver

- Set `PI_SUBAGENT_WEBHOOK_URL` to one endpoint accepting a JSON `POST`.
- Trims the value and parses it as a `WHATWG` `URL`. Delivery requires an
  `http:` or `https:` scheme with a non-empty hostname and posts to the
  normalized `URL.href`.
- Unset, empty, whitespace-only, unparseable, non-HTTP(S), and hostless
  values disable delivery silently: no request, no error, no notice.
- Follows no HTTP redirects (`redirect: "manual"`); configure the final
  `POST` URL directly.

### Envelope

Each `POST` sends `Content-Type: application/json` with this object:

| Field                           | Value                                                                                                                               |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `event`                         | `subagent.completed` on `success` and `unfavorable`; `subagent.failed` on `error`                                                   |
| `title`                         | `Pi Subagent`                                                                                                                       |
| `message`                       | `<agent> finished in <duration>`, `<agent> finished with an unfavorable result in <duration>`, or `<agent> failed after <duration>` |
| `text`, `content`               | `${title}: ${message}` (native Slack/Mattermost and Discord message keys)                                                           |
| `agent`, `status`, `durationMs` | Completion metadata from progress state (`status`: `success`, `unfavorable`, or `error`)                                            |
| `timestamp`                     | ISO-8601 UTC completion time                                                                                                        |
| `instanceName`                  | Subagent job instance label; omitted when absent or empty                                                                           |
| `urgency`                       | `normal` on `success` and `unfavorable`; `critical` on `error`                                                                      |

The envelope carries completion metadata only. Prompts, task previews,
final output, error text, tool arguments, transcripts, and `stderr`
never cross this boundary, even with `PI_SUBAGENT_DEBUG_ENABLED=1`.

### Home Assistant

Point `PI_SUBAGENT_WEBHOOK_URL` at a Home Assistant webhook trigger
(`https://<host>/api/webhook/<webhook-id>`, or `http://` on a trusted LAN
or Tailscale network) and forward the envelope to the mobile app:

```yaml
- alias: Pi subagent completion
  triggers:
    - trigger: webhook
      webhook_id: <webhook-id>
      allowed_methods:
        - POST
  actions:
    - action: notify.mobile_app_<device>
      data:
        title: "{{ trigger.json.title }}"
        message: "{{ trigger.json.message }}"
        data:
          push:
            interruption-level: >-
              {{ 'time-sensitive' if trigger.json.urgency == 'critical' else
              'active' }}
```

- Home Assistant webhook triggers default to `local_only: true`; set
  `local_only: false` when posting from outside the local network.
- `data.push.interruption-level` targets iOS; Android ignores it and
  delivers a standard notification.

---

## Configuration and limits

**Environment variables:**

- `PI_SUBAGENT_DEPTH`: current nested subagent depth counter set
  internally for child processes.
- `PI_SUBAGENT_MAX_DEPTH`: max nested subagent depth. Default: `5`.
  Values above `10` clamp to the internal ceiling `10`; deeper nesting
  increases cost, latency, and runaway delegation risk.
- `PI_SUBAGENT_AGENT_END_GRACE_MS`: milliseconds a finished child process
  gets to exit before forced termination. Default: `1000`.
- `PI_SUBAGENT_MAX_STDERR_BYTES`: max captured child `stderr` bytes.
  Default: `10000`.
- `PI_SUBAGENT_MAX_OUTPUT_BYTES`: max returned output bytes. Default:
  `50000`.
- `PI_SUBAGENT_MAX_OUTPUT_LINES`: max returned output lines. Default:
  `500`.
- `PI_SUBAGENT_DESKTOP_NOTIFICATIONS`: desktop completion alerts. Exact
  `0` disables them; every other value, including unset, enables them.
- `PI_SUBAGENT_NOTIFY_PER_JOB`: alert timing. Exact `1` alerts per
  finished job instead of per run drain. Default: batch.
- `PI_SUBAGENT_WEBHOOK_URL`: optional JSON webhook receiver. See
  [Notifications](#notifications).
- `PI_SUBAGENT_DEBUG_ENABLED`: debug detail authorization. Set to `1` to
  allow `debug: true` or `/run --debug` to include sanitized child
  messages, termination internals, and `stderr`; unset values keep
  non-debug detail behavior.
- `PI_SUBAGENT_JOBS_HINT`: hint in the jobs widget (`/jobs live` or
  `<key> jobs`). Default enabled; exact `0` hides it without affecting
  `/jobs live`, `PI_SUBAGENT_JOBS_KEY`, or fullscreen clicks. Every other
  value, including unset, shows it.
- `PI_SUBAGENT_JOBS_WIDGET`: auto-showing jobs widget above the editor.
  Default enabled; exact `0` disables only the widget while `/jobs live`
  and `PI_SUBAGENT_JOBS_KEY` stay available. Every other value, including
  unset, enables it. Sessions without UI (print, JSON, and child
  processes) install no widget. See
  [Live jobs widget and inspector](#live-jobs-widget-and-inspector).
- `PI_SUBAGENT_JOBS_KEY`: optional shortcut toggling the jobs inspector.
  Default: none; unset or blank registers no shortcut. Values trim
  surrounding whitespace and follow Pi key identifier format, such as
  `alt+j` or `ctrl+shift+j`. Misspelled values register silently and may
  never fire; `/jobs live` still works. The terminal must transmit the
  key (macOS Option may need Option-as-Meta). Pi skips reserved keys,
  warns when overriding other built-ins, and lets later extensions win
  conflicts.

Limit variables parse as positive integers. Empty, zero, negative,
decimal, `Infinity`, and non-numeric values fall back to defaults.

---

## Troubleshooting

**Missing agent:**

- Confirm the file lives under `~/.pi/agent/agents/` or the nearest
  `.pi/agents/`.
- Confirm `frontmatter` includes `name` and `description`.
- Confirm `/run` uses the `name` value, not the filename.

**Project-local agent prompt:**

- Pi may request confirmation before loading project-local agents when
  UI context exists.

**Nested subagent blocked:**

- Nested delegation hits the `PI_SUBAGENT_MAX_DEPTH` safety limit.
- Run the child task directly from the parent session instead.

**`Subagent ended without calling complete.`:**

- The agent finished without reporting a valid verdict (`favorable`,
  `unfavorable`, or `failed`), even after one reminder, so Pi marks the
  run failed. Earlier versions counted unreported runs as successful.
- External prompts or agent definitions still demanding legacy
  `status: "success"` or `status: "failure"` trigger this failure because
  live `complete` calls accept only the three current verdicts.
- Read the result text; the work may still hold up. Otherwise, run the
  task again.
- If the error keeps returning, choose a model with more reliable tool
  calling.

**Subagent never finishes:**

- Runs carry no overall timeout, so a stalled subagent keeps running.
- Stop it with `/cancel-subagent`, then run the task again.

**Truncated output:**

- Raise `PI_SUBAGENT_MAX_OUTPUT_BYTES` or
  `PI_SUBAGENT_MAX_OUTPUT_LINES`.
- Ask the child agent for a shorter summary.

---

## Development

**Install dependencies:**

```sh
bun install
```

**Run full verification:**

```sh
bun verify
```

**Check npm package contents:**

```sh
bun pack:smoke
```
