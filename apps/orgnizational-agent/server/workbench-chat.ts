import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { BladeClient, formatAskUserAnswer, parseAskUserQuestion, type AgentSession, type AskUserAnswerData, type ProviderTool } from '@blade-hq/agent-client';
import type { Config } from './config.js';
import type { Store } from './store.js';
import type { BlueprintRepo } from './blueprints.js';
import type { RuntimeService } from './runtime.js';
import { approvalNotice } from './runtime.js';
import { accepted } from './delivery.js';

interface ChatRow {
  workbench_id: string;
  member_id: string;
  ba_session_id: string;
  capability: string;
  created_at: string;
  updated_at: string;
}

interface ChatAction { type: 'set_view'; viewId: string }

const VIEW_IDS = ['board', 'list', 'jira', 'text', 'text-2', 'icons', 'matrix', 'calendar', 'andon', 'simple'];
const jsonSchema = (shape: z.ZodRawShape) => z.toJSONSchema(z.object(shape), { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });

/**
 * 工作台级 BA 对话：工具只覆盖当前用户可见的工作台事项。
 * 本人确认点可以确认；外部确认点永远不在工具里暴露。
 */
export class WorkbenchChat {
  private readonly sessions = new Map<string, AgentSession>();
  private readonly providers = new Map<string, Awaited<ReturnType<BladeClient['connectToolProvider']>>>();
  private readonly actions = new Map<string, ChatAction>();

  constructor(private readonly store: Store, private readonly config: Config, private readonly blueprints: BlueprintRepo, private readonly runtime: RuntimeService, private readonly notifyTask?: (itemId: string, text: string) => Promise<boolean>) {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS workbench_chat_sessions(
        workbench_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        ba_session_id TEXT NOT NULL,
        capability TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(workbench_id, member_id));
    `);
  }

  async send(workbenchId: string, memberId: string, content: string): Promise<{ ok: true }> {
    if (!this.blueprints.get(workbenchId)) throw new Error('工作台不存在');
    const session = await this.ensureSession(workbenchId, memberId);
    const receipt = await session.send(content, { mode: 'executing' });
    if (!accepted(receipt)) throw new Error('助手消息没有提交成功');
    return { ok: true };
  }

  async history(workbenchId: string, memberId: string): Promise<{ messages: { role: 'user' | 'assistant'; content: string }[]; action: ChatAction | null; question: { toolCallId: string; data: ReturnType<typeof parseAskUserQuestion> } | null }> {
    const key = `${workbenchId}:${memberId}`;
    const action = this.actions.get(key) ?? null;
    if (action) this.actions.delete(key);
    const row = this.store.get<ChatRow>('SELECT * FROM workbench_chat_sessions WHERE workbench_id=? AND member_id=?', workbenchId, memberId);
    if (!row) return { messages: [], action, question: null };
    try {
      const session = await this.ensureSession(workbenchId, memberId);
      const messages = session.getState().messages
        .filter(message => message.role === 'user' || message.role === 'assistant')
        .map(message => ({ role: message.role as 'user' | 'assistant', content: typeof message.content === 'string' ? message.content : '' }))
        .filter(message => message.content.trim())
        .slice(-30);
      let question: { toolCallId: string; data: ReturnType<typeof parseAskUserQuestion> } | null = null;
      const state = session.getState();
      for (const message of state.messages) {
        for (const tool of message.tool_calls ?? []) {
          if (tool.name.split(':').pop() !== 'AskUserQuestion') continue;
          const raw = typeof tool.result === 'string' ? tool.result : tool.result == null ? null : JSON.stringify(tool.result);
          const parsed = parseAskUserQuestion(raw) ?? parseAskUserQuestion(tool.arguments);
          if (!parsed) continue;
          if (!state.askAnswers[tool.id] && tool.status === 'awaiting_answer') question = { toolCallId: tool.id, data: parsed };
          break;
        }
        if (question) break;
      }
      return { messages, action, question };
    } catch (error) {
      console.error('[workbench-chat] history failed', { workbenchId, memberId, error: String(error) });
      return { messages: [], action, question: null };
    }
  }

  async answer(workbenchId: string, memberId: string, toolCallId: string, answer: AskUserAnswerData): Promise<{ ok: true }> {
    const session = await this.ensureSession(workbenchId, memberId);
    const state = session.getState();
    const tool = state.messages.flatMap(message => message.tool_calls ?? []).find(call => call.id === toolCallId);
    if (!tool) throw new Error('这个问题已经失效');
    if (state.askAnswers[toolCallId]) return { ok: true };
    if (tool.status !== 'awaiting_answer') throw new Error('这个问题已经结束');
    const raw = typeof tool.result === 'string' ? tool.result : tool.result == null ? null : JSON.stringify(tool.result);
    const parsed = parseAskUserQuestion(raw) ?? parseAskUserQuestion(tool.arguments);
    if (!parsed) throw new Error('无法读取问题内容');
    const receipt = await session.send(formatAskUserAnswer(parsed, answer), { askUserAnswer: { tool_call_id: toolCallId, ...answer } });
    if (!accepted(receipt)) throw new Error('回答没有提交成功');
    return { ok: true };
  }

  private async ensureSession(workbenchId: string, memberId: string): Promise<AgentSession> {
    const key = `${workbenchId}:${memberId}`;
    const existing = this.sessions.get(key);
    if (existing) return existing;
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    const token = this.store.token(memberId);
    if (!token) throw new Error('当前账号的 BA 登录已失效，请重新登录');
    const client = new BladeClient({ baseUrl: this.config.baUrl, token, tokenStorage: 'memory' });
    let row = this.store.get<ChatRow>('SELECT * FROM workbench_chat_sessions WHERE workbench_id=? AND member_id=?', workbenchId, memberId);
    const capability = row ? this.store.unseal(row.capability) : randomBytes(32).toString('base64url');
    const provider = client.connectToolProvider({ providerId: `workbench-chat-${workbenchId}-${memberId}`, capability, tools: this.tools(workbenchId, memberId) });
    await provider.ready();
    this.providers.set(key, provider);
    if (!row) {
      const created = await client.sessions.createSessionWithRequest({
        intent: `工作台对话：${blueprint.name}`,
        skip_confirmations: true,
        memory_enabled: false,
        disable_tools: ['bash:Bash', 'bash:BgBash', 'builtin:ExitPlanMode', 'builtin:update_plan', 'file_ops:Write', 'file_ops:Edit', 'workspace:CD'],
        mcp_sources: [{
          id: 'workbench-chat',
          url: `blade-rpc://workbench-chat-${workbenchId}-${memberId}`,
          bearer_token: capability,
          description: '工作台事项查询、本人确认点和视图切换',
          exposure: 'lazy',
          include_tools: this.tools(workbenchId, memberId).map(tool => tool.name),
          eager_tools: [],
        }],
      });
      const now = new Date().toISOString();
      this.store.run('INSERT INTO workbench_chat_sessions(workbench_id,member_id,ba_session_id,capability,created_at,updated_at) VALUES(?,?,?,?,?,?)', workbenchId, memberId, created.session_id, this.store.seal(capability), now, now);
      row = { workbench_id: workbenchId, member_id: memberId, ba_session_id: created.session_id, capability: this.store.seal(capability), created_at: now, updated_at: now };
    }
    const session = await client.hub.connect(row.ba_session_id);
    this.sessions.set(key, session);
    return session;
  }

  private tools(workbenchId: string, memberId: string): ProviderTool[] {
    const itemView = (itemId: string) => {
      const item = this.runtime.get(workbenchId, itemId);
      if (!item) throw new Error('事项不存在或不属于这个工作台');
      return item;
    };
    return [
      {
        name: 'workbench_overview',
        description: '查看当前工作台名称、阶段、事项数量和每个事项当前卡点。开始处理前先调用。',
        inputSchema: jsonSchema({}),
        handler: async () => {
          const blueprint = this.blueprints.get(workbenchId);
          if (!blueprint) throw new Error('工作台不存在');
          const items = this.runtime.list(workbenchId).items;
          return text({
            workbench: { id: blueprint.id, name: blueprint.name, position: blueprint.position, version: blueprint.version },
            stages: [...blueprint.flow.stages].sort((a, b) => a.order - b.order).map(stage => ({ id: stage.id, name: stage.name, count: items.filter(item => item.stageId === stage.id && item.status !== 'completed').length })),
            items: items.filter(item => item.status !== 'completed').map(item => ({ id: item.id, key: item.issueKey, title: item.title, stage: item.stageName, pending: item.pending, assigneeId: item.assigneeId })),
          });
        },
      },
      {
        name: 'workbench_list_tasks',
        description: '按关键词或卡点类型列出工作台任务。只能看到当前工作台的任务。',
        inputSchema: jsonSchema({ query: z.string().max(80).optional(), pending: z.enum(['agent', 'self', 'external']).optional(), limit: z.number().int().min(1).max(50).default(20) }),
        handler: async (arguments_) => {
          const input = z.object({ query: z.string().max(80).optional(), pending: z.enum(['agent', 'self', 'external']).optional(), limit: z.number().int().min(1).max(50).default(20) }).parse(arguments_);
          return text(this.runtime.list(workbenchId).items.filter(item => item.status !== 'completed').filter(item => !input.pending || item.pending.kind === input.pending).filter(item => !input.query || `${item.title} ${item.issueKey}`.includes(input.query)).slice(0, input.limit).map(item => ({ id: item.id, key: item.issueKey, title: item.title, stage: item.stageName, pending: item.pending, assigneeId: item.assigneeId })));
        },
      },
      {
        name: 'workbench_read_task',
        description: '读取一条任务的完整内容、字段、卡点、产物和最近记录。',
        inputSchema: jsonSchema({ itemId: z.string().min(1) }),
        handler: async (arguments_) => {
          const { itemId } = z.object({ itemId: z.string().min(1) }).parse(arguments_);
          const item = itemView(itemId);
          return text({ item, artifacts: this.runtime.artifacts(workbenchId, itemId).map(artifact => ({ name: artifact.name, mime: artifact.mime })) });
        },
      },
      {
        name: 'workbench_update_task',
        description: '修改任务优先级、截止时间或标签；不能改阶段、负责人或绕过确认。',
        inputSchema: jsonSchema({ itemId: z.string().min(1), priority: z.enum(['low', 'normal', 'high', 'urgent']).nullable().optional(), dueAt: z.string().max(80).nullable().optional(), labels: z.array(z.string().min(1).max(40)).max(20).optional() }),
        handler: async (arguments_) => {
          const input = z.object({ itemId: z.string().min(1), priority: z.enum(['low', 'normal', 'high', 'urgent']).nullable().optional(), dueAt: z.string().max(80).nullable().optional(), labels: z.array(z.string().min(1).max(40)).max(20).optional() }).parse(arguments_);
          if (input.dueAt != null && Number.isNaN(Date.parse(input.dueAt))) throw new Error('截止时间格式无效');
          itemView(input.itemId);
          const item = this.runtime.updateItem(workbenchId, input.itemId, memberId, { priority: input.priority, dueAt: input.dueAt, labels: input.labels });
          return text({ ok: true, item: { id: item.id, key: item.issueKey, priority: item.priority, dueAt: item.dueAt, labels: item.labels } });
        },
      },
      {
        name: 'workbench_confirm_own_task',
        description: '确认当前用户自己的本人确认点。只对 pending.kind=self 生效；外部确认点和助手执行阶段会被拒绝。确认前先 read 任务确认卡点。',
        inputSchema: jsonSchema({ itemId: z.string().min(1) }),
        handler: async (arguments_) => {
          const { itemId } = z.object({ itemId: z.string().min(1) }).parse(arguments_);
          const item = itemView(itemId);
          if (item.pending.kind !== 'self') throw new Error(item.pending.kind === 'external' ? '这是外部确认点，不能由当前用户确认' : '当前不是本人确认点');
          if (item.assigneeId !== memberId) throw new Error('这条事项没有分配给你，不能确认');
          if (item.attention) throw new Error('助手正在等待本人回答，请先在界面回答助手提问');
          const moved = this.runtime.approve(workbenchId, itemId, memberId);
          await this.notifyTask?.(moved.id, approvalNotice(moved)).catch(error => console.error('[workbench-chat] task notify failed', { itemId, error: String(error) }));
          return text({ ok: true, item: { id: moved.id, key: moved.issueKey, stage: moved.stageName, pending: moved.pending } });
        },
      },
      {
        name: 'workbench_set_view',
        description: '切换工作台当前视图。可用 viewId：board、list、jira、text、text-2、icons、matrix、calendar、andon、simple。',
        inputSchema: jsonSchema({ viewId: z.enum(VIEW_IDS as [string, ...string[]]) }),
        handler: async (arguments_) => {
          const { viewId } = z.object({ viewId: z.enum(VIEW_IDS as [string, ...string[]]) }).parse(arguments_);
          this.actions.set(`${workbenchId}:${memberId}`, { type: 'set_view', viewId });
          return text({ ok: true, viewId });
        },
      },
    ];
  }
}
