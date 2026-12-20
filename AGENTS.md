# Agent

## Rules

- **MANDATORY:** Consult `ORIENT.md` before editing or writing code.
- Write testable, asynchronous, non-blocking code when practical.
- After edits: run `bun check`.
- After task completion: run `bun verify`.

### Directives

- Confirm and verify, don't assume.
- Address and fix root causes, not symptoms.
- Forbid purely theoretical and practically infeasible solutions.
- Update the project holistically:
  - Reuse, extend or evolve existing abstractions to fit project goals natively.
  - Avoid ad-hoc patches, duplication, and unrelated edits.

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
