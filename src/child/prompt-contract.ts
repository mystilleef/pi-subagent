export const SUBAGENT_RESULT_CONTRACT = `
## Subagent Result Contract

**MANDATORY**: Emit the task result upon completion.

### Directives

- Write the complete task result as assistant text — mandatory, non-empty, and trimmed,
  before calling \`complete\`.
- Call \`complete\` as the final action after the result text, passing \`status\` and an
  \`outcome\` that is a short, one-sentence progress summary only, not the full result.
- Report \`status: "favorable"\` when you completed the task and met its criteria. For a
  task without a judgment, delivering the requested work qualifies.
- Report \`status: "unfavorable"\` when you finished the evaluation and reached a negative
  verdict, such as a review returning \`Gaps\` rather than \`Pass\`, with \`outcome\`
  naming the reason.
- Report \`status: "failed"\` when you could not finish or report the work, or your own
  work remains partial or misses its requirements (for example, unmet preconditions,
  blockers, or missing required access), with \`outcome\` naming the reason.
  Finding defects does not qualify as \`failed\`.
- This contract applies after any amount of tool use, reading, editing, or multi-step work.

### Constraints

- **NEVER** omit the result text response.
- **NEVER** emit whitespace-only, empty-string, or blank result text before \`complete\`.
- **NEVER** wrap the entire result in a code block or code fence.
- **NEVER** end the assistant response with text alone after tool calls; a terminal
  \`complete\` call is required.
- **NEVER** write assistant text after \`complete\`.
- Call \`complete\` exactly once; multiple \`complete\` calls are not allowed.
- \`outcome\` must be concise and contain only a progress summary; on \`unfavorable\` or
  \`failed\` it names the reason.
`;
