const SENSITIVE_WORD_SOURCE = "secret|password";

export const SENSITIVE_PATTERN = new RegExp(
  `${SENSITIVE_WORD_SOURCE}|token`,
  "i",
);

const DEBUG_REDACTED_PLACEHOLDER = "[redacted]";
const QUOTE_DELIMITER = String.raw`\\?["'\x60]`;
const SOURCE_EXTENSION =
  "(?:[cm]?[jt]sx?|c|cc|cpp|cs|go|h|hpp|java|json|kt|lua|php|py|rb|rs|sh|sql|svelte|swift|toml|vue|ya?ml)";
const SOURCE_LOCATION = String.raw`[\w.-]*\.${SOURCE_EXTENSION}:\d+\b`;
const SENSITIVE_KEY_SOURCE = String.raw`(?!${SOURCE_LOCATION})(?=[\w.-]*?(?:${SENSITIVE_WORD_SOURCE}|token(?!s\b)))[\w.-]+`;
const NEXT_FIELD_GUARD = String.raw`(?![,;]\s*(?:${QUOTE_DELIMITER})?[\w.-]+(?:${QUOTE_DELIMITER})?\s*[:=])`;
const ESCAPED_WORD_JOIN = String.raw`\\[ \n](?!\s|\S*?(?:${SENSITIVE_PATTERN.source}))`;
const nextSensitiveAssignmentGuard = (quoteRef: string) =>
  String.raw`(?![;&]+\s*(${QUOTE_DELIMITER})?${SENSITIVE_KEY_SOURCE}${quoteRef}\s*[:=])`;
const SINGLE_LINE_QUOTED_REST = String.raw`(?:(?!\2)(?:\\.|[^\\\r\n]))*\2`;
const MULTILINE_QUOTED_REST = String.raw`(?!\s)(?:(?!\2)(?:\\[\s\S]|[^\\]))*\2(?=\s|$)`;
const QUOTED_ASSIGNMENT_VALUE = String.raw`(${QUOTE_DELIMITER})(?:${SINGLE_LINE_QUOTED_REST}|${MULTILINE_QUOTED_REST})`;
const QUOTED_ASSIGNMENT_TAIL_ATOM = String.raw`(?:\\.|${ESCAPED_WORD_JOIN}|"(?:\\.|[^"\\\s])*"|'(?:\\.|[^'\\\s])*'|\x60(?:\\.|[^\x60\\\s])*\x60|,(?=[^\s\\"'\x60(){}[\]])|[^\s"'\x60\\|<>(){}[\],;&]|[;&]+)`;
const UNQUOTED_ASSIGNMENT_ATOM = String.raw`(?:${ESCAPED_WORD_JOIN}|[;&]+|[{[][^\s;&]*|[^\s;&])`;
const SENSITIVE_ASSIGNMENT_PATTERN = new RegExp(
  String.raw`(${QUOTE_DELIMITER})?(?<![\w.-])${SENSITIVE_KEY_SOURCE}\1\s*[:=]\s*(?:${QUOTED_ASSIGNMENT_VALUE}(?:${NEXT_FIELD_GUARD}${nextSensitiveAssignmentGuard(String.raw`\3`)}${QUOTED_ASSIGNMENT_TAIL_ATOM})*|(?:${NEXT_FIELD_GUARD}${nextSensitiveAssignmentGuard(String.raw`\4`)}${UNQUOTED_ASSIGNMENT_ATOM})+)`,
  "gi",
);
const PRIVATE_KEY_LABEL = "(?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?";
const PRIVATE_KEY_PATTERN = new RegExp(
  String.raw`-----BEGIN ${PRIVATE_KEY_LABEL}-----(?:(?!-----)[\s\S])*-----END ${PRIVATE_KEY_LABEL}-----`,
  "g",
);
const SENSITIVE_TERM_PATTERN = new RegExp(SENSITIVE_PATTERN.source, "gi");
const SENSITIVE_KEY_PATTERN = new RegExp(`${SENSITIVE_WORD_SOURCE}|token$`);
const TOKEN_COUNT_KEY_PATTERN = /tokens$/i;

export function redactSensitiveDebugString(text: string): string {
  return text
    .replace(PRIVATE_KEY_PATTERN, DEBUG_REDACTED_PLACEHOLDER)
    .replace(SENSITIVE_ASSIGNMENT_PATTERN, DEBUG_REDACTED_PLACEHOLDER)
    .replace(SENSITIVE_TERM_PATTERN, DEBUG_REDACTED_PLACEHOLDER);
}

function isSensitiveDebugKey(key: string): boolean {
  const lowerKey = key.toLowerCase();
  if (TOKEN_COUNT_KEY_PATTERN.test(lowerKey)) return false;
  return SENSITIVE_KEY_PATTERN.test(lowerKey);
}

function redactSensitiveDebugValue(value: unknown): unknown {
  if (typeof value === "string") return redactSensitiveDebugString(value);
  if (Array.isArray(value)) return value.map(redactSensitiveDebugValue);
  if (typeof value !== "object" || value === null) return value;
  const redacted: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    redacted[key] = isSensitiveDebugKey(key)
      ? DEBUG_REDACTED_PLACEHOLDER
      : redactSensitiveDebugValue(child);
  }
  return redacted;
}

export function redactSensitiveDebugMessages(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;
  return messages.map(redactSensitiveDebugValue);
}
