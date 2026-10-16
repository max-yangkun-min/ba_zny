
export interface ContentAttachment {
  kind: 'file' | 'image';
  key: string;
  name: string;
}

export function parseAttachments(content: string): ContentAttachment[] {
  const found: ContentAttachment[] = [];
  for (const match of content.matchAll(/<(file|image)\b([^>]*)\/?>/g)) {
    const kind = match[1] as 'file' | 'image';
    const attrs = match[2];
    const key = /\bkey="([^"]+)"/.exec(attrs)?.[1];
    if (!key) continue;
    found.push({ kind, key, name: /\bname="([^"]+)"/.exec(attrs)?.[1] ?? key });
  }
  return found;
}
