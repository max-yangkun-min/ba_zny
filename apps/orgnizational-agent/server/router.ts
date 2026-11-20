import { initTRPC, TRPCError } from '@trpc/server';
import { z } from 'zod';
import type { Store } from './store.js';
import type { BlueprintRepo } from './blueprints.js';
import type { BuilderService } from './builder.js';
import type { ExternalConfirmations } from './external.js';
import type { OrgDirectory } from './org.js';
import type { SkillsDirectory } from './skills.js';
import type { WorkbenchIntegrations } from './integrations.js';
import type { KnowledgeDirectory } from './knowledge.js';
import type { ConnectorsDirectory } from './connectors.js';
import type { PositionBlueprintRepo } from './position-blueprints.js';
import type { RuntimeService } from './runtime.js';
import { approvalNotice } from './runtime.js';
import type { WorkbenchAgents } from './workbench-agents.js';
import type { WorkbenchChat } from './workbench-chat.js';
import type { TeamsDirectory } from './teams.js';
import type { WorkbenchPaLinks } from './pa-links.js';
import type { Blueprint } from '../shared/blueprint.js';

export interface Context {
  store: Store;
  blueprints: BlueprintRepo;
  builder: BuilderService;
  external: ExternalConfirmations;
  org: OrgDirectory;
  skills: SkillsDirectory;
  integrations: WorkbenchIntegrations;
  knowledge: KnowledgeDirectory;
  connectors: ConnectorsDirectory;
  positions: PositionBlueprintRepo;
  runtime: RuntimeService;
  agents: WorkbenchAgents;
  chat: WorkbenchChat;
  teams: TeamsDirectory;
  paLinks: WorkbenchPaLinks;
  memberId?: string;
}

const t = initTRPC.context<Context>().create();
const authed = t.procedure.use(({ ctx, next }) => {
  if (!ctx.memberId) throw new TRPCError({ code: 'UNAUTHORIZED' });
  return next({ ctx: { ...ctx, memberId: ctx.memberId } });
});

const admin = authed.use(({ ctx, next }) => {
  const member = ctx.store.member(ctx.memberId!);
  if (!member?.is_admin) throw new TRPCError({ code: 'FORBIDDEN', message: '需要管理员权限' });
  return next({ ctx: { ...ctx, member } });
});

function assertCanEdit(ctx: Context & { memberId: string }, workbenchId: string) {
  const member = ctx.store.member(ctx.memberId);
  const blueprint = ctx.blueprints.get(workbenchId);
  if (!blueprint) throw new TRPCError({ code: 'NOT_FOUND', message: '工作台不存在' });
  if (ctx.blueprints.isPrivate(workbenchId) && blueprint.source.authorId !== ctx.memberId) {
    throw new TRPCError({ code: 'FORBIDDEN', message: '这份工作台仅创建者可见' });
  }
  if (!member?.is_admin && blueprint.source.authorId !== ctx.memberId) {
    throw new TRPCError({ code: 'FORBIDDEN', message: '只能编辑自己创建的工作台' });
  }
  return blueprint;
}

function assertCanPublish(ctx: Context & { memberId: string }, workbenchId: string) {
  const blueprint = ctx.blueprints.get(workbenchId);
  if (!blueprint) throw new TRPCError({ code: 'NOT_FOUND', message: '工作台不存在' });
  if (blueprint.source.authorId !== ctx.memberId) throw new TRPCError({ code: 'FORBIDDEN', message: '只有作者本人可以发布这份工作台' });
  return blueprint;
}

function assertCanView(ctx: Context & { memberId: string }, workbenchId: string) {
  const blueprint = ctx.blueprints.get(workbenchId);
  if (!blueprint) throw new TRPCError({ code: 'NOT_FOUND', message: '工作台不存在' });
  const message = ctx.blueprints.viewError(blueprint, ctx.store.member(ctx.memberId));
  if (message) throw new TRPCError({ code: 'FORBIDDEN', message });
  return blueprint;
}

function assertItemInWorkbench(ctx: Context & { memberId: string }, workbenchId: string, itemId: string) {
  const item = ctx.runtime.get(workbenchId, itemId);
  if (!item) throw new TRPCError({ code: 'NOT_FOUND', message: '事项不存在或不属于这个工作台' });
  return item;
}

const positionInput = z.object({
  name: z.string().trim().min(1).max(80),
  department: z.string().trim().max(80).default(''),
  description: z.string().trim().max(2000).default(''),
  responsibilities: z.array(z.string().trim().min(1).max(300)).max(100).default([]),
  tags: z.array(z.string().trim().min(1).max(40)).max(50).default([]),
  memberTags: z.array(z.object({ memberId: z.string().min(1), tags: z.array(z.string().trim().min(1).max(40)).max(20) })).max(500).default([]),
});

export function createRouter(store: Store, blueprints: BlueprintRepo, builder: BuilderService, external: ExternalConfirmations, org: OrgDirectory, skills: SkillsDirectory, integrations: WorkbenchIntegrations, knowledge: KnowledgeDirectory, connectors: ConnectorsDirectory, positions: PositionBlueprintRepo, runtime: RuntimeService, agents: WorkbenchAgents, chat: WorkbenchChat, teams: TeamsDirectory, paLinks: WorkbenchPaLinks) {
  return t.router({
    me: t.procedure.query(({ ctx }) => (ctx.memberId ? store.member(ctx.memberId) ?? null : null)),
    member: authed.query(({ ctx }) => store.member(ctx.memberId!)),
    health: t.procedure.query(() => ({ ok: true })),
    external: t.router({
      list: authed.input(z.object({ workbenchId: z.string(), itemId: z.string() })).query(({ ctx, input }) => { assertCanView(ctx, input.workbenchId); return external.list(input.workbenchId, input.itemId); }),
      createLink: authed.input(z.object({
        workbenchId: z.string(), workbenchName: z.string(), itemId: z.string(), itemTitle: z.string(),
        chainId: z.string(), nodeId: z.string(), actor: z.string(), role: z.string(),
      })).mutation(({ ctx, input }) => { assertCanView(ctx, input.workbenchId); return external.create({ ...input, createdBy: ctx.memberId! }); }),
      manual: authed.input(z.object({
        workbenchId: z.string(), workbenchName: z.string(), itemId: z.string(), itemTitle: z.string(),
        chainId: z.string(), nodeId: z.string(), actor: z.string(), role: z.string(),
      })).mutation(({ ctx, input }) => { assertCanView(ctx, input.workbenchId); return external.confirmManually({ ...input, createdBy: ctx.memberId! }); }),
    }),
    runtime: t.router({
      list: authed.input(z.object({ workbenchId: z.string().min(1) })).query(({ ctx, input }) => {
        assertCanView(ctx, input.workbenchId);
        return runtime.list(input.workbenchId);
      }),
      create: authed.input(z.object({ workbenchId: z.string().min(1), title: z.string().trim().min(1).max(120), content: z.string().trim().max(8000).default(''), assigneeId: z.string().min(1).optional() })).mutation(({ ctx, input }) => {
        assertCanView(ctx, input.workbenchId);
        const item = runtime.createManual(input.workbenchId, ctx.memberId!, input.title, input.content, input.assigneeId);
        void agents.start(item.id).catch(error => console.error('[workbench] task agent start failed', { itemId: item.id, error: String(error) }));
        return item;
      }),
      seed: authed.input(z.object({ workbenchId: z.string().min(1) })).mutation(({ ctx, input }) => {
        assertCanEdit(ctx, input.workbenchId);
        return runtime.seed(input.workbenchId, ctx.memberId!);
      }),
      artifacts: authed.input(z.object({ workbenchId: z.string().min(1), itemId: z.string().min(1) })).query(({ ctx, input }) => {
        assertCanView(ctx, input.workbenchId);
        return runtime.artifacts(input.workbenchId, input.itemId);
      }),
      confirmationWebhook: authed.input(z.object({ workbenchId: z.string().min(1), pointId: z.string().min(1), itemId: z.string().min(1) })).query(({ ctx, input }) => {
        assertCanView(ctx, input.workbenchId);
        return integrations.itemConfirmation(input.workbenchId, input.pointId, input.itemId);
      }),
      answerAttention: authed.input(z.object({
        workbenchId: z.string().min(1),
        itemId: z.string().min(1),
        toolCallId: z.string().min(1),
        selections: z.record(z.string(), z.array(z.number().int().min(0)).max(20)),
        custom: z.record(z.string(), z.string().max(4000)),
        note: z.string().max(4000).optional(),
      })).mutation(async ({ ctx, input }) => {
        assertCanView(ctx, input.workbenchId);
        assertItemInWorkbench(ctx, input.workbenchId, input.itemId);
        const selections = Object.fromEntries(Object.entries(input.selections).map(([key, value]) => [Number(key), value]));
        const custom = Object.fromEntries(Object.entries(input.custom).map(([key, value]) => [Number(key), value]));
        await agents.answerAttention(input.itemId, input.toolCallId, { selections, custom, note: input.note });
        return { ok: true };
      }),
      continueAgent: authed.input(z.object({
        workbenchId: z.string().min(1),
        itemId: z.string().min(1),
        instruction: z.string().max(4000).optional(),
      })).mutation(async ({ ctx, input }) => {
        assertCanView(ctx, input.workbenchId);
        assertItemInWorkbench(ctx, input.workbenchId, input.itemId);
        const accepted = await agents.notify(input.itemId, input.instruction ?? '当前步骤没有未完成确认卡点，请继续完成并调用 workbench_task_advance 进入下一阶段。');
        return { ok: accepted };
      }),
      updateItem: authed.input(z.object({
        workbenchId: z.string().min(1),
        itemId: z.string().min(1),
        itemType: z.string().trim().min(1).max(60).optional(),
        assigneeId: z.string().min(1).nullable().optional(),
        priority: z.enum(['low', 'normal', 'high', 'urgent']).nullable().optional(),
        dueAt: z.string().max(80).nullable().optional().refine(value => value == null || !Number.isNaN(Date.parse(value)), { message: '截止时间格式无效' }),
        labels: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
      })).mutation(({ ctx, input }) => {
        assertCanView(ctx, input.workbenchId);
        assertItemInWorkbench(ctx, input.workbenchId, input.itemId);
        const { workbenchId, itemId, ...fields } = input;
        return runtime.updateItem(workbenchId, itemId, ctx.memberId!, fields);
      }),
      complete: authed.input(z.object({ workbenchId: z.string().min(1), itemId: z.string().min(1) })).mutation(({ ctx, input }) => {
        assertCanView(ctx, input.workbenchId);
        return runtime.complete(input.workbenchId, input.itemId, ctx.memberId!);
      }),
      approve: authed.input(z.object({ workbenchId: z.string().min(1), itemId: z.string().min(1) })).mutation(({ ctx, input }) => {
        assertCanView(ctx, input.workbenchId);
        const item = runtime.approve(input.workbenchId, input.itemId, ctx.memberId!);
        void agents.notify(item.id, approvalNotice(item)).catch(error => console.error('[workbench] agent notify failed', { itemId: item.id, error: String(error) }));
        return item;
      }),
      advance: authed.input(z.object({ workbenchId: z.string().min(1), itemId: z.string().min(1) })).mutation(({ ctx, input }) => {
        assertCanView(ctx, input.workbenchId);
        return runtime.advance(input.workbenchId, input.itemId, ctx.memberId!);
      }),
    }),
    team: t.router({
      mine: authed.query(({ ctx }) => teams.mine(ctx.memberId!)),
      members: authed.input(z.object({ teamId: z.string().min(1) })).query(({ ctx, input }) => teams.members(ctx.memberId!, input.teamId)),
      roster: authed.query(({ ctx }) => teams.roster(ctx.memberId!)),
      create: authed.input(z.object({ name: z.string().trim().min(1).max(80), note: z.string().trim().max(500).default('') })).mutation(({ ctx, input }) => teams.create(ctx.memberId!, input)),
      addMember: authed.input(z.object({ teamId: z.string().min(1), userId: z.string().min(1) })).mutation(({ ctx, input }) => teams.addMember(ctx.memberId!, input.teamId, input.userId)),
      removeMember: authed.input(z.object({ teamId: z.string().min(1), userId: z.string().min(1) })).mutation(({ ctx, input }) => teams.removeMember(ctx.memberId!, input.teamId, input.userId)),
      remove: authed.input(z.object({ teamId: z.string().min(1) })).mutation(({ ctx, input }) => teams.remove(ctx.memberId!, input.teamId)),
    }),
    position: t.router({
      organization: authed.query(() => positions.organization()),
      list: authed.query(() => positions.list()),
      create: admin.input(positionInput).mutation(({ input }) => positions.create(input)),
      update: admin.input(positionInput.extend({ id: z.string().min(1) })).mutation(({ input }) => positions.update(input.id, input)),
      remove: admin.input(z.object({ id: z.string().min(1) })).mutation(({ input }) => positions.remove(input.id)),
    }),
    connectors: t.router({
      list: authed.input(z.object({ refresh: z.boolean().optional() }).optional()).query(({ ctx, input }) => connectors.list(ctx.memberId!, Boolean(input?.refresh))),
      authorize: authed.input(z.object({ name: z.string().min(1) })).mutation(({ ctx, input }) => connectors.authorize(ctx.memberId!, input.name)),
    }),
    knowledge: t.router({
      list: authed.input(z.object({ refresh: z.boolean().optional() }).optional()).query(({ ctx, input }) => knowledge.list(ctx.memberId!, Boolean(input?.refresh))),
      get: authed.input(z.object({ id: z.string().min(1) })).query(({ ctx, input }) => knowledge.get(ctx.memberId!, input.id)),
      documents: authed.input(z.object({ id: z.string().min(1) })).query(({ ctx, input }) => knowledge.documents(ctx.memberId!, input.id)),
    }),
    skills: t.router({
      list: authed.input(z.object({ refresh: z.boolean().optional() }).optional()).query(({ ctx, input }) => skills.list(ctx.memberId!, Boolean(input?.refresh))),
      get: authed.input(z.object({ id: z.string().min(1) })).query(({ ctx, input }) => skills.get(ctx.memberId!, input.id)),
    }),
    org: t.router({
      members: authed.input(z.object({ refresh: z.boolean().optional() }).optional()).query(({ ctx, input }) => org.list(ctx.memberId!, Boolean(input?.refresh))),
    }),
    workbench: t.router({
      owned: authed.query(({ ctx }) => blueprints.owned(ctx.memberId!)),
      mine: authed.query(({ ctx }) => blueprints.mine(ctx.memberId!)),
      shared: authed.query(({ ctx }) => blueprints.shared(ctx.memberId!)),
      running: authed.query(({ ctx }) => {
        const visible = new Set([
          ...blueprints.listFor(ctx.memberId).map(item => item.id),
          ...blueprints.mine(ctx.memberId).map(item => item.id),
          ...blueprints.owned(ctx.memberId).map(item => item.id),
        ]);
        return runtime.running().filter(item => visible.has(item.workbenchId));
      }),
      getMine: authed.input(z.object({ id: z.string().min(1) })).query(({ ctx, input }) => assertCanView(ctx, input.id)),
      members: authed.input(z.object({ id: z.string().min(1) })).query(({ ctx, input }) => { assertCanEdit(ctx, input.id); return blueprints.members(input.id); }),
      rename: authed.input(z.object({ id: z.string().min(1), title: z.string().trim().min(1).max(80) })).mutation(({ ctx, input }) => { assertCanEdit(ctx, input.id); return blueprints.rename(input.id, input.title); }),
      setVisibility: authed.input(z.object({ id: z.string().min(1), visibility: z.enum(['private', 'team', 'organization']) })).mutation(async ({ ctx, input }) => {
        assertCanEdit(ctx, input.id);
        const updated = blueprints.setVisibility(input.id, input.visibility);
        await paLinks.revokeUnauthorized(input.id);
        return updated;
      }),
      delete: authed.input(z.object({ id: z.string().min(1) })).mutation(async ({ ctx, input }) => {
        assertCanEdit(ctx, input.id);
        const paCleanup = await paLinks.removeWorkbench(input.id);
        if (!blueprints.remove(input.id)) throw new TRPCError({ code: 'NOT_FOUND', message: '工作台不存在' });
        return { ok: true, paCleanup };
      }),
      integration: authed.input(z.object({ id: z.string().min(1) })).query(({ ctx, input }) => { assertCanEdit(ctx, input.id); return integrations.info(input.id); }),
      integrationRuns: authed.input(z.object({ id: z.string().min(1) })).query(({ ctx, input }) => { assertCanEdit(ctx, input.id); return integrations.runs(input.id); }),
      rotateToken: authed.input(z.object({ id: z.string().min(1) })).mutation(async ({ ctx, input }) => {
        assertCanEdit(ctx, input.id);
        const rotated = integrations.rotate(input.id);
        const paSync = await paLinks.syncWorkbench(input.id);
        return { ...rotated, paSync };
      }),
      rotateConfirmation: authed.input(z.object({ id: z.string().min(1), pointId: z.string().min(1) })).mutation(({ ctx, input }) => { assertCanEdit(ctx, input.id); return integrations.rotateConfirmation(input.id, input.pointId); }),
      paManagement: authed.input(z.object({ id: z.string().min(1) })).query(({ ctx, input }) => {
        assertCanView(ctx, input.id);
        return paLinks.status(ctx.memberId, input.id);
      }),
      enablePaManagement: authed.input(z.object({ id: z.string().min(1) })).mutation(async ({ ctx, input }) => {
        assertCanView(ctx, input.id);
        return await paLinks.enable(ctx.memberId, input.id);
      }),
      disablePaManagement: authed.input(z.object({ id: z.string().min(1) })).mutation(async ({ ctx, input }) => {
        assertCanView(ctx, input.id);
        return await paLinks.disable(ctx.memberId, input.id);
      }),
      setSkillLevel: authed.input(z.object({ id: z.string().min(1), skillId: z.string().min(1), level: z.literal('workbench') })).mutation(({ ctx, input }) => { assertCanEdit(ctx, input.id); return blueprints.setSkillLevel(input.id, input.skillId, input.level); }),
      setTrigger: authed.input(z.object({ id: z.string().min(1), stageId: z.string().min(1) })).mutation(({ ctx, input }) => {
        const blueprint = assertCanEdit(ctx, input.id);
        if (!blueprint.flow.stages.some(stage => stage.id === input.stageId)) throw new TRPCError({ code: 'BAD_REQUEST', message: '入口步骤不存在' });
        blueprint.flow.triggerStageId = input.stageId;
        return blueprints.saveDraft(input.id, blueprint);
      }),
      setStepSkills: authed.input(z.object({
        id: z.string().min(1),
        stageId: z.string().min(1),
        skills: z.array(z.object({ id: z.string(), name: z.string(), source: z.enum(['skill_library', 'generated', 'builtin']) })),
      })).mutation(({ ctx, input }) => { assertCanEdit(ctx, input.id); return blueprints.setStepSkills(input.id, input.stageId, input.skills); }),
      updateConfig: authed.input(z.object({
        id: z.string().min(1),
        skills: z.array(z.object({ id: z.string(), name: z.string(), source: z.enum(['skill_library', 'generated', 'builtin']) })).optional(),
        rules: z.array(z.unknown()).optional(),
        connectors: z.array(z.object({ id: z.string(), name: z.string(), status: z.enum(['connected', 'pending']), how: z.string() })).optional(),
        knowledge: z.array(z.object({ id: z.string(), name: z.string(), description: z.string().optional(), documents: z.number().int().min(0).optional() })).optional(),
      })).mutation(({ ctx, input }) => {
        assertCanEdit(ctx, input.id);
        return blueprints.updateCapability(input.id, {
        skills: input.skills,
        rules: input.rules as never,
        connectors: input.connectors,
        knowledge: input.knowledge,
        });
      }),
      assignMember: authed.input(z.object({
        id: z.string().min(1), memberId: z.string().min(1), role: z.string().trim().max(40).default('成员'),
      })).mutation(async ({ ctx, input }) => {
        assertCanEdit(ctx, input.id);
        await org.validate(ctx.memberId!, [input.memberId]);
        return blueprints.addMember(input.id, input.memberId, input.role, ctx.memberId!);
      }),
      removeMember: authed.input(z.object({ id: z.string().min(1), memberId: z.string().min(1) })).mutation(async ({ ctx, input }) => {
        assertCanEdit(ctx, input.id);
        const members = blueprints.removeMember(input.id, input.memberId);
        await paLinks.revokeUnauthorized(input.id);
        return members;
      }),
      publishTo: authed.input(z.object({
        id: z.string().min(1),
        assignees: z.array(z.object({ memberId: z.string().min(1), role: z.string().trim().max(40).default('成员') })).min(1).max(500),
      })).mutation(async ({ ctx, input }) => {
        assertCanPublish(ctx, input.id);
        await org.validate(ctx.memberId!, input.assignees.map(item => item.memberId));
        const blueprint = blueprints.get(input.id);
        if (!blueprint) throw new TRPCError({ code: 'NOT_FOUND', message: '工作台不存在' });
        blueprint.assignees = input.assignees;
        blueprint.memberCount = input.assignees.length;
        const published = blueprints.publish(input.id, blueprint, ctx.memberId!);
        await paLinks.revokeUnauthorized(input.id);
        return published;
      }),
      chat: t.router({
        history: authed.input(z.object({ workbenchId: z.string().min(1) })).query(({ ctx, input }) => {
          assertCanView(ctx, input.workbenchId);
          return chat.history(input.workbenchId, ctx.memberId);
        }),
        send: authed.input(z.object({ workbenchId: z.string().min(1), content: z.string().trim().min(1).max(4000) })).mutation(({ ctx, input }) => {
          assertCanView(ctx, input.workbenchId);
          return chat.send(input.workbenchId, ctx.memberId, input.content);
        }),
        answer: authed.input(z.object({
          workbenchId: z.string().min(1),
          toolCallId: z.string().min(1),
          selections: z.record(z.string(), z.array(z.number().int().min(0)).max(20)),
          custom: z.record(z.string(), z.string().max(4000)),
        })).mutation(({ ctx, input }) => {
          assertCanView(ctx, input.workbenchId);
          const selections = Object.fromEntries(Object.entries(input.selections).map(([key, value]) => [Number(key), value]));
          const custom = Object.fromEntries(Object.entries(input.custom).map(([key, value]) => [Number(key), value]));
          return chat.answer(input.workbenchId, ctx.memberId, input.toolCallId, { selections, custom });
        }),
      }),
    }),
    builder: t.router({
      createDraft: authed.mutation(({ ctx }) => builder.createDraft(ctx.memberId!)),
      start: authed.input(z.object({ workbenchId: z.string().min(1) })).mutation(({ ctx, input }) => { assertCanEdit(ctx, input.workbenchId); return builder.start(input.workbenchId, ctx.memberId!); }),
      messages: authed.input(z.object({ workbenchId: z.string().min(1) })).query(({ ctx, input }) => { assertCanEdit(ctx, input.workbenchId); return builder.messages(input.workbenchId, ctx.memberId!); }),
      research: authed.input(z.object({ workbenchId: z.string().min(1) })).query(({ ctx, input }) => { assertCanEdit(ctx, input.workbenchId); return builder.researchState(input.workbenchId); }),
      send: authed.input(z.object({ workbenchId: z.string().min(1), content: z.string().trim().min(1).max(20000) })).mutation(({ ctx, input }) => { assertCanEdit(ctx, input.workbenchId); return builder.send(input.workbenchId, ctx.memberId!, input.content); }),
      answer: authed.input(z.object({
        workbenchId: z.string().min(1),
        toolCallId: z.string().min(1),
        answer: z.object({
          selections: z.record(z.string(), z.array(z.number().int().min(0)).max(8)).default({}),
          custom: z.record(z.string(), z.string().max(2000)).default({}),
          note: z.string().max(2000).optional(),
        }),
      })).mutation(({ ctx, input }) => {
        assertCanEdit(ctx, input.workbenchId);
        const selections = Object.fromEntries(Object.entries(input.answer.selections).map(([key, value]) => [Number(key), value]));
        const custom = Object.fromEntries(Object.entries(input.answer.custom).map(([key, value]) => [Number(key), value]));
        return builder.answer(input.workbenchId, ctx.memberId!, input.toolCallId, { selections, custom, note: input.answer.note });
      }),
      publish: authed.input(z.object({ workbenchId: z.string().min(1) })).mutation(({ ctx, input }) => { assertCanPublish(ctx, input.workbenchId); return builder.publish(input.workbenchId); }),
    }),
    blueprint: t.router({
      list: admin.query(({ ctx }) => blueprints.listFor(ctx.memberId!)),
      get: authed.input(z.object({ id: z.string().min(1) })).query(({ ctx, input }) => {
        const blueprint = assertCanEdit(ctx, input.id);
        if (!blueprint) throw new TRPCError({ code: 'NOT_FOUND', message: '工作台不存在' });
        return blueprint;
      }),
      publish: admin.input(z.object({
        id: z.string().min(1).optional(),
        name: z.string().trim().min(1).max(60).optional(),
        members: z.number().int().min(0).max(10000).optional(),
        definition: z.unknown().optional(),
      })).mutation(({ ctx, input }) => {
        if (input.id) {
          assertCanPublish(ctx, input.id);
          return blueprints.publish(input.id, input.definition as Blueprint | undefined);
        }
        if (!input.name || !input.definition) throw new TRPCError({ code: 'BAD_REQUEST', message: '新建工作台需要名称与蓝图结构' });
        return blueprints.create({ name: input.name, definition: input.definition as Blueprint, members: input.members, actor: ctx.memberId });
      }),
    }),
  });
}

export type AppRouter = ReturnType<typeof createRouter>;
