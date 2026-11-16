import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { BladeClient, formatAskUserAnswer, parseAskUserQuestion, type AgentSession, type AskUserAnswerData, type ProviderTool, type ToolProvider } from '@blade-hq/agent-client';
import type { Config } from './config.js';
import type { Store } from './store.js';
import type { BlueprintRepo } from './blueprints.js';
import type { RuntimeService, RuntimeItem } from './runtime.js';
import { accepted } from './delivery.js';

interface AgentRow {
  item_id: string;
  workbench_id: string;
  ba_session_id: string | null;
  capability: string;
  group_id: string | null;
  status: string;
  error: string | null;
}

const jsonSchema = (shape: z.ZodRawShape) => z.toJSONSchema(z.object(shape), { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });

/**
 * 每个工作台 task 一个独立 BA 会话；任务工具通过 blade-rpc 反向提供给 BA。
 * 只暴露任务读写/产物/推进，不暴露建工作台或直接改库。
 */
export class WorkbenchAgents {
  private readonly sessions = new Map<string, AgentSession>();
  private readonly providers = new Map<string, ToolProvider>();
  private readonly observed = new Set<string>();
  private readonly turnStages = new Map<string, string>();

  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly blueprints: BlueprintRepo,
    private readonly runtime: RuntimeService,
  ) {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS workbench_task_agents(
        item_id TEXT PRIMARY KEY,
        workbench_id TEXT NOT NULL,
        ba_session_id TEXT,
        capability TEXT NOT NULL,
        group_id TEXT,
        status TEXT NOT NULL DEFAULT 'created',
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workbench_chat_groups(
        workbench_id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS work_item_patrols(
        item_id TEXT PRIMARY KEY,
        last_nudged_at TEXT,
        last_checked_at TEXT);
      CREATE TABLE IF NOT EXISTS work_item_artifacts(
        id TEXT PRIMARY KEY,
        workbench_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL);
    `);
  }

  async start(itemId: string): Promise<void> {
    const row = this.store.get<AgentRow>('SELECT * FROM workbench_task_agents WHERE item_id=?', itemId);
    if (row?.ba_session_id) return;
    const context = this.context(itemId);
    if (!context) throw new Error('事项不存在');
    if (context.item.pending.kind !== 'agent') throw new Error('当前步骤不是助手在办，不能启动执行会话');
    const owner = context.blueprint.source.authorId;
    const token = this.store.token(owner);
    if (!token) throw new Error('工作台作者登录已失效，无法启动任务会话');
    const capability = row ? this.store.unseal(row.capability) : randomBytes(32).toString('base64url');
    const now = new Date().toISOString();
    if (!row) {
      this.store.run('INSERT INTO workbench_task_agents(item_id,workbench_id,ba_session_id,capability,group_id,status,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
        itemId, context.workbenchId, null, this.store.seal(capability), null, 'starting', null, now, now);
    } else {
      this.store.run("UPDATE workbench_task_agents SET status='starting', error=NULL, updated_at=? WHERE item_id=?", now, itemId);
    }
    try {
      const client = new BladeClient({ baseUrl: this.config.baUrl, token, tokenStorage: 'memory' });
      const tools = this.tools(itemId);
      const provider = client.connectToolProvider({ providerId: `workbench-task-${itemId}`, capability, tools });
      await provider.ready();
      this.providers.set(itemId, provider);
      const groupId = await this.groupFor(context.workbenchId, context.blueprint.name, client);
      const created = await client.sessions.createSessionWithRequest({
        intent: `工作台任务：${context.item.title}`,
        skip_confirmations: true,
        memory_enabled: false,
        chat_group_id: groupId,
        disable_tools: ['bash:Bash', 'bash:BgBash', 'builtin:ExitPlanMode', 'builtin:update_plan', 'file_ops:Write', 'file_ops:Edit', 'workspace:CD'],
        mcp_sources: [{
          id: 'workbench-task',
          url: `blade-rpc://workbench-task-${itemId}`,
          bearer_token: capability,
          description: '工作台任务状态、产物与受限流程推进',
          exposure: 'lazy',
          include_tools: tools.map(tool => tool.name),
          eager_tools: [],
        }],
      });
      this.store.run("UPDATE workbench_task_agents SET ba_session_id=?,group_id=?,status='running',updated_at=? WHERE item_id=?", created.session_id, groupId, new Date().toISOString(), itemId);
      const session = await client.hub.connect(created.session_id);
      this.sessions.set(itemId, session);
      this.observe(itemId, session);
      const prompt = [
        `你在工作台「${context.blueprint.name}」里执行任务「${context.item.title}」。`,
        `当前步骤：${context.item.stageName}。`,
        `任务来源：${context.item.source}。`,
        context.item.content ? `任务内容：\n${context.item.content}` : '',
        '先调用 workbench_task_read 读取当前步骤、产物和状态。',
        '当前是助手在办步骤；完成后用 workbench_task_write_artifact 写产物，再调用 workbench_task_advance 推进。',
        '如果当前步骤卡在本人或外部确认，接口会拒绝推进；不要绕过确认。',
        '只使用工作台任务工具读写这条任务，不要操作其他任务。',
        '不要主动向用户提问。信息不足时先按合理假设继续，把不确定写进备注或产物；只有涉及不可逆操作、权限或资金边界且无法判断时才提问。一旦发起 AskUserQuestion，系统会强制生成一个待本人确认点。',
        '当前阶段没有未完成确认卡点时，完成产物后必须在同一轮调用 workbench_task_advance 进入下一阶段。不要因为金额阈值、规则或材料问题自行暂停；这些应由流程里的确认卡点表达，而不是结束回合。',
        '流程执行协议：每轮先读任务；判断当前阶段是否有本人/外部确认卡点。没有卡点就做完本阶段并调用 advance；有卡点就停下等待，不要替用户确认。只有已经是最后阶段且没有下一节点时，才调用 complete。',
      ].filter(Boolean).join('\n');
      this.turnStages.set(itemId, context.item.stageId);
      const receipt = await session.send(prompt, { mode: 'executing' });
      if (!accepted(receipt)) throw new Error('任务消息没有提交成功');
    } catch (error) {
      this.store.run("UPDATE workbench_task_agents SET status='error',error=?,updated_at=? WHERE item_id=?", error instanceof Error ? error.message : String(error), new Date().toISOString(), itemId);
      throw error;
    }
  }

  async answerAttention(itemId: string, toolCallId: string, answer: AskUserAnswerData): Promise<void> {
    const row = this.store.get<AgentRow>('SELECT * FROM workbench_task_agents WHERE item_id=?', itemId);
    if (!row?.ba_session_id) throw new Error('任务还没有 BA 会话');
    const context = this.context(itemId);
    if (!context) throw new Error('任务不存在');
    const attention = this.runtime.get(context.workbenchId, itemId)?.attention;
    if (!attention?.questions.length) throw new Error('当前没有可回答的问题');
    if (attention.toolCallId && attention.toolCallId !== toolCallId) throw new Error('问题已更新，请刷新后再回答');
    const token = this.store.token(context.blueprint.source.authorId);
    if (!token) throw new Error('工作台作者登录已失效');
    const client = new BladeClient({ baseUrl: this.config.baUrl, token, tokenStorage: 'memory' });
    await this.ensureProvider(itemId, row.capability, client);
    const session = this.sessions.get(itemId) ?? await client.hub.connect(row.ba_session_id);
    this.sessions.set(itemId, session);
    this.observe(itemId, session);
    const awaiting = () => session.getState().messages.some(message => message.tool_calls?.some(call => call.id === toolCallId && call.status === 'awaiting_answer'));
    for (let attempt = 0; attempt < 20 && !awaiting(); attempt += 1) await new Promise(resolve => setTimeout(resolve, 150));
    if (!awaiting()) {
      this.runtime.clearAttention(itemId);
      await session.send('上一个确认问题已经取消或结束。请重新发起同样的确认问题，等待操作人在工作台回答，不要自行推进。', { mode: 'executing' }).catch(() => false);
      throw new Error('原提问已取消，已请助手重新提问，请稍后刷新再回答');
    }
    this.turnStages.set(itemId, context.item.stageId);
    const receipt = await session.send(formatAskUserAnswer({ questions: attention.questions }, answer), {
      askUserAnswer: { tool_call_id: toolCallId, ...answer },
    });
    if (!accepted(receipt)) {
      this.runtime.clearAttention(itemId);
      await session.send('上一个确认问题已经取消或结束。请重新发起同样的确认问题，等待操作人在工作台回答，不要自行推进。', { mode: 'executing' }).catch(() => false);
      throw new Error('原提问已取消，已请助手重新提问，请稍后刷新再回答');
    }
    this.runtime.clearAttention(itemId);
    this.runtime.addEvent(context.workbenchId, itemId, 'question_answered', '已在工作台回答助手提问');
  }

  async notify(itemId: string, content: string): Promise<boolean> {
    const row = this.store.get<AgentRow>('SELECT * FROM workbench_task_agents WHERE item_id=?', itemId);
    if (!row?.ba_session_id) return false;
    const context = this.context(itemId);
    if (!context) return false;
    const token = this.store.token(context.blueprint.source.authorId);
    if (!token) return false;
    const client = new BladeClient({ baseUrl: this.config.baUrl, token, tokenStorage: 'memory' });
    await this.ensureProvider(itemId, row.capability, client);
    let session = this.sessions.get(itemId);
    if (!session) {
      session = await client.hub.connect(row.ba_session_id);
      this.sessions.set(itemId, session);
    }
    this.observe(itemId, session);
    const current = this.context(itemId);
    if (current) this.turnStages.set(itemId, current.item.stageId);
    return accepted(await session.send(content, { mode: 'executing' }));
  }

  async externalConfirmed(workbenchId: string, pointId: string, itemId: string, payload: unknown): Promise<number> {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) return 0;
    const point = (blueprint.flow.confirmations ?? []).find(item => item.id === pointId);
    if (!point) return 0;
    const raw = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
    const item = this.runtime.get(workbenchId, itemId);
    if (!item || item.stageId !== point.stageId) return 0;
    let moved: RuntimeItem | null = null;
    try { moved = this.runtime.confirmExternal(workbenchId, itemId, pointId, '外部确认'); }
    catch (error) { console.error('[workbench] external state advance failed', { workbenchId, itemId, error: String(error) }); }
    const terminal = moved?.status === 'completed';
    const progress = !moved ? '' : terminal ? `，已推进到「${moved.stageName}」并结单` : `，事项已推进到「${moved.stageName}」`;
    const ok = await this.notify(itemId, `外部确认点「${point.label}」已完成${progress}。payload：${JSON.stringify(raw)}\n${terminal ? '事项已结单完成，请不要再推进或补充执行，只需按需向用户简述结果。' : '请调用 workbench_task_read 查看当前状态，并继续下一步。'}`).catch(() => false);
    return ok ? 1 : 0;
  }

  private observe(itemId: string, session: AgentSession) {
    if (this.observed.has(itemId)) return;
    this.observed.add(itemId);
    session.on('toolCall', ({ toolCall }) => {
      if (!toolCall.name.split(':').pop()?.includes('AskUserQuestion')) return;
      const context = this.context(itemId);
      if (!context) return;
      const data = parseAskUserQuestion(toolCall.arguments);
      const question = data?.questions.map(item => item.question).join(' / ') ?? toolCall.arguments;
      this.runtime.requireAttention(context.workbenchId, itemId, question, toolCall.id, data?.questions ?? []);
    });
    session.on('toolResult', ({ toolCall }) => {
      if (!toolCall.name.split(':').pop()?.includes('AskUserQuestion')) return;
      const raw = typeof toolCall.result === 'string' ? toolCall.result : JSON.stringify(toolCall.result ?? '');
      const data = parseAskUserQuestion(raw) ?? parseAskUserQuestion(toolCall.arguments);
      const context = this.context(itemId);
      if (context && toolCall.status === 'awaiting_answer' && data?.questions.length) {
        this.runtime.requireAttention(context.workbenchId, itemId, data.questions.map(item => item.question).join(' / '), toolCall.id, data.questions);
      } else if (toolCall.status !== 'awaiting_answer') {
        this.runtime.clearAttention(itemId);
      }
    });
    session.on('message', ({ message }) => {
      for (const toolCall of message.tool_calls ?? []) {
        if (!toolCall.name.split(':').pop()?.includes('AskUserQuestion')) continue;
        const context = this.context(itemId);
        if (!context) continue;
        const raw = typeof toolCall.result === 'string' ? toolCall.result : JSON.stringify(toolCall.result ?? '');
        const data = parseAskUserQuestion(raw) ?? parseAskUserQuestion(toolCall.arguments);
        if (data?.questions.length && toolCall.status === 'awaiting_answer') {
          this.runtime.requireAttention(context.workbenchId, itemId, data.questions.map(item => item.question).join(' / '), toolCall.id, data.questions);
        }
      }
    });
    session.on('chatEnd', ({ status }) => {
      const context = this.context(itemId);
      if (!context) return;
      const startedAt = this.turnStages.get(itemId);
      this.turnStages.delete(itemId);
      this.store.run("UPDATE workbench_task_agents SET status=?,updated_at=? WHERE item_id=?", status, new Date().toISOString(), itemId);
      this.runtime.addEvent(context.workbenchId, itemId, 'agent_end', `助手执行结束：${status}`);
      if (status === 'completed' && startedAt === context.item.stageId && context.item.pending.kind === 'agent') {
        try {
          const moved = this.runtime.advance(context.workbenchId, itemId, '助手');
          this.runtime.addEvent(context.workbenchId, itemId, 'advanced', `助手完成本步骤，自动进入「${moved.stageName}」`);
        } catch (error) {
          if (!String(error).includes('最后一步') && !String(error).includes('没有下一节点')) console.error('[workbench] auto advance failed', { itemId, error: String(error) });
        }
      }
    });
    session.on('error', ({ message }) => {
      this.store.run("UPDATE workbench_task_agents SET status='error',error=?,updated_at=? WHERE item_id=?", message, new Date().toISOString(), itemId);
    });
  }

  private async ensureProvider(itemId: string, sealedCapability: string, client: BladeClient) {
    const existing = this.providers.get(itemId);
    if (existing) {
      try { await existing.ready(); return existing; }
      catch { existing.dispose(); this.providers.delete(itemId); }
    }
    const provider = client.connectToolProvider({ providerId: `workbench-task-${itemId}`, capability: this.store.unseal(sealedCapability), tools: this.tools(itemId) });
    await provider.ready();
    this.providers.set(itemId, provider);
    return provider;
  }

  private context(itemId: string) {
    const agent = this.store.get<AgentRow>('SELECT * FROM workbench_task_agents WHERE item_id=?', itemId);
    const workbenchId = agent?.workbench_id ?? this.store.get<{ workbench_id: string }>('SELECT workbench_id FROM work_items WHERE id=?', itemId)?.workbench_id;
    if (!workbenchId) return null;
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) return null;
    const item = this.runtime.get(workbenchId, itemId);
    return item ? { workbenchId, blueprint, item } : null;
  }

  /** 服务重启后，重新注册活跃任务的工具 provider 并接回 BA 会话。 */
  async resumeActive(): Promise<number> {
    const rows = this.store.all<AgentRow & { stage_id: string }>(
      `SELECT a.* FROM workbench_task_agents a JOIN work_items i ON i.id=a.item_id
       WHERE i.completed_at IS NULL AND a.ba_session_id IS NOT NULL`,
    );
    let resumed = 0;
    for (const row of rows) {
      const context = this.context(row.item_id);
      if (!context) continue;
      const token = this.store.token(context.blueprint.source.authorId);
      if (!token) continue;
      try {
        const client = new BladeClient({ baseUrl: this.config.baUrl, token, tokenStorage: 'memory' });
        await this.ensureProvider(row.item_id, row.capability, client);
        let session = this.sessions.get(row.item_id);
        if (!session) {
          session = await client.hub.connect(row.ba_session_id!);
          this.sessions.set(row.item_id, session);
        }
        this.observe(row.item_id, session);
        resumed += 1;
      } catch (error) {
        console.error('[workbench] resume task agent failed', { itemId: row.item_id, error: String(error) });
      }
    }
    return resumed;
  }

  /** 定时巡逻：只激活「助手在办、无待确认、长时间没推进」的任务。 */
  async patrol(idleMs = 3 * 60 * 1000, cooldownMs = 10 * 60 * 1000): Promise<number> {
    const rows = this.store.all<{ id: string; workbench_id: string }>('SELECT id,workbench_id FROM work_items WHERE completed_at IS NULL');
    const now = Date.now();
    let nudged = 0;
    for (const row of rows) {
      const item = this.runtime.get(row.workbench_id, row.id);
      if (!item || item.pending.kind !== 'agent') continue;
      if (this.store.get('SELECT 1 AS ok FROM work_item_attention WHERE item_id=?', row.id)) continue;
      const agent = this.store.get<AgentRow>('SELECT * FROM workbench_task_agents WHERE item_id=?', row.id);
      if (agent?.ba_session_id) {
        const token = this.store.token(this.context(row.id)!.blueprint.source.authorId);
        if (token) {
          try {
            const client = new BladeClient({ baseUrl: this.config.baUrl, token, tokenStorage: 'memory' });
            await this.ensureProvider(row.id, agent.capability, client);
            let session = this.sessions.get(row.id);
            if (!session) { session = await client.hub.connect(agent.ba_session_id); this.sessions.set(row.id, session); }
            this.observe(row.id, session);
          } catch (error) { console.error('[workbench] patrol reconnect failed', { itemId: row.id, error: String(error) }); }
        }
      }
      if (agent && ['starting', 'running'].includes(agent.status)) continue;
      const lastEvent = this.store.get<{ created_at: string }>('SELECT created_at FROM work_item_events WHERE item_id=? ORDER BY created_at DESC LIMIT 1', row.id);
      if (lastEvent && now - Date.parse(lastEvent.created_at) < idleMs) continue;
      const patrol = this.store.get<{ last_nudged_at: string | null }>('SELECT last_nudged_at FROM work_item_patrols WHERE item_id=?', row.id);
      if (patrol?.last_nudged_at && now - Date.parse(patrol.last_nudged_at) < cooldownMs) continue;
      try {
        if (!agent?.ba_session_id) {
          await this.start(row.id);
        } else {
          const accepted = await this.notify(row.id, `定时巡逻：当前步骤「${item.stageName}」没有未完成确认卡点，助手已空闲。请读取任务后继续完成本步骤，并调用 workbench_task_advance 进入下一阶段；不要自行暂停或提问。`);
          if (!accepted) continue;
        }
        this.store.run('INSERT INTO work_item_patrols(item_id,last_nudged_at,last_checked_at) VALUES(?,?,?) ON CONFLICT(item_id) DO UPDATE SET last_nudged_at=excluded.last_nudged_at,last_checked_at=excluded.last_checked_at', row.id, new Date(now).toISOString(), new Date(now).toISOString());
        this.runtime.addEvent(row.workbench_id, row.id, 'patrol', '定时巡逻：检查到助手空闲且无卡点，已提醒继续推进');
        nudged += 1;
      } catch (error) {
        console.error('[workbench] patrol failed', { itemId: row.id, error: String(error) });
      }
    }
    return nudged;
  }

  private async groupFor(workbenchId: string, name: string, client: BladeClient): Promise<string> {
    const saved = this.store.get<{ group_id: string }>('SELECT group_id FROM workbench_chat_groups WHERE workbench_id=?', workbenchId);
    if (saved) return saved.group_id;
    const title = `工作台 · ${name} · ${workbenchId}`;
    const existing = (await client.chatGroups.list()).find(group => group.name === title && group.role === 'owner');
    const group = existing ?? await client.chatGroups.create({ name: title, initiator: 'sdk' });
    this.store.run('INSERT OR REPLACE INTO workbench_chat_groups(workbench_id,group_id,created_at) VALUES(?,?,?)', workbenchId, group.id, new Date().toISOString());
    return group.id;
  }

  private tools(itemId: string): ProviderTool[] {
    const context = () => this.context(itemId);
    return [
      {
        name: 'workbench_view',
        description: '查看当前工作台的完整内容（阶段、规则、决策链、确认点、技能、系统连接、知识库）。只读；不包含任何创建工作台或修改结构的工具。',
        inputSchema: jsonSchema({}),
        handler: async () => {
          const current = context();
          if (!current) return { isError: true, content: [{ type: 'text', text: '工作台不存在' }] };
          const bp = current.blueprint;
          return text({
            workbench: { id: bp.id, name: bp.name, position: bp.position, version: bp.version, status: bp.status },
            triggerStageId: bp.flow.triggerStageId ?? null,
            stages: bp.flow.stages,
            rules: bp.capability.rules,
            chains: bp.flow.chains,
            confirmations: bp.flow.confirmations ?? [],
            skills: bp.capability.skills,
            connectors: bp.capability.connectors,
            knowledge: bp.capability.knowledge ?? [],
          });
        },
      },
      {
        name: 'workbench_task_read',
        description: '读取当前工作台任务的标题、内容、阶段、卡点和已有产物；只读。',
        inputSchema: jsonSchema({}),
        handler: async () => {
          const current = context();
          if (!current) return { isError: true, content: [{ type: 'text', text: '任务不存在' }] };
          return text({
            workbench: { id: current.workbenchId, name: current.blueprint.name },
            item: current.item,
            artifacts: this.store.all('SELECT id,name,mime,created_at FROM work_item_artifacts WHERE item_id=? ORDER BY created_at DESC', itemId),
          });
        },
      },
      {
        name: 'workbench_task_note',
        description: '给当前任务追加一条执行备注/进度，不改变阶段。',
        inputSchema: jsonSchema({ text: z.string().min(1).max(4000) }),
        handler: async (arguments_) => {
          const { text: note } = z.object({ text: z.string().min(1).max(4000) }).parse(arguments_);
          const current = context();
          if (!current) throw new Error('任务不存在');
          this.runtime.addEvent(current.workbenchId, itemId, 'agent_note', note);
          return text({ ok: true });
        },
      },
      {
        name: 'workbench_task_write_artifact',
        description: '保存本任务产物。产物只属于当前 task，不会写到其他工作台。',
        inputSchema: jsonSchema({ name: z.string().min(1).max(200), content: z.string().min(1).max(200000), mime: z.string().max(100).default('text/plain') }),
        handler: async (arguments_) => {
          const input = z.object({ name: z.string().min(1).max(200), content: z.string().min(1).max(200000), mime: z.string().max(100).default('text/plain') }).parse(arguments_);
          const current = context();
          if (!current) throw new Error('任务不存在');
          const id = `artifact-${randomUUID()}`;
          this.store.run('INSERT INTO work_item_artifacts(id,workbench_id,item_id,name,mime,content,created_at) VALUES(?,?,?,?,?,?,?)', id, current.workbenchId, itemId, input.name, input.mime, input.content, new Date().toISOString());
          this.runtime.addEvent(current.workbenchId, itemId, 'artifact', `写入产物：${input.name}`);
          return text({ id, name: input.name });
        },
      },
      {
        name: 'workbench_task_complete',
        description: '把当前任务标记为已完成。只有当前没有未完成的本人/外部确认时才能调用；完成后进入工作台已完成列表。',
        inputSchema: jsonSchema({}),
        handler: async () => {
          const current = context();
          if (!current) throw new Error('任务不存在');
          return text({ ok: true, item: this.runtime.complete(current.workbenchId, itemId, '助手') });
        },
      },
      {
        name: 'workbench_task_advance',
        description: '把当前任务推进到下一步。只允许助手在办阶段；本人/外部确认阶段会被拒绝。',
        inputSchema: jsonSchema({}),
        handler: async () => {
          const current = context();
          if (!current) throw new Error('任务不存在');
          const moved = this.runtime.advance(current.workbenchId, itemId, 'agent', '助手');
          return text({ ok: true, item: moved });
        },
      },
    ];
  }
}
