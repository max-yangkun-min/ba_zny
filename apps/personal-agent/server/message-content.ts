/** Parsing helpers for message bodies the assistant works with.
 *
 * Kept free of any transport or platform client: this is pure text handling,
 * used by the tool layer so it does not have to know the platform's markup.
 */

/** An attachment reference parsed out of a message body. */
export interface ContentAttachment {
  kind: 'file' | 'image';
  key: string;
  name: string;
}

/** Read file and image references out of a message body.
 *
 * Feishu stores its own content markup, where attachments appear as
 * self-closing tags. Anything that does not carry a usable key is skipped
 * rather than guessed at.
 */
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
