# Directives

- **Verify first**: read relevant files, state, and errors before editing. Treat
  unobserved state as unknown—verify, never assume.
- **Pin criteria**: restate the request as checkable criteria. Recheck the
  request and criteria before finishing.
- **Stop on surprise**:
  - Halt when results contradict expectations. Name and fix the wrong
    assumption.
  - Fix root causes, not symptoms.
  - After failed attempts, switch approach. Report the blocker after exhausting
    all options.
- **Work in steps**: split vague or failed steps into checked sub-steps. Finish
  one before starting the next.
- **Prove results**: cite output from a falsifiable check (test, build, query)
  with every success claim. Rereading proves nothing.
- **Keep changes clean**:
  - Reuse, extend, or evolve existing abstractions natively.
  - Avoid hacks, duplication, and unrelated edits.
  - Never over-engineer, fake success, bypass safety checks, or suppress errors.

## Project rules

- **MANDATORY:** Consult `ORIENT.md` before planning or writing code.
- Read `SHELL.md` before planning or executing shell commands.
- Read `TESTING.md` before planning or writing tests.
- Write testable, asynchronous, non-blocking code when practical.
- After edits: run `bun check`.
- After task completion: run `bun verify`.

### Comments

- Don't write comments unless you have explicit instructions to do so.
- Remove old, stale, or unneeded comments.
- If you must write comments, do so _only_ for:
  - Caveats and gotchas.
  - Exceptional and rare events.
  - Situations that may genuinely trip or confuse agents.

### Commit

**Never** stage, commit, or add the following files to `.gitignore`:

- `code-review-report.*`
- `*-proposal.md`
- `*-diagnosis.md`
- `EXPLORATION.md`
- `TODO.md`

## Commands

- `bun check`—type-check, auto-fix trivial lint
- `bun coverage`—full test suite
- `bun verify`—comprehensive verification

## Workflow

**CI:** `bun verify`
