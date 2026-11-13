import type { ContextAttachment } from '@blade-hq/agent-client';
import { MOD_CONTEXT_ID } from '../shared/mod.js';
import { DEVICE_CONTEXT_ID, INPUT_CONTEXT_ID } from '../shared/device.js';
import { inputContextSource, renderInputContext } from './interface-context.js';

// Leave room for the other attachments within the SDK's 256 KiB request limit.
// Full records remain available through the query named in the summary footer.
export function textPrefix(content: string, limit: number) {
  let remaining = limit;
  let prefix = '';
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
  // One frozen source wins, including an explicit removal. A scheduled Mod
  // snapshot is another producer of that same source, never a parallel identity.
  const original = inputContextSource(attachments);
  const source = original?.id === MOD_CONTEXT_ID
    ? (original.action !== 'remove' && original.data?.mod != null ? renderInputContext({ modContext: original }) : undefined)
    : original;
  const result: ContextAttachment[] = [
    ...attachments.filter(item => !['pa:whiteboard', 'pa:input-time', 'pa:current-matters', DEVICE_CONTEXT_ID, INPUT_CONTEXT_ID, MOD_CONTEXT_ID].includes(item.id)).map(item => ({ ...item })),
    source ? { ...source } : { id: INPUT_CONTEXT_ID, label: '本条输入来源', content: '', action: 'remove' },
    { id: MOD_CONTEXT_ID, label: '旧工作界面', content: '', action: 'remove' },
    { id: DEVICE_CONTEXT_ID, label: '旧设备来源', content: '', action: 'remove' },
    { id: 'pa:current-matters', label: '当前事项', content: '', action: 'remove' },
    { id: 'pa:whiteboard', label: 'Whiteboard', content: '', action: 'remove' },
    { id: 'pa:input-time', label: '本条用户输入的时间', content: '', action: 'remove' },
  ];
  let size = Buffer.byteLength(JSON.stringify(result));
  while (size > 256 * 1024) {
    const summaries = result.filter(item => item.id === 'pa:ui-events' && Buffer.byteLength(item.content) > 1024);
    if (!summaries.length) break;
    const reduction = Math.ceil((size - 256 * 1024) / summaries.length);
    for (const item of summaries) {
      const details = `完整界面操作用 query_work_records(kind="ui-events"${eventsThrough === undefined ? '' : `, before=${eventsThrough + 1}`}, limit=20) 查询；单条用 id，nextOffset 继续读取。`;
      item.content = contextSummary(item.content, details, Math.max(1024, Buffer.byteLength(item.content) - reduction));
    }
    const next = Buffer.byteLength(JSON.stringify(result));
    if (next >= size) break;
    size = next;
  }
  return result;
}

// These PA-owned bodies render their complete model-facing state. Command
// attachments retain data for Mod and delegation; only the outbound copy omits
// the duplicate JSON that BA would otherwise append. Unknown SDK data/files
// and event cursors keep their existing contract.
export function modelContextAttachments(attachments: ContextAttachment[]): ContextAttachment[] {
  return attachments.map(item => {
    if (![INPUT_CONTEXT_ID, MOD_CONTEXT_ID, 'pa:interface-business-data'].includes(item.id)) return item;
    // Older queued interface snapshots did not render all Mod fields. Keep
    // their data rather than stripping facts that only exist in that snapshot.
    if (item.id === INPUT_CONTEXT_ID && item.action !== 'restore' && item.action !== 'remove') return item;
    const { data: _data, ...rendered } = item;
    return rendered;
  });
}
