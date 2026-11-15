import type { ConnectorAuthorization } from '@blade-hq/agent-client';

/** Only verified bot private messages can be direct owner input. */
export function isOwnerFeishuInput(view: ConnectorAuthorization | undefined, event: {
  platform: string; chat_type: string; sender_id: string; connection_id?: string; app_id?: string; type?: string;
}) {
  if (!view) return false;
  return view.enabled !== false && view?.connected !== false
    && typeof view.owner_open_id === 'string' && view.owner_open_id.length > 0
    && event.platform === 'feishu' && event.chat_type === 'p2p' && event.sender_id === view.owner_open_id
    && event.connection_id === view.connection_id && !!event.app_id && event.app_id === view.app_id
    && event.type === 'message.received';
}
