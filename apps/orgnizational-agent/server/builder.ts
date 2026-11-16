import { BladeApiError, BladeClient, formatAskUserAnswer, getTextContent, parseAskUserQuestion, type AgentSession, type AskUserAnswerData, type ToolProvider } from '@blade-hq/agent-client';
import { randomBytes } from 'node:crypto';
import type { Config } from './config.js';
import type { Store } from './store.js';
import type { BlueprintRepo } from './blueprints.js';
import type { BlueprintSummary } from '../shared/summary.js';
import { createBuilderTools } from './builder-tools.js';
import type { OrgDirectory } from './org.js';
import type { WorkbenchIntegrations } from './integrations.js';
import type { SkillsDirectory } from './skills.js';
import type { KnowledgeDirectory } from './knowledge.js';
import type { ConnectorsDirectory } from './connectors.js';
import { accepted } from './delivery.js';

const SOURCE_ID = 'organizational-builder';

interface BuilderRow {
  workbench_id: string;
  ba_session_id: string | null;
  capability: string;
}

export interface ResearchPart {
  status: 'ready' | 'error';
  total: number;
  items: { id: string; name: string; meta?: string }[];
  error?: string;
}

export interface BuilderResearch {
  workbenchId: string;
  updatedAt: string;
  skills: ResearchPart;
  connectors: ResearchPart;
  knowledge: ResearchPart;
}

interface Runtime {
  client: BladeClient;
  provider: ToolProvider;
  session: AgentSession;
  capability: string;
}

export interface BuilderMessage {
  id: number;
  role: string;
  content: string;
  data: { tools?: { name: string; status?: string }[] } | null;
  createdAt: string;
}

/**
 * 工作台搭建会话。
 *
 * 每个工作台一个 BA 会话，工具通过 blade-rpc 挂进会话；模型改的是数据库里的
 * 同一条蓝图，前端轮询消息与蓝图就能看到实时变化。服务重启后用同一
 * capability 重新注册工具并连回原会话。
 */
export class BuilderService {
  private readonly runtimes = new Map<string, Runtime>();
  private readonly starting = new Map<string, Promise<Runtime>>();
  private readonly snapshots = new Map<string, Promise<void>>();

  constructor(private readonly config: Config, private readonly store: Store, private readonly blueprints: BlueprintRepo, private readonly org: OrgDirectory, private readonly integrations: WorkbenchIntegrations, private readonly skills: SkillsDirectory, private readonly knowledge: KnowledgeDirectory, private readonly connectors: ConnectorsDirectory) {
    this.store.db.exec(`CREATE TABLE IF NOT EXISTS builder_research(
      workbench_id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
  }

  /** 先研究 BA 里真实可用的技能/连接器/知识库，结果同时写给右侧工作区。 */
  async research(workbenchId: string, memberId: string): Promise<BuilderResearch> {
    const [skillsResult, connectorsResult, knowledgeResult] = await Promise.allSettled([
      this.skills.list(memberId),
      this.connectors.list(memberId),
      this.knowledge.list(memberId),
    ]);
    const part = <T>(result: PromiseSettledResult<T>, items: (value: T) => ResearchPart['items']): ResearchPart => {
      if (result.status === 'rejected') return { status: 'error', total: 0, items: [], error: result.reason instanceof Error ? result.reason.message : String(result.reason) };
      const rows = items(result.value);
      return { status: 'ready', total: rows.length, items: rows };
    };
    const state: BuilderResearch = {
      workbenchId,
      updatedAt: new Date().toISOString(),
      skills: part(skillsResult, value => value.skills.slice(0, 40).map(skill => ({ id: skill.id, name: skill.name, meta: skill.source }))),
      connectors: part(connectorsResult, value => value.connectors.map(connector => ({ id: connector.id, name: connector.name, meta: connector.status === 'connected' ? '已连通' : '待连接' }))),
      knowledge: part(knowledgeResult, value => value.knowledgeBases.map(item => ({ id: item.id, name: item.name, meta: `${item.documents} 份文档` }))),
    };
    this.store.run(`INSERT INTO builder_research(workbench_id,data,updated_at) VALUES(?,?,?)
      ON CONFLICT(workbench_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at`, workbenchId, JSON.stringify(state), state.updatedAt);
    return state;
  }

  researchState(workbenchId: string): BuilderResearch | null {
    const row = this.store.get<{ data: string }>('SELECT data FROM builder_research WHERE workbench_id=?', workbenchId);
    return row ? JSON.parse(row.data) as BuilderResearch : null;
  }

  createDraft(memberId: string): BlueprintSummary {
    const draft = this.blueprints.createDraft({ name: '新工作台', author: memberId });
    this.integrations.rotate(draft.id);
    return draft;
  }

  async start(workbenchId: string, memberId: string) {
    const runtime = await this.ensure(workbenchId, memberId);
    await this.snapshot(workbenchId, runtime);
    return { sessionId: runtime.session.sessionId, running: this.running(runtime.session) };
  }

  async answer(workbenchId: string, memberId: string, toolCallId: string, answer: AskUserAnswerData) {
    const runtime = await this.ensure(workbenchId, memberId);
    const state = runtime.session.getState();
    const tool = state.messages.flatMap(message => message.tool_calls ?? []).find(call => call.id === toolCallId);
    if (!tool) throw new Error('这个提问已经失效');
    if (state.askAnswers[toolCallId]) return { ok: true };
    if (tool.status !== 'awaiting_answer') throw new Error('这个问题已经结束');
    const raw = typeof tool.result === 'string' ? tool.result : tool.result == null ? null : JSON.stringify(tool.result);
    const parsed = parseAskUserQuestion(raw) ?? parseAskUserQuestion(tool.arguments);
    if (!parsed) throw new Error('无法读取问题内容');
    const receipt = await runtime.session.send(formatAskUserAnswer(parsed, answer), {
      askUserAnswer: { tool_call_id: toolCallId, ...answer },
    });
    if (!accepted(receipt)) throw new Error('回答没有提交成功，请重试');
    await this.snapshot(workbenchId, runtime);
    return { ok: true };
  }

  async messages(workbenchId: string, memberId: string) {
    const runtime = await this.ensure(workbenchId, memberId);
    await this.snapshot(workbenchId, runtime);
    const rows = this.store.all<{ id: number; role: string; content: string; data: string | null; created_at: string }>(
      'SELECT id,role,content,data,created_at FROM builder_messages WHERE workbench_id=? ORDER BY id',
      workbenchId,
    );
    return {
      running: this.running(runtime.session),
      messages: rows.map(row => ({
        id: row.id,
        role: row.role,
        content: row.content,
        data: row.data ? JSON.parse(row.data) : null,
        createdAt: row.created_at,
      })) as BuilderMessage[],
    };
  }

  async send(workbenchId: string, memberId: string, content: string) {
    const runtime = await this.ensure(workbenchId, memberId);
    if (this.running(runtime.session)) throw new Error('助手还在回复，稍等一下再发。');
    const receipt = await runtime.session.send(content);
    if (!accepted(receipt)) throw new Error('消息没有发出去，请重试。');
    await this.snapshot(workbenchId, runtime);
    return { ok: true };
  }

  async publish(workbenchId: string) {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    return this.blueprints.publish(workbenchId, blueprint);
  }

  private running(session: AgentSession) {
    const state = session.getState();
    return state.isStreaming || state.status === 'running';
  }

  private async ensure(workbenchId: string, memberId: string): Promise<Runtime> {
    const cached = this.runtimes.get(workbenchId);
    if (cached) return cached;
    const pending = this.starting.get(workbenchId);
    if (pending) return pending;

    const work = this.open(workbenchId, memberId).finally(() => this.starting.delete(workbenchId));
    this.starting.set(workbenchId, work);
    return work;
  }

  private async open(workbenchId: string, memberId: string): Promise<Runtime> {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');

    let row = this.store.get<BuilderRow>('SELECT workbench_id,ba_session_id,capability FROM builder_sessions WHERE workbench_id=?', workbenchId);
    let capability: string;
    if (row) {
      capability = this.store.unseal(row.capability);
    } else {
      capability = randomBytes(32).toString('base64url');
      const now = new Date().toISOString();
      this.store.run('INSERT INTO builder_sessions(workbench_id,ba_session_id,capability,created_at,updated_at) VALUES(?,?,?,?,?)',
        workbenchId, null, this.store.seal(capability), now, now);
      row = { workbench_id: workbenchId, ba_session_id: null, capability: this.store.seal(capability) };
    }

    const client = new BladeClient({ baseUrl: this.config.baUrl, token: this.store.token(memberId), tokenStorage: 'memory' });
    try {
      await client.auth.getMe();
    } catch (error) {
      if (error instanceof BladeApiError) {
        if (error.status === 401 || error.status === 403) throw new Error('Blade 登录已过期，请退出后重新登录再试');
        if (error.status === 502 || error.status === 503 || error.status === 504) throw new Error(`BA 网关暂时不可用（${error.status}），请确认 agent.ba.test 已启动后重试`);
        throw new Error(`无法连接 BA（${error.status}），请稍后重试`);
      }
      throw new Error('无法连接 BA，请检查 agent.ba.test 是否可用');
    }

    const canPublish = Boolean(blueprint?.source.authorId === memberId);
    const tools = createBuilderTools(workbenchId, this.blueprints, this.store, { org: this.org, memberId, skills: this.skills, knowledge: this.knowledge, connectors: this.connectors, research: () => this.research(workbenchId, memberId), researchReady: () => Boolean(this.researchState(workbenchId)), canPublish });
    const provider = client.connectToolProvider({ providerId: workbenchId, capability, tools });
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await provider.ready();
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < 3) {
          await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
          provider.reconnect();
        }
      }
    }
    if (lastError) {
      provider.dispose();
      console.error('[builder] 工具通道连接失败', { workbenchId, memberId, error: String(lastError) });
      throw new Error('Blade 工具通道暂时连不上，请稍后重试；如果一直失败，退出重新登录。');
    }

    let baSessionId = row.ba_session_id;
    if (!baSessionId) {
      const created = await client.sessions.createSessionWithRequest({
        intent: [
          '你在组织智能体里搭建岗位工作台。',
          '外部数据来源统一通过固定「发起任务」Webhook 进入；如果第一步就是接收外部数据，用 workbench_set_trigger_stage 把系统固定入口关联到该步骤，不要为发起动作新增阶段或连接器。Webhook URL/token 不会提供给你，也不需要你读取或调用。工作方法：先调用 workbench_research 研究 BA 里真实可用的技能、连接器、知识库（右侧工作区会显示研究结果），再调用 workbench_read 读取当前蓝图、组织成员，以及 BA 里真实可用的技能/知识库/连接器（resources）。再按用户描述逐项操作：事项类型用 add/update/remove_item_type，阶段用 add/update/remove_stage，决策链用 add/update/remove_chain 和节点工具，不要一次提交整份 stages/chains/itemTypes 大数组。workbench_update 只用于小块字段；每次改完用 workbench_read 查询整体数据确认。页面不属于搭建会话，不要生成页面清单。标题用 workbench_set_title；开始搭建或用户描述清楚后，先给工作台取一个明确的业务名称（不要停留在「新工作台」或时间编号），再写结构。成员用 workbench_set_members，技能分两级：用 workbench_set_skills 写工作台级技能；每个 stage 的 skills 数组写这个步骤绑定的技能 id，也可以用 workbench_set_step_skills（绑定后成为步骤级）。规则用 workbench_set_rules，知识库用 workbench_set_knowledge，连接器用 workbench_set_connectors；skill/knowledge/connector 的 id 必须来自 resources，不要自造。产出工作台结构时同时更新这些数据，保证成员/技能/知识/系统页和右侧预览立即联动。改完调用 workbench_validate，按返回的问题修到通过。',
          '内外判别（先做这一步）：members 名单里的人、本工作台成员、能被工作台直接指派或登录看到的人 = 内部；客户、供应商、合作方、外部团队、外部审批人，以及用户点名但不在 members 名单里的人 = 外部。',
          '内部的人写进 stages；需要他拍板时用 human.gate 引用 rule；下发人用 set_assignees。',
          '外部的人/部门/环节不要写成 stage.human，也不要给外部人单独建“内部阶段”；写进 flow.chains，节点 kind 用 person/role/step，对应阶段用 counterparty 指向它，need=approved 表示审批/验收，need=contacted 表示只需接触或回复。',
          '阶段名用我们的动作（提交、等待、跟踪、催办、发布、归档），不要用外部人的名字命名阶段；外部等待体现在 counterparty 和决策链里。',
          '一个阶段最多一个卡点：内部人拍板写 human.gate，等外部写 counterparty。先内部确认再外部审批时拆成两个阶段，不要在同一阶段同时挂 human 和 counterparty。',
          '用户点名的每个外部审批/测试/验收动作，必须在某个阶段的 counterparty 里被引用，不能只在 chains 里放一个孤立节点。',
          '只有外部卡点、没有内部人审的流程是合法的，不要为了通过校验硬加一个假的内部人审。',
          '事项来源只能引用已有连接器 id；没有接入系统就留空，不要写“人工提报”“对话收集”这类不存在的系统。',
          '如果已有草稿把外部人写成了 human.gate 或内部阶段，先改成决策链 + counterparty，再校验。',
          '流程和决策链完全由用户的业务描述决定，不要套用固定模板，也不要编造组织里不存在的连接器或成员。',
          '信息不足时优先按合理假设直接生成，并在回复里用一句话说明你补了什么；确实需要用户拍板时才使用 AskUserQuestion，一次最多两个问题、每个 2-4 个业务选项。不要使用 Bash、文件读写或计划模式。',
          '所有面向用户的文字都用中文（包括调用工具前的一句话），业务语言，先给结论再给一句依据。',
          '创建人必须保留在成员列表里，不能移出自己。只有用户明确确认发布时才调用 workbench_publish。',
        ].join('\n'),
        skip_confirmations: true,
        memory_enabled: false,
        disable_tools: ['bash:Bash', 'bash:BgBash', 'builtin:ExitPlanMode', 'builtin:update_plan', 'file_ops:Write', 'file_ops:Edit', 'workspace:CD'],
        mcp_sources: [{
          id: SOURCE_ID,
          url: `blade-rpc://${workbenchId}`,
          bearer_token: capability,
          description: '工作台蓝图读写、校验与发布',
          exposure: 'eager',
          include_tools: tools.map(tool => tool.name),
          eager_tools: tools.map(tool => tool.name),
        }],
      });
      baSessionId = created.session_id;
      this.store.run('UPDATE builder_sessions SET ba_session_id=?, updated_at=? WHERE workbench_id=?', baSessionId, new Date().toISOString(), workbenchId);
    }

    const session = await client.hub.connect(baSessionId);
    const runtime: Runtime = { client, provider, session, capability };
    const refresh = () => { void this.snapshot(workbenchId, runtime); };
    session.on('message', refresh);
    session.on('toolResult', refresh);
    session.on('chatEnd', refresh);
    session.on('error', refresh);
    this.runtimes.set(workbenchId, runtime);
    return runtime;
  }

  private snapshot(workbenchId: string, runtime: Runtime): Promise<void> {
    const previous = this.snapshots.get(workbenchId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => {
      const state = runtime.session.getState();
      // 刚重连时历史还没 bootstrap，空数组不能覆盖已有消息。
      if (!state.messages.length) return;
      const seen = new Set<string>();
      const rows = state.messages
        .filter(message => message.role === 'user' || message.role === 'assistant')
        .filter(message => {
          const key = message.entry_id || message.render_id || message.client_request_id;
          if (!key) return true;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .map(message => {
          const tools = (message.tool_calls ?? []).map(tool => ({ name: tool.name, status: tool.status }));
          let question: unknown = null;
          for (const tool of message.tool_calls ?? []) {
            if (tool.name.split(':').pop() !== 'AskUserQuestion') continue;
            const raw = typeof tool.result === 'string' ? tool.result : tool.result == null ? null : JSON.stringify(tool.result);
            const parsed = parseAskUserQuestion(raw) ?? parseAskUserQuestion(tool.arguments);
            if (!parsed) continue;
            const answer = state.askAnswers[tool.id];
            question = {
              toolCallId: tool.id,
              data: parsed,
              status: answer ? 'answered' : tool.status === 'awaiting_answer' ? 'waiting' : 'closed',
              answer: answer ?? null,
            };
            break;
          }
          return {
            role: message.role,
            content: getTextContent(message.content),
            data: tools.length || question ? JSON.stringify({ tools, question }) : null,
          };
        })
        .filter(message => message.content || message.data);
      // BA 偶尔会把同一条用户消息回放两份（entry id 不同）；相邻同文只留一条。
      const unique = rows.filter((message, index) => {
        const previous = rows[index - 1];
        return !(message.role === 'user' && previous?.role === 'user' && message.content === previous.content && !message.data && !previous.data);
      });
      const now = new Date().toISOString();
      this.store.transaction(() => {
        this.store.run('DELETE FROM builder_messages WHERE workbench_id=?', workbenchId);
        for (const message of unique) {
          this.store.run('INSERT INTO builder_messages(workbench_id,role,content,data,created_at) VALUES(?,?,?,?,?)',
            workbenchId, message.role, message.content, message.data, now);
        }
      });
    }).finally(() => this.snapshots.delete(workbenchId));
    this.snapshots.set(workbenchId, next);
    return next;
  }
}
