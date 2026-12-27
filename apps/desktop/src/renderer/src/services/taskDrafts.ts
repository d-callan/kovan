function cleanTitle(text: string): string {
  return text
    .replace(/^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/, '')
    .replace(/[`*]/g, '')
    .trim();
}

/** One title per line, with ordinary Markdown bullets, checkboxes and numbering stripped. */
export function taskTitles(text: string): string[] {
  return text.split('\n').map(cleanTitle).filter(Boolean);
}

/**
 * A starting point for decomposition: unchecked task checkboxes win; otherwise bullets under a
 * task/work-breakdown/implementation heading. The person edits the result before anything is made.
 */
export function seedTaskDrafts(markdown: string): string {
  const lines = markdown.split('\n');
  const checkboxes = lines.flatMap((line) => {
    const match = line.match(/^\s*[-*+]\s+\[ \]\s+(.+?)\s*$/);
    return match ? [cleanTitle(match[1]!)] : [];
  });
  if (checkboxes.length > 0) return checkboxes.slice(0, 20).join('\n');
  const found: string[] = [];
  let inTasks = false;
  for (const line of lines) {
    if (/^\s{0,3}#{1,6}\s+/.test(line)) {
      inTasks = /tasks?|work breakdown|implementation/i.test(line);
      continue;
    }
    if (!inTasks) continue;
    if (/^\s*[-*+]\s+\[[ xX]\]/.test(line)) continue;
    const match = line.match(/^\s*(?:[-*+]\s+|\d+[.)]\s+)(.+?)\s*$/);
    if (match) found.push(cleanTitle(match[1]!));
    if (found.length >= 20) break;
  }
  return found.join('\n');
}
