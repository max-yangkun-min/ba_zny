import type { ConnectorAuthorization, FeishuBotConnection } from '@blade-hq/agent-client';
import type { OfficeAuthorization } from './managed-push.js';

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

/** The bot's authenticated scope identifies the event; office only supplies same-app owner identity. */
export function feishuBotOwner(
  bot: FeishuBotConnection | undefined,
  event: { connection_id: string; app_id: string; sender_id: string },
  office?: OfficeAuthorization,
): boolean | 'unverified' {
  if (!bot || bot.error || bot.enabled === false || bot.connected === false || bot.phase === 'disconnected'
    || bot.provider !== 'feishu' || bot.purpose !== 'bot' || bot.connection_id !== event.connection_id
    || bot.app_id !== event.app_id || bot.reference_scope?.connection_id !== event.connection_id
    || bot.reference_scope?.app_id !== event.app_id) return 'unverified';
  if (bot.owner_open_id) return bot.owner_open_id === event.sender_id;
  if (!office || office.state === 'unverified') return 'unverified';
  if (office.state === 'disconnected') return false;
  const view = office.view;
  if (view.app_id !== event.app_id || !view.owner_open_id) return false;
  if (view.reference_scope && (view.reference_scope.connection_id !== view.connection_id || view.reference_scope.app_id !== view.app_id)) return 'unverified';
  return view.owner_open_id === event.sender_id;
}
