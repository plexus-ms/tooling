// A commit subject as it goes into release notes.

/**
 * A commit subject as a Markdown code span, so that nothing in it is live on
 * the forge: no `@scope/package` mention, no `#` heading or reference, no
 * emphasis or link. The fence is one backtick longer than the longest run in
 * the subject, padded with a space where the subject begins or ends with one.
 */
export function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}
