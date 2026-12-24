/**
 * Formats a counted noun, such as `1 run` or `3 runs`. `shownCount` replaces
 * the printed number, such as a compact `1.9k`; `count` alone picks the form.
 */
export function plural(
  count: number,
  noun: string,
  shownCount = `${count}`,
): string {
  return `${shownCount} ${noun}${count === 1 ? "" : "s"}`;
}
