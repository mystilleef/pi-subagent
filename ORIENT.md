# ORIENT

## Mission

- `Pi` extension layers isolate child-agent execution onto host sessions
  while preserving context separation, live activity, cancellation, job
  visibility, usage accounting, and parent-facing results.
- Layered adapter-to-orchestrator-to-child topology (`inferred`): thin
  host adapters funnel into central orchestration, child process
  runtime, and shared projection pipelines.
- Evidence: `README.md`, inline module docstrings, and cross-module
  source inspection; no `ADRs` or standalone architecture corpus exist.

## Runtime shape

- Registration façade receives host events, slash commands (`/run`,
  `/run-after`, `/run-queue`, `/cancel-subagent`, `/jobs` including
  `live`, `/stats`), typed-tool calls, optional `PI_SUBAGENT_JOBS_KEY`
  shortcuts, and custom renderer calls.
- Interactive and tool ingress converge at `startSubagentJob`; renderer
  adapters consume custom messages (`subagent-progress`,
  `subagent-result`), tool results, and command boards rather than
  launch paths.
- Agent discovery and resource resolution prepare validated
  `AgentConfig` data plus concrete child inputs.
- Orchestration owns lifecycle policy, `RunJob` records, module-level
  usage-ledger accounting, the `/run-after` queue, progress seeding,
  parent updates, result messaging, and completion alerts.
- Child runtime owns `Pi` invocation, prompt setup, LF-framed parsing of
  three consumed session events, cross-run message accumulation,
  cancellation, settlement-only grace, and process-tree cleanup.
- Projection layers (`progress`, `output`) turn runtime and ledger state
  into sanitized details, tool payloads, unified status cards, `/jobs`
  and `/stats` boards, latest-batch status counts, the delayed jobs
  widget, the focused latest-batch inspector overlay, display-only live
  activity rows, and desktop and webhook completion alerts.

## Request lifecycle

1. Host events refresh workspace context; interactive and tool requests
   enter single orchestration route.
2. Discovery merges user and nearest-project agent definitions (project
   names take precedence on collision). Snapshot-backed caches protect
   scoped reuse.
3. `UI` project selection pauses for trust decision. Preparation creates
   request identity, instance label, cancellation link, registry record,
   progress record, and details builder.
4. Root launches schedule lifecycle work and return started handle;
   nested launches await completion for parent tool output.
5. Child setup resolves prompt, skills, extensions, model settings, and
   thinking display before `JSON`-mode `Pi` execution.
6. Event handling consumes only `message_end`, `tool_execution_update`,
   and `agent_settled` over LF-framed records. The parent appends each
   `message_end` message once across every child run, updates
   usage/output and tool errors, and ignores `agent_end` snapshots.
   `tool_execution_update` partials derive tool activity and, with
   `subagent` `toolResult` messages, supply child
   `SubagentDetails.usageTree`; `agent_settled` arms the one-shot grace
   timer. Progress projects role-tagged live activity pieces, renders
   bounded trees on expanded progress cards, and emits sanitized
   incremental details.
7. Child finalization decides success or failure; terminal routing maps
   that verdict or a cancellation to progress status, reconciles and
   snapshots `SubagentDetails.usageTree`, persists depth-zero root
   `subagent-usage` custom entries until `session_shutdown`, sends
   `subagent-result` messages, marks result posting
   (`markProgressResultPosted`) to suppress superseded live progress
   cards without erasing retained state, finalizes progress, clears
   registry state, releases resources, triggers eligible desktop and
   webhook alerts detached from completion, and settles the run queue.

## Cross-boundary contracts

| Carrier                     | Role                                                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `AgentConfig`               | Validated agent policy for child setup.                                                                                              |
| `RunJob` + progress         | Request identity and cancel ownership.                                                                                               |
| `RuntimeResult`             | Accumulates message, usage, and output.                                                                                              |
| `SingleResult`              | Result envelope across pipeline (`usage` stays self-only).                                                                           |
| `SingleResult.usage`        | Self-only usage metrics for result cards and model-facing output.                                                                    |
| `SubagentDetails`           | Transports sanitized tool updates, messages, and `usageTree` across native channels.                                                 |
| `SubagentDetails.usageTree` | Bounded (`50`-node) accounting-only `UsageInstanceNode` tree with `omitted` totals; every details payload of an instance carries it. |
| `StreamingProgress`         | Tree with `ToolActivity` for updates.                                                                                                |
| `CardAnatomy`               | Unified card layout (`status`, `title`, `metadata`, optional `blocks`, optional `footer`) shared across all card surfaces.           |
| `RunsBoardUsage`            | Joins session rollup and per-job `UsageInstanceNode` subtrees with `/jobs` progress state.                                           |
| `NotificationRequest`       | Shared desktop-webhook alert request, with `NotificationMetadata` carrying completion metadata only.                                 |
| `WebhookPayload`            | Metadata-only JSON envelope projected from the request; exposes no execution content.                                                |

## Ownership boundaries

- **Registration**: adapter wiring (`resources_discover`,
  `session_start` restoration across complete `getEntries()` plus
  jobs-widget installation in UI sessions, `session_shutdown` persistence
  cutoff, `/run`, `/run-after`, `/run-queue`, `/cancel-subagent`,
  `/jobs` including `live` inspector dispatch, `/stats`, and optional
  `PI_SUBAGENT_JOBS_KEY` shortcut registration); launch policy belongs
  downstream.
- **Discovery and cache**: markdown parsing, `frontmatter` validation,
  user/project precedence, snapshot trust, and completion lookup.
- **Resource resolution**: converts named skills and extensions into
  child inputs before process launch.
- **Orchestration**: job registration, module-level usage ledger
  (instance/subtree ownership, bounded snapshots, terminal
  reconciliation, guarded persistence/restoration, immutable queries),
  trust gate, scheduling split, session `FIFO` of queued tasks with its
  last-drop snapshot (`run-queue`), merged cancel signal, progress
  ownership, result routing, and alert policy.
- **Child runtime**: `Pi` arguments, temporary prompt lifecycle,
  LF-framed `JSON` event stream consuming three session events,
  cross-run message accumulation, native partial/terminal `usageTree`
  extraction, `complete` extension (reminder and threshold-compaction
  cancellation), completion verdict, runtime limits, sleep inhibition,
  settlement-only grace, and termination.
- **Progress and output**: unified card assembly (`renderCard`,
  `renderStatusCard`) with expanded card reuse (`renderProgressBox`),
  centralized semantic styling (`semantic-style`), `notifyBoard` board
  rendering (`runs-board`, `stats-board`), latest-batch progress tracking
  (`progress-state`), shared latest-batch status counts (`jobs-counts`),
  delayed above-editor jobs widget split into host adapter with repaint
  timer and fullscreen primary-click opening (`jobs-line`), pure display
  policy (`jobs-radar-policy`), and pure row fitting (`jobs-radar`),
  focused scrollable latest-batch inspector overlay
  (`jobs-inspector`), display-only live activity projection
  (`activity-display`), result-posted live-card suppression
  (`postedResultIds`), projection, normalization, summary derivation,
  self-only `SingleResult.usage` card footers, descendant tallies
  (`createDescendantTally`), transcript visibility control, and `UI`
  rendering.
- **Notifications**: terminal progress feeds shared request
  construction (`NotificationRequest` plus
  `NotificationMetadata`); desktop platform delivery and the
  metadata-only `WebhookPayload` transport dispatch detached at
  lifecycle finalization and never affect lifecycle outcome.

## Architectural constraints

- Funnel every launch through `startSubagentJob`; alternate entry paths
  must keep identical job, progress, cancellation, and result semantics.
- Preserve separate live-update and terminal-result channels:
  `renderedByMessage` prevents duplicate terminal cards, while
  `markProgressResultPosted` suppresses superseded live progress cards
  only after `subagent-result` delivery without deleting retained
  `/jobs` state. Never hide live cards on terminal status alone (root
  cancellations emit no result message and remain visible).
- Keep raw transcripts, `stderr`, and termination internals behind
  details sanitizers. Debug requests require host authorization; display
  paths redact sensitive values.
- Keep live activity path shortening and role tagging display-only in
  `activity-display`; never mutate stored `ToolActivity` or
  `activityText`, and evaluate `SENSITIVE_PATTERN` before shortening.
- Match each `tool_execution_update` to its call by `toolCallId`, never by
  tool name or position: parallel calls interleave their updates.
- Preserve `ToolActivity` nesting. Flattening loses delegated-child
  visibility.
- Route card layout through `renderCard`/`renderStatusCard`, board
  notifications through `notifyBoard` (re-rendered two columns narrower
  so padding avoids wrapping background bars), and styling through
  `semantic-style` roles. Omit `run` cost from descendant tallies while
  running or on `/stats` run cards whose metadata already carries
  subtree totals.
- Keep snapshot validation before deriving scoped discovery caches;
  direct cache reuse risks stale user/project splits.
- Keep agent settings ahead of parent defaults. Provider-only
  `frontmatter` rejects during discovery; model/thinking display
  resolution may clamp while child arguments keep requested thinking.
- Append completion contract after agent prompt delivery. Outcome
  extraction depends on assistant tool-call arguments, not tool-result
  payloads.
- Remind a child once, from the `complete` extension's `turn_end` hook,
  when a text response ends the run without a valid `complete` call.
  Prefer it over `agent_before_settle`, which starts a separate run.
  Drop text from the reminder reply, since the last
  assistant text becomes the result. Cancel `session_before_compact`
  only when `reason` reads `threshold` after a non-error `complete` tool
  result, so a child finishing above the compaction threshold sends no
  summary request; overflow recovery, manual compaction, and the
  one-shot reminder still work.
- Consume only `message_end`, `tool_execution_update`, and
  `agent_settled` from the child stream; ignore `agent_end` and every
  other event. Derive the consumed wire types from pi's
  `AgentSessionEvent` union so unknown event names fail `bun check`.
- Frame stdout records solely at LF, drop one optional CR before LF,
  preserve split UTF-8 and `U+2028`/`U+2029` inside records, skip
  malformed records, keep debug diagnostics, and process a final
  unterminated record on stdout end.
- Accumulate every `message_end` message once across all runs of one
  child, preserving earlier text, usage, and tool errors through retries
  and overflow recovery. Ignore `agent_end` snapshots and perform no
  snapshot replay or run-boundary message rebuild.
- Start the grace timer only on `agent_settled`, once per child, using
  `DEFAULT_AGENT_END_GRACE_MS` (`1000` ms) unless
  `PI_SUBAGENT_AGENT_END_GRACE_MS` overrides it. `agent_end` never
  triggers shutdown. Route process shutdown through child termination
  helpers, including tree escalation. A child that stalls before
  `agent_settled`, even after a valid `complete` report, has no timer and
  runs until `/cancel-subagent` or host abort ends it.
- Decide success once, in `finalizeResult` (`applyCompletionVerdict`).
  Cards, `/jobs`, usage, alerts, and the run queue read that verdict
  through `hasSubagentFailed` and progress status; never derive it
  again. After the `agent_end_timeout` termination adjusts the exit code, the first
  match decides every run not aborted:
  1. Spawn error or non-zero exit: failure with the existing message.
  2. Latest valid `complete` call reports `success`: success, recording
     `outcome` despite earlier tool or provider errors.
  3. Latest valid `complete` call reports `failure`: failure with the
     reported reason.
  4. Existing `errorMessage` or unresolved tool error: failure with the
     existing message.
  5. No valid `complete` call: failure.
- An `agent_end_timeout` termination, armed only by `agent_settled`,
  exits `0` when the run produced output or an outcome, else `1`, so a
  reported success survives forced shutdown after settlement. Spawn
  errors, `error` or `aborted` stop reasons, and an existing
  `errorMessage` skip that adjustment.
- Settle the run queue once wherever a root job leaves the registry
  (lifecycle completion, pre-launch cancellation, failed preparation). A
  success emptying the registry schedules one next-tick launch of the
  head; any other status drops the whole queue.
- Queued launches resolve agents again from current files and pass no
  host signal. Carry the project directory approved at enqueue in
  internal `SubagentLaunchOptions`, never in the model-visible
  `SubagentParams`.
- Keep root background scheduling distinct from nested awaiting; parent
  tool semantics depend on that split.
- Keep `SubagentDetails.usageTree` strictly accounting-only: validate
  trees at trust boundaries (child stream ingest, session restore),
  reject unknown fields and duplicate identities, and exclude prompts,
  transcripts, and `stderr` regardless of host debug authorization.
- Assume one session per extension instance: pi reloads extensions per
  session runtime and turns the old instance's API stale after
  `session_shutdown`; the ledger keeps no session identity.
- Propagate descendant usage trees solely through native
  `tool_execution_update` partials and `subagent` `toolResult` messages
  delivered via `message_end`; attach subtrees by request `id`
  independently of `ToolActivity` nesting.
- Enforce the `50`-explicit-node bound (`MAX_USAGE_SNAPSHOT_NODES`) on
  serialized `SubagentDetails.usageTree` and persisted `subagent-usage`
  snapshots while preserving exact `omitted` totals (`count`, `totals`).
- Keep `SingleResult.usage` self-only and preserve existing result
  cards, host footer behavior, and privacy/orchestration constraints.
- Keep completion alerts detached: dispatch both channels through the
  shared request without awaiting delivery, keep webhook selection
  independent of desktop settings and the drain bell, and project
  webhooks through the metadata-only envelope. Prompts, previews,
  output, error text, tool arguments, transcripts, and `stderr` never
  cross that boundary.

## Change vectors

- **Launch behavior**: extend orchestration while maintaining thin
  adapters.
- **Child event**: extend the pi-derived parser, LF record framing,
  runtime accumulation, progress projection, sanitizer, and renderer
  chain together.
- **Result field**: extend shared contracts before child, orchestration,
  and presentation consumers.
- **Card, board, or activity surface**: extend `semantic-style` roles,
  `renderCard`/`notifyBoard` layout primitives, `activity-display`, and
  `progress-format` projections together rather than styling inline in
  adapters.
- **Discovery input**: extend parser validation, cache snapshots, and
  child invocation assembly as one route.
- **Notification channel**: extend the shared request model before
  adding a desktop platform adapter or the webhook projection and
  transport; keep the envelope metadata-only and dispatch detached.

## Evidence

- `README.md`: public extension purpose, ingress model, agent
  definition model, and security posture.
- Source groups (`src/`): registration (`index.ts`), discovery/cache
  (`agent/`), shared contracts/accounting/resources (`shared/`),
  orchestration/ledger/commands (`orchestration/`), child
  execution/termination (`child/`), progress/activity projection
  (`progress/`), unified cards/boards/styling (`output/`), and
  notification delivery (`notification/`).
- Repository scan: no `ADRs` or standalone architecture docs found.
