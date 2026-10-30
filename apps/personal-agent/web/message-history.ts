import type { Snapshot, UserMessage } from '../shared/types';

export function mergeMessages(older: UserMessage[], snapshot?: Snapshot, optimistic?: UserMessage | null): UserMessage[] {
  const latest = snapshot?.messages ?? [];
  const conversations = new Map(snapshot?.conversations.map(c => [c.id, c]));
  const messages = new Map([...older, ...(optimistic && !latest.some(m => m.id === optimistic.id) ? [optimistic] : []), ...latest].map(m => [m.id, m]));
  return [...messages.values()].sort((a, b) => a.sequence - b.sequence).map(message => {
    const browser = message.browser;
    const current = browser && conversations.get(browser.conversationId);
    if (!browser || !current || current.browserPreviewRevision === undefined ||
      (browser.status === current.status && browser.previewRevision === current.browserPreviewRevision)) return message;
    return { ...message, browser: { ...browser, status: current.status, previewRevision: current.browserPreviewRevision } };
  });
}
