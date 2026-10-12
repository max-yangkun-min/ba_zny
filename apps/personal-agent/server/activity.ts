import type { SessionState } from '@blade-hq/agent-client';
import type { AssistantActivity } from '../shared/types.js';

// The avatar reflects current work; the task card retains the latest described
// tool in this turn, including while the model thinks between tool calls.
export function describeActivity(state: Pick<SessionState, 'status' | 'connection' | 'isStreaming' | 'messages'>): Omit<AssistantActivity, 'updatedAt'> {
  if (state.connection !== 'connected') return { phase: 'reconnecting', description: '正在重新连接' };
  if (state.status === 'waiting_for_input') return { phase: 'waiting', description: '等待补充信息' };
  if (state.status !== 'running' && !state.isStreaming) return { phase: 'idle', description: '' };
  const latest = state.messages.at(-1);
  const turnStart = state.messages.findLastIndex(message => message.role === 'user');
  let latestDescription: string | undefined;
  for (const message of state.messages.slice(turnStart + 1).reverse()) {
    for (const tool of [...(message.tool_calls ?? [])].reverse()) {
      try {
        const args = JSON.parse(tool.arguments);
        if (typeof args?.description === 'string' && args.description.trim()) {
          latestDescription = args.description.trim(); break;
        }
      } catch { /* Streaming arguments may not yet be valid JSON. */ }
    }
    if (latestDescription) break;
  }
  const pending = latest?.tool_calls?.filter(t => t.status === 'pending') ?? [];
  const descriptions = pending.map(tool => {
    try {
      const args = JSON.parse(tool.arguments);
      return typeof args?.description === 'string' ? args.description.trim() : '';
    } catch { return ''; }
  });
  const described = descriptions.findLastIndex(Boolean);
  const tool = described >= 0 ? pending[described] : pending.at(-1);
  const description = described >= 0 ? descriptions[described] : '';
  const name = tool?.name ?? '';
  let label = '正在处理';
  if (/delegate_task|append_task|stop_task/.test(name)) label = '正在安排工作';
  else if (/send_user_message/.test(name)) label = '正在发送消息';
  else if (/搜索|检索|搜集|search/i.test(description + name)) label = '正在查找资料';
  else if (/验证|检查|核实|测试/.test(description)) label = '正在检查结果';
  else if (/Read|读取/i.test(name + description)) label = /幻灯片|PPT|演示/i.test(description) ? '正在读取幻灯片资料' : '正在阅读资料';
  else if (/HTML|幻灯片|PPT/i.test(description)) label = '正在制作幻灯片';
  else if (/Write|Edit|写入|生成|制作|修改/i.test(name + description)) label = '正在整理文件';
  return { phase: 'working', description: label, detail: latestDescription, animation: pending.length ? 'working' : 'thinking' };
}
