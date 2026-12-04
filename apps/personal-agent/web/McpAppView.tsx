import { Suspense, useMemo } from 'react';
import { McpAppCard, type McpAppMessage, type McpAppTransport } from '@blade-hq/agent-react';
import type { McpAppCardItem } from '../shared/types';
import { api } from './api';

export function McpAppView({
  card,
  onMessage,
}: {
  card: McpAppCardItem;
  onMessage?: (message: McpAppMessage) => void;
}) {
  const transport = useMemo<McpAppTransport>(() => ({
    getArchive: (options) => api.mcpApps.get.query({ cardId: card.cardId }, { signal: options?.signal }),
    callTool: (body, options) => api.mcpApps.callTool.mutate({
      cardId: card.cardId,
      requestId: body.request_id,
      name: body.name,
      arguments: body.arguments,
    }, { signal: options?.signal }),
    subscribeChanged: (listener) => {
      const onChanged = (event: Event) => {
        const changedCardId = (event as CustomEvent<string>).detail;
        if (!changedCardId || changedCardId === card.cardId) listener();
      };
      const onVisibility = () => {
        if (document.visibilityState === 'visible') listener();
      };
      window.addEventListener('pa:mcp-app-changed', onChanged);
      document.addEventListener('visibilitychange', onVisibility);
      return () => {
        window.removeEventListener('pa:mcp-app-changed', onChanged);
        document.removeEventListener('visibilitychange', onVisibility);
      };
    },
  }), [card.cardId]);

  const handleMessage = onMessage ?? ((message: McpAppMessage) => {
    window.dispatchEvent(new CustomEvent('pa:mcp-app-draft', {
      detail: { label: message.label || card.title, content: message.content },
    }));
  });

  return (
    <Suspense fallback={<div className="muted" role="status">正在加载应用卡片…</div>}>
      <McpAppCard sourceId={card.cardId} transport={transport} onMessage={handleMessage} />
    </Suspense>
  );
}
