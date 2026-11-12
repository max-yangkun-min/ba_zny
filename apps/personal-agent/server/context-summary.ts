import type { ContextAttachment } from '@blade-hq/agent-client';

// Leave room for the other attachments within the SDK's 256 KiB request limit.
// Full records remain available through the query named in the summary footer.
export function textPrefix(content: string, limit: number) {
  let remaining = limit, prefix = '';
  for (const character of content) {
    const size = Buffer.byteLength(character);
    if (size > remaining) break;
    prefix += character; remaining -= size;
  }
  return prefix;
}

export function contextSummary(content: string, details: string, limit = 32 * 1024) {
  if (Buffer.byteLength(content) <= limit) return content;
  const footer = `\n\n以上仅为部分摘要。${details}`;
  return textPrefix(content, limit - Buffer.byteLength(footer)) + footer;
}
// Both normal sends and native answers use the complete serialized request
// budget. External material stays intact; only our queryable summaries shrink.
export function prepareContextAttachments(attachments: ContextAttachment[] = [], eventsThrough?: number) {
  // Retired application Contexts must be revoked explicitly; omitting them
  // would leave their frozen snapshots available to BA continuations.
  const result: ContextAttachment[] = [
    ...attachments.filter(item => item.id !== 'pa:whiteboard' && item.id !== 'pa:input-time').map(item => ({ ...item })),
    { id: 'pa:whiteboard', label: 'Whiteboard', content: '', action: 'remove' },
    { id: 'pa:input-time', label: '本条用户输入的时间', content: '', action: 'remove' },
  ];
  let size = Buffer.byteLength(JSON.stringify(result));
  while (size > 256 * 1024) {
    const summaries = result.filter(item => ['pa:current-matters', 'pa:ui-events'].includes(item.id) && Buffer.byteLength(item.content) > 1024);
    if (!summaries.length) break;
    const reduction = Math.ceil((size - 256 * 1024) / summaries.length);
    for (const item of summaries) {
      const details = item.id === 'pa:current-matters'
        ? '完整目录用 query_work_records(kind="goals")，目标详情用 kind="goal" 和目标编号，在途工作用 kind="directory" 查询。'
        : `完整界面操作用 query_work_records(kind="ui-events"${eventsThrough === undefined ? '' : `, before=${eventsThrough + 1}`}, limit=20) 查询；单条用 id，nextOffset 继续读取。`;
      item.content = contextSummary(item.content, details, Math.max(1024, Buffer.byteLength(item.content) - reduction));
    }
    const next = Buffer.byteLength(JSON.stringify(result));
    if (next >= size) break;
    size = next;
  }
  return result;
}
