> **Maintenance**: update this file solely through the `orient` skill. Never
> update it without invoking the `orient` skill. If you lack or can't locate the
> `orient` skill, leave this file unchanged.

# ORIENT

## Architecture

- `Pi` extension running each delegated task in an isolated child `Pi` process,
  keeping child context out of the host session.
- Layered pipeline (inferred): thin ingress adapters feed one orchestrator, the
  orchestrator drives the child runtime, and child events flow back through
  shared projections into cards, boards, and alerts.
- Recursive topology (inferred): a nested run loads this same extension inside
  its parent's child process. A depth marker separates root from nested
  behavior. Background scheduling, the run queue, usage persistence, and alerts
  belong to the root alone.

## Subsystems

- **Registration** (`src/index.ts`): adapts host events, commands, the tool, and
  renderers, leaving launch policy to orchestration (inferred).
- **Agents** (`src/agent`): validates agent definitions, merges user and project
  scopes with project precedence, and caches discovery. Holds no run state
  (inferred).
- **Orchestration** (`src/orchestration`): owns launch, trust, scheduling, the
  job registry, run queue, usage ledger, result routing, and alert policy. Alone
  invokes the child runtime and alert delivery (inferred).
- **Child runtime** (`src/child`): owns process launch, event intake, the
  completion verdict, and termination (inferred).
- **Progress** (`src/progress`): owns live run state, details sanitizing, and
  activity projection (inferred).
- **Output** (`src/output`): owns cards, boards, the jobs widget, the inspector,
  and semantic styling (inferred).
- **Notification** (`src/notification`): owns desktop and webhook delivery
  (inferred).
- **Shared** (`src/shared`): owns contract types, usage accounting, boundary
  validation, limits, and resource resolution (inferred).

Dependency rules:

- Progress and output read ledger and queue state through queries and never
  change it (inferred).
- Subsystems reference each other, yet runtime imports between modules stay
  acyclic (inferred). `display-pieces` serves as the leaf shared by progress and
  output.

## Boundaries and contracts

- **Launch**: every command, tool, and queue launch enters through
  `startSubagentJob`, giving each run the same identity, progress, cancellation,
  and result semantics (inferred).
- **Trust**: project agents need user approval in `UI` sessions.
  - Queued tasks get approval at enqueue, then resolve again from current files
    at launch. A project agent now resolving from another directory prompts
    again.
  - Approval travels in internal launch options, never in model-visible tool
    parameters (inferred).
- **Child stream**: `Pi`'s session event stream carries progress, results, and
  descendant usage to the parent. The parent consumes a minimal subset typed
  from `Pi`'s own event union, so upstream renames fail type-checking
  (inferred). Results accumulate across every retry inside one child.
- **Completion report**: every child receives the `complete` tool. The parent
  reads the report from the tool call, never from the tool result. The report
  carries one of three verdicts (`favorable`, `unfavorable`, or `failed`) and a
  summary, while the child's last assistant text forms the result body. The
  prompt contract, tool, and reminder must all keep that division and verdict
  vocabulary (inferred).
- **`SingleResult`**: one run's result envelope across all layers. Its usage
  covers that run alone, excluding descendants (inferred).
- **`SubagentDetails`**: sanitized carrier for live updates, tool results, and
  messages. Nested runs send it to their parent process, so it doubles as an
  inter-process contract (inferred).
- **`UsageInstanceNode`**: accounting tree of a run and its descendants, free of
  execution content, crossing processes inside `SubagentDetails` and restarts
  inside session entries. Snapshots stay bounded and fold trimmed nodes into
  exact totals (inferred).
- **`NotificationRequest`**: shared request behind both alert channels, carrying
  completion metadata alone. Execution content never crosses it (inferred).

## State and data flow

- One extension instance serves one session, so module-level run state covers
  that session alone. Host shutdown invalidates the old instance's API: runs
  ending later skip persistence, and queued tasks vanish.
- Three stores hold separate authority (inferred):
  - Job registry: active, cancellable runs. Removal marks a run's end and drives
    queue settlement and batch alerts. A batch groups the root runs launched
    during one continuous busy stretch.
  - Progress store: display state, retained after a run ends.
  - Usage ledger: accounting for live and restored runs.
- Root launches return a started handle and post results later as session
  messages. Nested launches block until completion, since the parent tool call
  needs the result (inferred).
- Live updates flow from child events through accumulated results and sanitized
  details into the progress store (inferred). Live cards pull from that store on
  each render.
- Orchestration alone finalizes progress, usage, and the result message. Root
  usage persists as session entries and restores at session start (inferred).
- The jobs widget and inspector cover the most recent batch, while boards cover
  the whole session.

## Design decisions

- **Explicit verdict**: a `favorable` or `unfavorable` outcome requires a clean
  process end and a matching report; an `unfavorable` verdict returns its report
  without raising an error. A child ending without a valid report fails, after
  one reminder when it ended on text. Trade-off: finished but unreported work
  counts as failure.
- **One verdict**: child finalization decides the final verdict (`favorable`,
  `unfavorable`, or `failed`) once per run; cancelled runs carry no verdict.
  Cards, boards, usage, alerts, and the queue project from it through
  `getResultTerminalStatus` or progress status (inferred).
- **Settlement-only shutdown**: forced shutdown of a finished child waits for
  `Pi`'s settlement event, never an earlier run end, so retries and compaction
  finish first.
  - Unless an error remains unresolved, this shutdown counts as a clean process
    end, so a reported `favorable` or `unfavorable` verdict survives it.
  - Trade-off: a child stalled before settlement runs until cancelled.
- **Favorable-only queue**: queued tasks launch one at a time only after every
  active root finishes `favorable`. Any `unfavorable` verdict, failure, or
  cancellation drops the whole queue.
- **Best-effort side channels**: accounting, alerts, and sleep inhibition never
  alter a run's outcome (inferred).
- **Agent settings first**: agent model settings override the parent's. The
  child receives the thinking level as requested, since `Pi` makes the
  authoritative call. Clamping affects display alone.
- **Double-gated debug**: raw transcripts, `stderr`, and termination internals
  need both a debug request and host authorization.
- **Filtered child environment**: the webhook receiver secret and inherited
  sampling settings never reach a child.

## Structural invariants

- Keep live progress cards and result messages as separate channels:
  - A posted result hides the live card, while terminal status alone never does.
    Cancelled root runs post no result, so their cards stay visible (inferred).
  - Hiding a card never deletes stored progress.
  - Details already rendered by a message suppress the duplicate tool card
    (inferred).
- Treat child usage trees and restored entries as untrusted. Validation rejects
  unknown fields and duplicate identities, and accounting swallows the
  rejection. A usage field added without its validator drops whole trees without
  warning (inferred).
- Withhold new sensitive `SingleResult` fields explicitly: the details sanitizer
  passes unknown result fields through by default (inferred).
- Test text for sensitive content before shortening it, and keep display
  projections from rewriting stored activity.
- Preserve activity nesting, which exposes delegated work. Attach usage by run
  identity, independent of that nesting (inferred).
- Separate the two runtimes inside `src/child` (inferred): `complete-extension`
  and `sampling-extension` execute in the child process and share no memory with
  parent-side stores.
- Keep Bun-specific APIs out of `src`. `Pi` loads the extension under Node while
  tests run under Bun, so tests miss the breakage (inferred).

## Change placement

- **Child signal**: extend event intake, result accumulation, details
  sanitizing, progress projection, and rendering together (inferred).
- **Agent setting**: extend definition validation and child invocation together
  (inferred).
- **Card or board**: compose `renderCard` and `notifyBoard`, and style through
  `semantic-style` roles, never inline (inferred).
- **Alert channel**: project from `NotificationRequest` and dispatch without
  awaiting delivery (inferred).
