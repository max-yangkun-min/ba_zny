export type PageKind =
  | 'kanban'
  | 'table'
  | 'calendar'
  | 'dashboard'
  | 'document'
  | 'matrix'
  | 'list'
  | 'chat'
  | 'gantt';

export interface FieldDef {
  key: string;
  label: string;
  type: 'text' | 'number' | 'currency' | 'date' | 'enum' | 'ref';
  required?: boolean;
  options?: string[];
  filledBy: 'agent' | 'human' | 'connector';
}

export interface ItemType {
  id: string;
  name: string;
  fields: FieldDef[];
  /** Connector ids. A blueprint may only reference connectors the org already has. */
  sources: string[];
  dedupeKeys: string[];
  entryStageId: string;
}

export type RuleWhen =
  | { kind: 'amount_gte'; field: string; value: number }
  | { kind: 'first_external_reply' }
  | { kind: 'abandon' }
  | { kind: 'stage'; stageId: string }
  | { kind: 'confidence_lt'; value: number };

export interface HandoffRule {
  id: string;
  label: string;
  when: RuleWhen;
  action: 'approve' | 'decide' | 'provide_info';
  approver: 'owner' | 'manager' | 'role';
  /** Why this must be decided by a person. Shown in the drawer. */
  why: string;
  /** The line above the action buttons. */
  ask: string;
}

export interface SkillRef {
  id: string;
  name: string;
  source: 'skill_library' | 'generated' | 'builtin';
}

export interface KnowledgeRef {
  id: string;
  name: string;
  description?: string;
  documents?: number;
}

export interface ConnectorRef {
  id: string;
  name: string;
  status: 'connected' | 'pending';
  how: string;
}

export interface PageSpec {
  id: string;
  title: string;
  kind: PageKind;
  tag?: string;
  mine?: boolean;
  source?: string;
  stageIds?: string[];
}

export interface Stage {
  id: string;
  name: string;
  order: number;
  board: 'pipeline' | 'renewal';
  /** What the assistant does inside this stage. */
  agent: { actions: string[]; doneWhen: string };
  /** Where a person must decide before the item may leave this stage. */
  human?: { gate: string; actions?: string[] };
  /** 这个步骤绑定的技能 id；技能本身在工作台 capability.skills 里。 */
  skills?: string[];
  /** Which counterparty node blocks this stage. */
  counterparty?: { chainId: string; nodeId: string; need: 'contacted' | 'approved' };
  exitTo?: string;
  pages?: string[];
}

export interface DecisionNode {
  id: string;
  /** A node is intentionally broad: a person, a department role, or a step. */
  kind: 'person' | 'role' | 'step';
  actor: string;
  role: string;
  influence: 'user' | 'budget' | 'decision' | 'blocker';
  requiredFor?: string[];
  nextAction?: string;
}

export interface DecisionChain {
  id: string;
  name: string;
  nodes: DecisionNode[];
}

/** 流程里的确认点。每个 step 的 human/counterparty 对应一个确认点。 */
export interface ConfirmationPoint {
  id: string;
  stageId: string;
  kind: 'self' | 'external';
  label: string;
  description: string;
  actor: string;
  role: string;
  ruleId?: string;
  chainId?: string;
  nodeId?: string;
  need?: 'contacted' | 'approved';
}

export interface ProbabilityModel {
  base: number;
  factors: { label: string; value: number }[];
}

export interface Blueprint {
  id: string;
  name: string;
  /** 工作台标题；与 name 同步，供对话/标题编辑使用。 */
  title?: string;
  position: string;
  version: number;
  status: 'draft' | 'trial' | 'published' | 'retired';
  /** 已发布之后又改过，但还没再次发布。 */
  draftChanges?: boolean;
  /** private 仅创建者可用；organization 发布后可见。 */
  visibility?: 'private' | 'team' | 'organization';
  memberCount: number;
  source: {
    conversationId: string;
    authorId: string;
    description: string;
    confirmedAt?: string;
  };
  capability: {
    itemTypes: ItemType[];
    rules: HandoffRule[];
    skills: SkillRef[];
    connectors: ConnectorRef[];
    knowledge?: KnowledgeRef[];
    pages: PageSpec[];
  };
  flow: {
    stages: Stage[];
    chains: DecisionChain[];
    confirmations?: ConfirmationPoint[];
    /** 固定「发起任务」Webhook 关联的入口步骤。 */
    triggerStageId?: string;
  };
  probability?: ProbabilityModel;
  /** 谁拿到这份工作台；memberId 来自 BA 用户在本系统的成员记录。 */
  assignees?: { memberId: string; role: string }[];
  createdAt: string;
}

/**
 * 从阶段自动推导确认点：human = 自己确认，counterparty = 他人确认。
 * 确认点 id 稳定绑定到阶段，所以步骤和决策链节点不会被“悬空 webhook”引用。
 */
export function deriveConfirmations(blueprint: Blueprint): ConfirmationPoint[] {
  const chains = new Map(blueprint.flow.chains.map(chain => [chain.id, chain]));
  const points: ConfirmationPoint[] = [];
  for (const stage of [...blueprint.flow.stages].sort((a, b) => a.order - b.order)) {
    if (stage.human) {
      points.push({
        id: `cf-${stage.id}-self`,
        stageId: stage.id,
        kind: 'self',
        label: `自己确认 · ${stage.name}`,
        description: blueprint.capability.rules.find(rule => rule.id === stage.human!.gate)?.ask ?? stage.human.actions?.join('，') ?? '确认后进入下一步',
        actor: '我（工作台用户）',
        role: '工作台用户',
        ruleId: stage.human.gate,
      });
    }
    if (stage.counterparty) {
      const chain = chains.get(stage.counterparty.chainId);
      const node = chain?.nodes.find(item => item.id === stage.counterparty!.nodeId);
      points.push({
        id: `cf-${stage.id}-external`,
        stageId: stage.id,
        kind: 'external',
        label: `${node?.actor ?? '外部方'}确认 · ${stage.name}`,
        description: node?.nextAction ?? `${node?.actor ?? '外部方'}${stage.counterparty.need === 'approved' ? '确认' : '回复'}后进入下一步`,
        actor: node?.actor ?? '外部确认方',
        role: node?.role ?? '外部',
        chainId: stage.counterparty.chainId,
        nodeId: stage.counterparty.nodeId,
        need: stage.counterparty.need,
      });
    }
  }
  return points;
}

export type NodeStatus = 'unknown' | 'identified' | 'contacted' | 'engaged' | 'approved' | 'blocked';

export interface ChainState {
  chainId: string;
  nodes: Record<string, NodeStatus>;
  nextNodeId?: string;
}

export interface Evidence {
  claim: string;
  sources: string[];
}

export interface TimelineEntry {
  time: string;
  text: string;
}

export interface WorkItem {
  id: string;
  title: string;
  source: string;
  stageId: string;
  probability?: number;
  next?: string;
  message?: string;
  facts?: { label: string; text: string }[];
  amount?: string;
  draft?: { text: string; day: string };
  evidence?: Evidence[];
  timeline?: TimelineEntry[];
  chains: ChainState[];
  pending?: { agent?: string; humanRuleId?: string; waitingReply?: boolean };
}

export type Baton =
  | { side: 'us'; kind: 'agent'; text?: string }
  | { side: 'us'; kind: 'human'; ruleId: string; ask: string }
  | { side: 'them'; kind: 'chain'; chainId: string; nodeId: string; ask: string }
  | { side: 'them'; kind: 'reply'; text?: string };

export type BatonTone = 'agent' | 'you' | 'wait';

const STATUS_RANK: Record<NodeStatus, number> = {
  unknown: 0,
  identified: 1,
  contacted: 2,
  engaged: 3,
  approved: 4,
  blocked: -1,
};

export function stageOf(blueprint: Blueprint, stageId: string): Stage | undefined {
  return blueprint.flow.stages.find(stage => stage.id === stageId);
}

export function ruleOf(blueprint: Blueprint, ruleId: string): HandoffRule | undefined {
  return blueprint.capability.rules.find(rule => rule.id === ruleId);
}

export function chainOf(blueprint: Blueprint, chainId: string): DecisionChain | undefined {
  return blueprint.flow.chains.find(chain => chain.id === chainId);
}

export function chainStateOf(item: WorkItem, chainId: string): ChainState | undefined {
  return item.chains.find(chain => chain.chainId === chainId);
}

function meets(status: NodeStatus | undefined, need: 'contacted' | 'approved'): boolean {
  if (!status) return false;
  return need === 'contacted' ? STATUS_RANK[status] >= STATUS_RANK.contacted : STATUS_RANK[status] >= STATUS_RANK.approved;
}

/**
 * The single place that decides whose turn an item is on.
 *
 * Order is a product decision: work the assistant can finish never interrupts
 * a person; a rule stops it when a human must decide; a missing counterparty
 * is reported as "their turn" instead of leaving the item silently waiting.
 */
export function deriveBaton(item: WorkItem, blueprint: Blueprint): Baton {
  if (item.pending?.agent) return { side: 'us', kind: 'agent', text: item.pending.agent };

  if (item.pending?.humanRuleId) {
    const rule = ruleOf(blueprint, item.pending.humanRuleId);
    if (rule) return { side: 'us', kind: 'human', ruleId: rule.id, ask: rule.ask };
  }

  const stage = stageOf(blueprint, item.stageId);
  if (stage?.counterparty) {
    const { chainId, nodeId, need } = stage.counterparty;
    const state = chainStateOf(item, chainId);
    if (!meets(state?.nodes[nodeId], need)) {
      const node = chainOf(blueprint, chainId)?.nodes.find(candidate => candidate.id === nodeId);
      return {
        side: 'them',
        kind: 'chain',
        chainId,
        nodeId,
        ask: node?.nextAction ?? `等${node?.actor ?? '对方'}推进`,
      };
    }
  }

  if (item.pending?.waitingReply) return { side: 'them', kind: 'reply' };

  return { side: 'us', kind: 'agent', text: stage?.agent.actions[0] ?? '助手继续推进' };
}

export function batonTone(baton: Baton): BatonTone {
  if (baton.side === 'us') return baton.kind === 'agent' ? 'agent' : 'you';
  return 'wait';
}

export function batonLabel(baton: Baton): string {
  if (baton.side === 'us') return baton.kind === 'agent' ? '助手在办' : '轮到你';
  return baton.kind === 'chain' ? '轮到对方' : '等对方';
}

export function isHumanBaton(item: WorkItem, blueprint: Blueprint): boolean {
  const baton = deriveBaton(item, blueprint);
  return baton.side === 'us' && baton.kind === 'human';
}

/** Publish-time checks. Returns human-readable problems; empty means valid. */
export function validateBlueprint(blueprint: Blueprint): string[] {
  const problems: string[] = [];
  const stages = new Map(blueprint.flow.stages.map(stage => [stage.id, stage]));
  const chains = new Map(blueprint.flow.chains.map(chain => [chain.id, chain]));
  const rules = new Map(blueprint.capability.rules.map(rule => [rule.id, rule]));
  const skillIds = new Set(blueprint.capability.skills.map(skill => skill.id));

  if (!stages.size) problems.push('蓝图没有任何阶段');
  if (blueprint.flow.triggerStageId && !stages.has(blueprint.flow.triggerStageId)) problems.push(`发起任务关联的步骤 ${blueprint.flow.triggerStageId} 不存在`);
  if (!blueprint.flow.stages.some(stage => stage.human || stage.counterparty)) problems.push('至少需要一个必须由人决定的节点（内部人审或外部卡点）');

  for (const stage of blueprint.flow.stages) {
    if (stage.exitTo && !stages.has(stage.exitTo)) problems.push(`阶段 ${stage.name} 的出口 ${stage.exitTo} 不存在`);
    if (stage.human && !rules.has(stage.human.gate)) problems.push(`阶段 ${stage.name} 引用了不存在的规则 ${stage.human.gate}`);
    for (const skillId of stage.skills ?? []) {
      if (!skillIds.has(skillId)) problems.push(`阶段 ${stage.name} 引用了不存在的技能 ${skillId}`);
    }
    if (stage.counterparty) {
      const chain = chains.get(stage.counterparty.chainId);
      if (!chain) problems.push(`阶段 ${stage.name} 引用了不存在的决策链 ${stage.counterparty.chainId}`);
      else if (!chain.nodes.some(node => node.id === stage.counterparty!.nodeId)) {
        problems.push(`决策链 ${chain.name} 缺少节点 ${stage.counterparty.nodeId}`);
      }
    }
    for (const pageId of stage.pages ?? []) {
      if (!blueprint.capability.pages.some(page => page.id === pageId)) problems.push(`阶段 ${stage.name} 引用了不存在的页面 ${pageId}`);
    }
  }

  for (const itemType of blueprint.capability.itemTypes) {
    if (!stages.has(itemType.entryStageId)) problems.push(`事项 ${itemType.name} 的入口阶段不存在`);
    for (const source of itemType.sources) {
      if (!blueprint.capability.connectors.some(connector => connector.id === source)) problems.push(`事项 ${itemType.name} 引用了未接入的系统 ${source}`);
    }
  }

  const visited = new Set<string>();
  const walk = (stageId: string) => {
    if (visited.has(stageId)) {
      problems.push(`阶段出现环：${stageId}`);
      return;
    }
    visited.add(stageId);
    const next = stages.get(stageId)?.exitTo;
    if (next && stages.has(next)) walk(next);
  };
  if (blueprint.flow.stages[0]) walk(blueprint.flow.stages[0].id);

  return problems;
}

const FIELDS: FieldDef[] = [
  { key: 'customer', label: '客户', type: 'text', required: true, filledBy: 'agent' },
  { key: 'contact', label: '联系人', type: 'text', filledBy: 'agent' },
  { key: 'source', label: '来源渠道', type: 'enum', options: ['企业邮箱', '官网留言', '企业微信'], filledBy: 'connector' },
  { key: 'budget', label: '预算', type: 'currency', filledBy: 'agent' },
  { key: 'need', label: '需求', type: 'text', filledBy: 'agent' },
  { key: 'probability', label: '成单概率', type: 'number', filledBy: 'agent' },
  { key: 'amount', label: '报价金额', type: 'currency', filledBy: 'agent' },
];

export const SALES_BLUEPRINT: Blueprint = {
  id: 'bp-east-sales',
  name: '华东销售',
  position: '华东区销售',
  version: 1,
  status: 'published',
  memberCount: 12,
  source: {
    conversationId: 'demo-builder',
    authorId: 'zhouning',
    description: '给华东销售团队做一个工作台。线索从企业邮箱、官网留言和企业微信里来……',
    confirmedAt: '2026-10-27T15:32:14+08:00',
  },
  capability: {
    itemTypes: [
      {
        id: 'lead',
        name: '线索',
        fields: FIELDS,
        sources: ['mail', 'web_form', 'wechat'],
        dedupeKeys: ['source', 'messageId'],
        entryStageId: 'new',
      },
    ],
    rules: [
      {
        id: 'first-reply',
        label: '首次对外回复',
        when: { kind: 'first_external_reply' },
        action: 'approve',
        approver: 'owner',
        why: '首次对外回复代表团队，需要你本人确认',
        ask: '确认回复，并约线上技术交流',
      },
      {
        id: 'quote-30w',
        label: '报价 ≥ 30 万',
        when: { kind: 'amount_gte', field: 'amount', value: 300000 },
        action: 'approve',
        approver: 'owner',
        why: '报价超过 30 万需要你本人确认',
        ask: '确认报价并发出',
      },
      {
        id: 'abandon',
        label: '放弃一条线索',
        when: { kind: 'abandon' },
        action: 'decide',
        approver: 'owner',
        why: '放弃线索是不可逆的业务判断',
        ask: '把这条线索转入培育名单？',
      },
      {
        id: 'concession',
        label: '让步条款',
        when: { kind: 'stage', stageId: 'negotiating' },
        action: 'decide',
        approver: 'owner',
        why: '让步条款影响利润和后续合同',
        ask: '确认这个让步条款？',
      },
    ],
    skills: [
      { id: 'lead-dedupe', name: '线索识别与去重', source: 'skill_library' },
      { id: 'lead-score', name: '成单概率评估', source: 'generated' },
      { id: 'product-match', name: '产品匹配与推荐', source: 'skill_library' },
      { id: 'reply-draft', name: '跟进回复起草', source: 'skill_library' },
    ],
    connectors: [
      { id: 'mail', name: '企业邮箱', status: 'connected', how: 'Exchange · 管理员一次授权' },
      { id: 'wechat', name: '企业微信', status: 'connected', how: '客户联系接口' },
      { id: 'crm', name: 'CRM', status: 'connected', how: 'Salesforce · 读写商机' },
      { id: 'docs', name: '产品手册', status: 'connected', how: '共享盘 · 340 份 PDF' },
      { id: 'web_form', name: '官网留言后台', status: 'connected', how: '网页适配器 · IT 审核' },
    ],
    pages: [
      { id: 'lead', title: '线索看板', kind: 'kanban', tag: '看板', source: '企业邮箱 · 官网留言 · 企业微信 → 助手去重并写回 CRM' },
      { id: 'health', title: '客户健康表', kind: 'table', tag: '表格', source: 'CRM 合同与回款 · 设备运行数据 · 售后工单 → 按风险排序' },
      { id: 'calendar', title: '本周日程', kind: 'calendar', tag: '日程', source: '助手约好的会，和它建议的拜访时段' },
      { id: 'perf', title: '我的业绩', kind: 'dashboard', tag: '仪表盘', source: 'CRM 商机与回款 · 每天早上 8 点更新' },
      { id: 'quote', title: '报价单', kind: 'document', tag: '单据', source: '助手根据 CRM 商机和价格表生成' },
      { id: 'radar', title: '机会雷达', kind: 'matrix', tag: '矩阵', mine: true, source: '触发：公司发新品、客户行业出新规' },
    ],
  },
  flow: {
    stages: [
      {
        id: 'new',
        name: '新线索',
        order: 1,
        board: 'pipeline',
        agent: { actions: ['识别去重', '查 CRM', '查产品手册', '估成单概率', '起草回复'], doneWhen: '资料补齐，草稿已备' },
        human: { gate: 'first-reply', actions: ['确认回复', '改时间'] },
        exitTo: 'following',
        pages: ['lead'],
      },
      {
        id: 'following',
        name: '跟进中',
        order: 2,
        board: 'pipeline',
        agent: { actions: ['起草跟进', '约会议', '纪要写回 CRM'], doneWhen: '下一步动作已发出' },
        human: { gate: 'abandon', actions: ['确认放弃'] },
        exitTo: 'quoted',
        pages: ['lead', 'calendar'],
      },
      {
        id: 'quoted',
        name: '待报价',
        order: 3,
        board: 'pipeline',
        agent: { actions: ['按价格表出报价单', '查毛利底线', '查排产交期'], doneWhen: '报价单与校验通过' },
        human: { gate: 'quote-30w', actions: ['确认并发送', '改一下'] },
        exitTo: 'negotiating',
        pages: ['lead', 'quote'],
      },
      {
        id: 'negotiating',
        name: '谈判中',
        order: 4,
        board: 'pipeline',
        agent: { actions: ['合同交法务', '比对付款条件', '准备让步方案'], doneWhen: '内部条款已过' },
        human: { gate: 'concession', actions: ['确认让步条款'] },
        counterparty: { chainId: 'customer', nodeId: 'sign', need: 'approved' },
        pages: ['lead'],
      },
      {
        id: 'renewal',
        name: '老客户',
        order: 5,
        board: 'renewal',
        agent: { actions: ['盯续约', '看设备用量', '准备回访'], doneWhen: '续约或回访已安排' },
        human: { gate: 'concession', actions: ['确认续约价格'] },
        pages: ['health', 'calendar'],
      },
    ],
    chains: [
      {
        id: 'customer',
        name: '客户的决策链',
        nodes: [
          { id: 'liu', kind: 'person', actor: '刘工', role: '设备部 · 使用方', influence: 'user', requiredFor: ['new'], nextAction: '先确认使用方的需求与时间' },
          { id: 'purchase', kind: 'role', actor: '采购部', role: '管预算', influence: 'budget', requiredFor: ['following'], nextAction: '请刘工引荐采购部' },
          { id: 'zhou', kind: 'person', actor: '周总', role: '厂长 · 拍板人', influence: 'decision', requiredFor: ['quoted'], nextAction: '准备一页给周总的价值摘要' },
          { id: 'sign', kind: 'step', actor: '合同盖章', role: '对方商务环节', influence: 'blocker', requiredFor: ['negotiating'], nextAction: '等对方完成合同盖章' },
        ],
      },
    ],
  },
  probability: {
    base: 18,
    factors: [
      { label: '集团内已有我们的设备', value: 22 },
      { label: '需求和产品手册里的方案吻合', value: 12 },
      { label: '联系人是设备或采购负责人', value: 8 },
      { label: '问到交期，处在选型阶段', value: 6 },
      { label: '留言里没提预算', value: -2 },
    ],
  },
  createdAt: '2026-10-27T15:32:14+08:00',
};
