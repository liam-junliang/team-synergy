export interface RequirementDocumentOutlineItem {
  level: number;
  title: string;
  anchor: string;
}

export function outlineOf(content: string): RequirementDocumentOutlineItem[] {
  return content.split(/\r?\n/).flatMap((line) => {
    const match = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (!match?.[1] || !match[2]) return [];
    const title = match[2].replace(/[*_`]/g, '').trim();
    const anchor = title.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
    return [{ level: match[1].length, title, anchor }];
  });
}

export function summaryOf(content: string, title: string): string {
  const paragraph = content
    .split(/\n\s*\n/)
    .map((part) => part.replace(/^#{1,6}\s+.+$/gm, '').replace(/^[-*]\s+/gm, '').trim())
    .find(Boolean);
  return paragraph?.slice(0, 240) || title;
}

/** A legacy head has a known title. Earlier untitled revisions must stay unknown. */
export function requirementRevisionTitle(
  document: { title: string; current_revision: number },
  row: { title: string | null; revision: number },
) {
  return row.title ?? (row.revision === document.current_revision ? document.title : undefined);
}
