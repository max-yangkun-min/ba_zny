import { z } from 'zod';
import type { ProviderTool } from '@blade-hq/agent-client';
import { validateBlueprint, type Blueprint } from '../shared/blueprint.js';
import type { BlueprintRepo } from './blueprints.js';
import type { Store } from './store.js';
import type { OrgDirectory } from './org.js';
import type { SkillsDirectory } from './skills.js';
import type { KnowledgeDirectory } from './knowledge.js';
import type { ConnectorsDirectory } from './connectors.js';
import type { BuilderResearch } from './builder.js';

const field = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.enum(['text', 'number', 'currency', 'date', 'enum', 'ref']),
  required: z.boolean().optional(),
  options: z.array(z.string()).optional(),
  filledBy: z.enum(['agent', 'human', 'connector']),
});

const itemType = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  fields: z.array(field),
  sources: z.array(z.string()),
  dedupeKeys: z.array(z.string()),
  entryStageId: z.string().min(1),
});

const ruleWhen = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('amount_gte'), field: z.string(), value: z.number() }),
  z.object({ kind: z.literal('first_external_reply') }),
  z.object({ kind: z.literal('abandon') }),
  z.object({ kind: z.literal('stage'), stageId: z.string() }),
  z.object({ kind: z.literal('confidence_lt'), value: z.number() }),
]);

const rule = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  when: ruleWhen,
  action: z.enum(['approve', 'decide', 'provide_info']),
  approver: z.enum(['owner', 'manager', 'role']),
  why: z.string().min(1),
  ask: z.string().min(1),
});

const skill = z.object({ id: z.string(), name: z.string(), source: z.enum(['skill_library', 'generated', 'builtin']) });
const connector = z.object({ id: z.string(), name: z.string(), status: z.enum(['connected', 'pending']), how: z.string() });
const knowledge = z.object({ id: z.string(), name: z.string(), description: z.string().optional(), documents: z.number().int().min(0).optional() });
const stage = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  order: z.number().int(),
  board: z.enum(['pipeline', 'renewal']),
  agent: z.object({ actions: z.array(z.string()), doneWhen: z.string() }),
  human: z.object({ gate: z.string(), actions: z.array(z.string()).optional() }).optional(),
  counterparty: z.object({ chainId: z.string(), nodeId: z.string(), need: z.enum(['contacted', 'approved']) }).optional(),
  exitTo: z.string().optional(),
  skills: z.array(z.string()).optional(),
});
const stagePatch = stage.omit({ id: true }).partial();

const node = z.object({
  id: z.string().min(1),
  kind: z.enum(['person', 'role', 'step']),
  actor: z.string().min(1),
  role: z.string().min(1),
  influence: z.enum(['user', 'budget', 'decision', 'blocker']),
  requiredFor: z.array(z.string()).optional(),
  nextAction: z.string().optional(),
});
const chain = z.object({ id: z.string().min(1), name: z.string().min(1), nodes: z.array(node) });
const probability = z.object({ base: z.number(), factors: z.array(z.object({ label: z.string(), value: z.number() })) });
const assignee = z.object({ memberId: z.string(), role: z.string() });
const memberRef = z.object({ memberId: z.string().optional(), username: z.string().optional(), role: z.string().max(40).default('成员') });

const updateShape = {
  name: z.string().min(1).optional(),
  title: z.string().trim().min(1).max(80).optional(),
  position: z.string().min(1).optional(),
  description: z.string().optional(),
  rules: z.array(rule).optional(),
  skills: z.array(skill).optional(),
  connectors: z.array(connector).optional(),
  knowledge: z.array(knowledge).optional(),
  probability: probability.nullable().optional(),
  assignees: z.array(assignee).optional(),
};

const jsonSchema = (shape: z.ZodRawShape) => z.toJSONSchema(z.object(shape), { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;

function text(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

function problem(message: string) {
  return { isError: true, content: [{ type: 'text' as const, text: message }] };
}

/**
 * 搭建会话的 MCP 工具。
 *
 * 工具只读写一条工作台记录；所有结构都由模型填写，平台只在发布时校验引用。
 * 不使用 if/else 生成流程，模型可以任意增删阶段、规则和决策链节点。
 */
export function createBuilderTools(workbenchId: string, repo: BlueprintRepo, store: Store, options: { org?: OrgDirectory; memberId?: string; skills?: SkillsDirectory; knowledge?: KnowledgeDirectory; connectors?: ConnectorsDirectory; research?: () => Promise<BuilderResearch>; researchReady?: () => boolean; canPublish?: boolean } = {}): ProviderTool[] {
  const read = () => {
    const blueprint = repo.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    return blueprint;
  };

  const directory = async () => {
    if (options.org && options.memberId) {
      const snapshot = await options.org.list(options.memberId, true);
      if (snapshot.people.length) return snapshot.people.map(person => ({ id: person.id, name: person.displayName, username: person.username }));
    }
    return store.members().map(member => ({ id: member.id, name: member.display_name || member.username, username: member.username }));
  };

  const save = (blueprint: Blueprint, message: string) => {
    const summary = repo.saveDraft(workbenchId, blueprint);
    return text({
      ok: true,
      message,
      summary,
      counts: {
        stages: blueprint.flow.stages.length,
        chains: blueprint.flow.chains.reduce((sum, item) => sum + item.nodes.length, 0),
        rules: blueprint.capability.rules.length,
        pages: blueprint.capability.pages.length,
        assignees: blueprint.assignees?.length ?? 0,
      },
      validation: validateBlueprint(blueprint),
    });
  };

  const tools: ProviderTool[] = [
    {
      name: 'workbench_research',
      description: '研究 BA 里真实可用的技能、连接器、知识库，结果会写入右侧「研究资源」。产出或修改工作台前先调用；后续只能使用这里返回的 id。',
      inputSchema: jsonSchema({}),
      handler: async () => {
        if (!options.research) return problem('当前会话没有资源研究服务');
        return text(await options.research());
      },
    },
    {
      name: 'workbench_read',
      description: '读取当前工作台的完整蓝图（事项、规则、阶段、决策链、下发的人）、固定发起 Webhook、组织成员，以及 BA 里真实可用的技能、知识库和连接器。创建/修改时只能用这里返回的 id，不要自己编造。members 是内部成员名单；不在这个名单里的具体人名或部门按外部处理。修改前先读。',
      inputSchema: jsonSchema({}),
      handler: async () => {
        const [membersResult, skillsResult, knowledgeResult, connectorsResult] = await Promise.allSettled([
          directory(),
          options.memberId && options.skills ? options.skills.list(options.memberId) : Promise.resolve(null),
          options.memberId && options.knowledge ? options.knowledge.list(options.memberId) : Promise.resolve(null),
          options.memberId && options.connectors ? options.connectors.list(options.memberId) : Promise.resolve(null),
        ]);
        return text({
          blueprint: read(),
          members: membersResult.status === 'fulfilled' ? membersResult.value : [],
          resources: {
            skills: skillsResult.status === 'fulfilled' ? skillsResult.value?.skills ?? [] : [],
            knowledgeBases: knowledgeResult.status === 'fulfilled' ? knowledgeResult.value?.knowledgeBases ?? [] : [],
            connectors: connectorsResult.status === 'fulfilled' ? connectorsResult.value?.connectors ?? [] : [],
          },
        });
      },
    },
    {
      name: 'workbench_update',
      description: '只更新标量字段和技能/规则/知识/连接器等小块。不要再一次性传 stages/chains/itemTypes 大数组；事项类型用 workbench_add_item_type 等，阶段用 add/update/remove_stage，决策链用 add/update/remove_chain 和节点工具逐项改，改完用 workbench_read 查整体。数组字段是整体替换。',
      inputSchema: jsonSchema(updateShape),
      handler: async arguments_ => {
        if (options.researchReady && !options.researchReady()) return problem('先调用 workbench_research 研究技能、连接器和知识库，再产出工作台。');
        const input = z.object(updateShape).parse(arguments_);
        const blueprint = read();
        if (input.title) { blueprint.title = input.title; blueprint.name = input.title; }
        else if (input.name) { blueprint.name = input.name; blueprint.title = input.name; }
        if (input.position) blueprint.position = input.position;
        if (input.description !== undefined) blueprint.source.description = input.description;
        if (input.rules) blueprint.capability.rules = input.rules;
        if (input.skills) blueprint.capability.skills = input.skills;
        if (input.connectors) blueprint.capability.connectors = input.connectors;
        if (input.knowledge) blueprint.capability.knowledge = input.knowledge;
        if (input.probability !== undefined) blueprint.probability = input.probability ?? undefined;
        if (input.assignees) {
          blueprint.assignees = input.assignees;
          blueprint.memberCount = input.assignees.length;
        }
        return save(blueprint, '已更新工作台结构');
      },
    },
    {
      name: 'workbench_add_item_type',
      description: '添加或替换一个事项类型（工作对象）。阶段、字段和连接器来源要符合当前工作台。',
      inputSchema: jsonSchema({ itemType }),
      handler: async arguments_ => {
        const input = z.object({ itemType }).parse(arguments_);
        const blueprint = read();
        blueprint.capability.itemTypes = [...blueprint.capability.itemTypes.filter(item => item.id !== input.itemType.id), input.itemType];
        return save(blueprint, `已添加事项类型「${input.itemType.name}」`);
      },
    },
    {
      name: 'workbench_update_item_type',
      description: '按 id 局部修改事项类型，只传要改的字段。',
      inputSchema: jsonSchema({ id: z.string(), patch: itemType.omit({ id: true }).partial() }),
      handler: async arguments_ => {
        const input = z.object({ id: z.string(), patch: itemType.omit({ id: true }).partial() }).parse(arguments_);
        const blueprint = read();
        const index = blueprint.capability.itemTypes.findIndex(item => item.id === input.id);
        if (index < 0) return problem(`事项类型 ${input.id} 不存在`);
        blueprint.capability.itemTypes[index] = { ...blueprint.capability.itemTypes[index]!, ...input.patch };
        return save(blueprint, `已修改事项类型 ${input.id}`);
      },
    },
    {
      name: 'workbench_remove_item_type',
      description: '按 id 删除事项类型。',
      inputSchema: jsonSchema({ id: z.string() }),
      handler: async arguments_ => {
        const { id } = z.object({ id: z.string() }).parse(arguments_);
        const blueprint = read();
        blueprint.capability.itemTypes = blueprint.capability.itemTypes.filter(item => item.id !== id);
        return save(blueprint, `已删除事项类型 ${id}`);
      },
    },
    {
      name: 'workbench_add_chain',
      description: '添加或替换一条决策链及其节点。外部的人/角色/环节放在这里。',
      inputSchema: jsonSchema({ chain }),
      handler: async arguments_ => {
        const input = z.object({ chain }).parse(arguments_);
        const blueprint = read();
        blueprint.flow.chains = [...blueprint.flow.chains.filter(item => item.id !== input.chain.id), input.chain];
        return save(blueprint, `已添加决策链「${input.chain.name}」`);
      },
    },
    {
      name: 'workbench_update_chain',
      description: '按 id 修改决策链名称；节点用 add/update/remove_decision_node 逐项改。',
      inputSchema: jsonSchema({ id: z.string(), name: z.string().min(1) }),
      handler: async arguments_ => {
        const input = z.object({ id: z.string(), name: z.string().min(1) }).parse(arguments_);
        const blueprint = read();
        const chain = blueprint.flow.chains.find(item => item.id === input.id);
        if (!chain) return problem('决策链不存在');
        chain.name = input.name;
        return save(blueprint, `已修改决策链「${input.name}」`);
      },
    },
    {
      name: 'workbench_remove_chain',
      description: '按 id 删除决策链，并清掉引用它的阶段 counterparty。',
      inputSchema: jsonSchema({ id: z.string() }),
      handler: async arguments_ => {
        const { id } = z.object({ id: z.string() }).parse(arguments_);
        const blueprint = read();
        blueprint.flow.chains = blueprint.flow.chains.filter(item => item.id !== id);
        for (const stage of blueprint.flow.stages) if (stage.counterparty?.chainId === id) delete stage.counterparty;
        return save(blueprint, `已删除决策链 ${id}`);
      },
    },
    {
      name: 'workbench_add_stage',
      description: '追加一个我方阶段。order 决定看板顺序；human.gate 只用于本工作台内部的人，且必须引用已有规则 id；外部审批/测试用 counterparty 指向决策链节点，不要把外部人写成 human.gate。一个阶段最多一个卡点；先内部确认再外部审批请拆成两个阶段。',
      inputSchema: jsonSchema({ stage }),
      handler: async arguments_ => {
        if (options.researchReady && !options.researchReady()) return problem('先调用 workbench_research 研究技能、连接器和知识库，再添加步骤。');
        const input = z.object({ stage }).parse(arguments_);
        const blueprint = read();
        blueprint.flow.stages = [...blueprint.flow.stages.filter(item => item.id !== input.stage.id), input.stage].sort((a, b) => a.order - b.order);
        return save(blueprint, `已添加阶段「${input.stage.name}」`);
      },
    },
    {
      name: 'workbench_update_stage',
      description: '按 id 局部修改一个阶段；只传要改的字段。',
      inputSchema: jsonSchema({ id: z.string(), patch: stagePatch }),
      handler: async arguments_ => {
        const input = z.object({ id: z.string(), patch: stagePatch }).parse(arguments_);
        const blueprint = read();
        const index = blueprint.flow.stages.findIndex(item => item.id === input.id);
        if (index < 0) return problem(`阶段 ${input.id} 不存在`);
        blueprint.flow.stages[index] = { ...blueprint.flow.stages[index]!, ...(input.patch as Partial<(typeof blueprint.flow.stages)[number]>) };
        blueprint.flow.stages.sort((a, b) => a.order - b.order);
        return save(blueprint, `已修改阶段 ${input.id}`);
      },
    },
    {
      name: 'workbench_remove_stage',
      description: '按 id 删除一个阶段，并清掉其他阶段指向它的 exitTo。',
      inputSchema: jsonSchema({ id: z.string() }),
      handler: async arguments_ => {
        const { id } = z.object({ id: z.string() }).parse(arguments_);
        const blueprint = read();
        blueprint.flow.stages = blueprint.flow.stages.filter(item => item.id !== id);
        for (const item of blueprint.flow.stages) if (item.exitTo === id) delete item.exitTo;
        return save(blueprint, `已删除阶段 ${id}`);
      },
    },
    {
      name: 'workbench_add_decision_node',
      description: '向决策链追加一个外部卡点。客户、供应商、合作方、外部团队、外部审批人都应放这里；chain 不存在时按 chainId/chainName 新建。节点可以是人、角色或环节（kind），并在阶段 counterparty 里引用。',
      inputSchema: jsonSchema({ chainId: z.string(), chainName: z.string().optional(), node }),
      handler: async arguments_ => {
        const input = z.object({ chainId: z.string(), chainName: z.string().optional(), node }).parse(arguments_);
        const blueprint = read();
        let target = blueprint.flow.chains.find(item => item.id === input.chainId);
        if (!target) {
          target = { id: input.chainId, name: input.chainName ?? input.chainId, nodes: [] };
          blueprint.flow.chains.push(target);
        }
        target.nodes = [...target.nodes.filter(item => item.id !== input.node.id), input.node];
        return save(blueprint, `已添加决策链节点「${input.node.actor}」`);
      },
    },
    {
      name: 'workbench_update_decision_node',
      description: '按 chainId/nodeId 局部修改决策链节点，例如把“还没接触”改成已接触、补 nextAction。',
      inputSchema: jsonSchema({ chainId: z.string(), nodeId: z.string(), patch: z.record(z.string(), z.unknown()) }),
      handler: async arguments_ => {
        const input = z.object({ chainId: z.string(), nodeId: z.string(), patch: z.record(z.string(), z.unknown()) }).parse(arguments_);
        const blueprint = read();
        const target = blueprint.flow.chains.find(item => item.id === input.chainId);
        const index = target?.nodes.findIndex(item => item.id === input.nodeId) ?? -1;
        if (!target || index < 0) return problem('决策链节点不存在');
        target.nodes[index] = { ...target.nodes[index]!, ...(input.patch as Partial<(typeof target.nodes)[number]>) };
        return save(blueprint, `已修改决策链节点 ${input.nodeId}`);
      },
    },
    {
      name: 'workbench_remove_decision_node',
      description: '按 chainId/nodeId 删除决策链节点，并清掉引用它的阶段 counterparty。',
      inputSchema: jsonSchema({ chainId: z.string(), nodeId: z.string() }),
      handler: async arguments_ => {
        const input = z.object({ chainId: z.string(), nodeId: z.string() }).parse(arguments_);
        const blueprint = read();
        const target = blueprint.flow.chains.find(item => item.id === input.chainId);
        if (!target) return problem('决策链不存在');
        target.nodes = target.nodes.filter(item => item.id !== input.nodeId);
        for (const item of blueprint.flow.stages) {
          if (item.counterparty?.chainId === input.chainId && item.counterparty.nodeId === input.nodeId) delete item.counterparty;
        }
        return save(blueprint, `已删除决策链节点 ${input.nodeId}`);
      },
    },
    {
      name: 'workbench_set_trigger_stage',
      description: '把固定的「发起任务」Webhook 关联到一个入口步骤。外部数据从这个 Webhook 进入后落在该步骤；只关联已存在的 step id。',
      inputSchema: jsonSchema({ stageId: z.string().min(1) }),
      handler: async arguments_ => {
        const { stageId } = z.object({ stageId: z.string().min(1) }).parse(arguments_);
        const blueprint = read();
        const stage = blueprint.flow.stages.find(item => item.id === stageId);
        if (!stage) return problem(`步骤 ${stageId} 不存在`);
        blueprint.flow.triggerStageId = stageId;
        return save(blueprint, `发起任务已关联步骤「${stage.name}」`);
      },
    },
    {
      name: 'workbench_set_title',
      description: '修改工作台标题。title 会同步到工作台名称和列表标题。',
      inputSchema: jsonSchema({ title: z.string().trim().min(1).max(80) }),
      handler: async arguments_ => {
        const { title } = z.object({ title: z.string().trim().min(1).max(80) }).parse(arguments_);
        const blueprint = read();
        blueprint.title = title;
        blueprint.name = title;
        return save(blueprint, `已把标题改为「${title}」`);
      },
    },
    {
      name: 'workbench_set_members',
      description: '设置这份工作台分配给谁。优先传 memberId，也可以传 username；来自 workbench_read 的 members。创建人必须保留。外部人/部门不是成员，不要放这里。',
      inputSchema: jsonSchema({ members: z.array(memberRef) }),
      handler: async arguments_ => {
        const input = z.object({ members: z.array(memberRef) }).parse(arguments_);
        const known = await directory();
        const resolved: { memberId: string; role: string }[] = [];
        const unknown: string[] = [];
        for (const ref of input.members) {
          const person = known.find(item => (ref.memberId && item.id === ref.memberId) || (ref.username && (item.username === ref.username || item.name === ref.username)));
          if (!person) { unknown.push(ref.memberId || ref.username || '未命名'); continue; }
          if (!resolved.some(item => item.memberId === person.id)) resolved.push({ memberId: person.id, role: ref.role });
        }
        if (unknown.length) return problem(`找不到成员：${unknown.join('、')}。先用 workbench_read 看 members。`);
        const blueprint = read();
        const owner = blueprint.source.authorId;
        if (owner && known.some(item => item.id === owner) && !resolved.some(item => item.memberId === owner)) {
          return problem('创建人必须保留在工作台里，不能移出自己');
        }
        blueprint.assignees = resolved;
        blueprint.memberCount = resolved.length;
        return save(blueprint, `已设置 ${resolved.length} 位成员`);
      },
    },
    {
      name: 'workbench_set_skills',
      description: '替换这份工作台的工作台级技能列表（不绑定步骤，整个工作台可用）。只写技能 id/name/source。需要限定到某一步时用 workbench_set_step_skills。',
      inputSchema: jsonSchema({ skills: z.array(skill) }),
      handler: async arguments_ => {
        const input = z.object({ skills: z.array(skill) }).parse(arguments_);
        const blueprint = read();
        blueprint.capability.skills = input.skills;
        return save(blueprint, `已设置 ${input.skills.length} 个技能`);
      },
    },
    {
      name: 'workbench_set_step_skills',
      description: '把技能绑定到某个助手步骤，绑定后成为步骤级技能；技能会自动加入工作台技能库。没有绑定任何步骤的技能是工作台级。同一技能可以绑定多个步骤。',
      inputSchema: jsonSchema({ stageId: z.string(), skills: z.array(skill) }),
      handler: async arguments_ => {
        const input = z.object({ stageId: z.string(), skills: z.array(skill) }).parse(arguments_);
        const summary = repo.setStepSkills(workbenchId, input.stageId, input.skills);
        return text({ ok: true, message: `已为步骤 ${input.stageId} 绑定 ${input.skills.length} 个技能`, summary });
      },
    },
    {
      name: 'workbench_set_connectors',
      description: '替换这份工作台接上的连接器列表。id/name/status/how 都从 workbench_read 的 resources.connectors 里取，不要自己编造。',
      inputSchema: jsonSchema({ connectors: z.array(connector) }),
      handler: async arguments_ => {
        const input = z.object({ connectors: z.array(connector) }).parse(arguments_);
        const blueprint = read();
        blueprint.capability.connectors = input.connectors;
        return save(blueprint, `已接上 ${input.connectors.length} 个系统`);
      },
    },
    {
      name: 'workbench_set_knowledge',
      description: '替换这份工作台连接的知识库列表。id/name/documents 从 workbench_read 的 resources.knowledgeBases 里取，不要自己编造。',
      inputSchema: jsonSchema({ knowledge: z.array(knowledge) }),
      handler: async arguments_ => {
        const input = z.object({ knowledge: z.array(knowledge) }).parse(arguments_);
        const blueprint = read();
        blueprint.capability.knowledge = input.knowledge;
        return save(blueprint, `已连接 ${input.knowledge.length} 个知识库`);
      },
    },
    {
      name: 'workbench_set_rules',
      description: '替换这份工作台的规则列表。规则是工作台特有的，不要影响其他工作台。',
      inputSchema: jsonSchema({ rules: z.array(rule) }),
      handler: async arguments_ => {
        const input = z.object({ rules: z.array(rule) }).parse(arguments_);
        const blueprint = read();
        blueprint.capability.rules = input.rules;
        return save(blueprint, `已设置 ${input.rules.length} 条规则`);
      },
    },
    {
      name: 'workbench_set_assignees',
      description: '旧版别名：设置这份工作台分配给谁。优先使用 workbench_set_members。',
      inputSchema: jsonSchema({ assignees: z.array(assignee) }),
      handler: async arguments_ => {
        const input = z.object({ assignees: z.array(assignee) }).parse(arguments_);
        const known = await directory();
        const unknown = input.assignees.filter(item => !known.some(member => member.id === item.memberId));
        if (unknown.length) return problem(`未知成员：${unknown.map(item => item.memberId).join(', ')}`);
        const blueprint = read();
        blueprint.assignees = input.assignees;
        blueprint.memberCount = input.assignees.length;
        return save(blueprint, `已设置 ${input.assignees.length} 位成员`);
      },
    },
    {
      name: 'workbench_list_members',
      description: '列出组织成员，用于设置下发的人。',
      inputSchema: jsonSchema({}),
      handler: async () => text({ members: await directory() }),
    },
    {
      name: 'workbench_validate',
      description: '检查当前草稿能否发布，返回全部问题；有问题时按提示修复。',
      inputSchema: jsonSchema({}),
      handler: async () => text({ problems: validateBlueprint(read()) }),
    },
    {
      name: 'workbench_publish',
      description: '发布当前工作台。只有用户明确确认后才能调用；发布前会自动校验，失败会返回问题列表。',
      inputSchema: jsonSchema({}),
      handler: async () => {
        if (options.canPublish === false) return problem('只有作者本人可以发布这份工作台。');
        const blueprint = read();
        const problems = validateBlueprint(blueprint);
        if (problems.length) return problem(`暂不能发布：${problems.join('；')}`);
        const summary = repo.publish(workbenchId, blueprint);
        return text({ ok: true, summary });
      },
    },
  ];

  return tools;
}
