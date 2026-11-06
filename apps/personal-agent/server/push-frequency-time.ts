import type { ConnectorPushSettings } from '@blade-hq/agent-client';

// Keep this presentation field in PA tools: SW timestamps and SDK contracts stay intact.
export function pushSettingsForTool(settings: ConnectorPushSettings) {
  const formatter = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23', timeZoneName: 'long',
  });
  const zone = formatter.resolvedOptions().timeZone;
  return { ...settings, items: settings.items.map(item => {
    let text: string | null = null;
    if (typeof item.next_push_at === 'number' && Number.isFinite(item.next_push_at) && Number.isFinite(new Date(item.next_push_at).getTime())) {
      const parts = Object.fromEntries(formatter.formatToParts(item.next_push_at).map(part => [part.type, part.value]));
      const label = zone === 'Asia/Shanghai' ? '北京时间' : parts.timeZoneName;
      text = `${parts.year}年${parts.month}月${parts.day}日 ${parts.hour}:${parts.minute}（${label}）`;
    }
    return { ...item, next_push_at_text: text };
  }) };
}
