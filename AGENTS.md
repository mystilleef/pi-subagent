# Agent

## Rules

- **MANDATORY:** Consult `ORIENT.md` before editing or writing code.
- Write testable, asynchronous, non-blocking code when practical.
- After edits: run `bun check`.
- After task completion: run `bun verify`.

### Directives

- **Verify first**: read relevant files, state, and errors before editing. Treat
  unobserved state as unknown—verify, never assume.
- **Pin criteria**: restate the request as checkable criteria. Recheck the
  request and criteria before finishing.
- **Stop on surprise**:
  - Halt when results contradict expectations. Name and fix the wrong
    assumption.
  - Fix root causes, not symptoms.
  - After failed attempts, switch approach. Report the blocker only after
    exhausting all options.
- **Work in steps**: split vague or failed steps into checked sub-steps. Finish
  one before starting the next.
- **Prove results**: cite output from a falsifiable check (test, build, query)
  with every success claim. Rereading proves nothing.
- **Keep changes clean**:
  - Reuse, extend, or evolve existing abstractions natively.
  - Avoid hacks, duplication, and unrelated edits.
  - Never over-engineer, fake success, bypass safety checks, or suppress errors.

### Testing

- Read `TESTING.md` before writing tests.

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

### Constraints

Run scripts by their exact names. **Never** expand internals or pipe `bun`
commands—redirect output to a file first, then inspect:

```sh
# Forbidden — causes freezes
bun test 2>&1 | head -n 10
bun test | tail -n 10

# Approved — narrowest first, exit code visible
bun test test/core/math.test.ts > tmp.txt 2>&1; echo "exit $?"
bun test > tmp.txt 2>&1; echo "exit $?"
bun verify > tmp.txt 2>&1; echo "exit $?"
tail -n 20 tmp.txt
```

## Workflow

**CI:** `bun verify`
