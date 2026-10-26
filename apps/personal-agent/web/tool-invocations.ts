import type { DebugEntry } from '../shared/types';
export interface ToolInvocation { id: string; name: string; arguments: unknown; result?: unknown }
export function toolInvocations(entries: DebugEntry[]): ToolInvocation[] {
  const tools = new Map<string, ToolInvocation>();
  for (const entry of entries) {
    const data = entry.data as { tools?: unknown } | undefined;
    if (!Array.isArray(data?.tools)) continue;
    for (const tool of data.tools) {
      if (!tool || typeof tool.id !== 'string' || typeof tool.name !== 'string') continue;
      tools.set(tool.id, tool);
    }
  }
  return [...tools.values()];
}
export function toolValue(value: unknown) {
  if (value === undefined) return '暂无记录';
  if (typeof value === 'string') { try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; } }
  return JSON.stringify(value, null, 2);
}

export function taskReports(entries: DebugEntry[], taskId: string): string[] {
  const reports = new Map<string, string>();
  for (const entry of entries) {
    const data = entry.data as { contextAttachments?: unknown } | undefined;
    if (!Array.isArray(data?.contextAttachments)) continue;
    for (const attachment of data.contextAttachments) {
      if (attachment?.data?.taskId === taskId && typeof attachment.id === 'string' && typeof attachment.content === 'string') reports.set(attachment.id, attachment.content);
    }
  }
  return [...reports.values()];
}
