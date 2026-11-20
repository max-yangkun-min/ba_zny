import type { FastifyInstance } from 'fastify';
import type { ContextAttachment } from '@blade-hq/agent-client';
import { z } from 'zod';
import type { BaIdentity } from './ba-identity.js';
import type { Engine } from './engine.js';
import type { Store } from './store.js';

const linkInput = z.object({
  workbenchId: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  hookUrl: z.url().max(2000),
  itemsUrl: z.url().max(2000),
  viewUrl: z.string().max(2000).default(''),
});

export function workbenchRuleText(name: string, hookUrl: string, itemsUrl: string) {
  return `工作台「${name}」交给助手管理：有需要它推进的事，向 ${hookUrl} POST JSON 发起任务；事项、阶段和卡点用 ${itemsUrl} 只读查看。`;
}

export function workbenchContext(store: Store, owner: string): ContextAttachment {
  const content = store.workbenchLinks(owner)
    .map(link => workbenchRuleText(link.name, link.hookUrl, link.itemsUrl)).join('\n');
  return content
    ? { id: 'pa:workbench-links', label: '已接入工作台', content, update_format: 'diff' }
    : { id: 'pa:workbench-links', label: '已接入工作台', content: '', action: 'remove' };
}

/**
 * 工作台接入：组织智能体的用户在那边勾选「由我的 PA 管理」后直接调这里。
 *
 * 身份来自调用方携带的 BA 凭据（由 BaIdentity 向 BA 核验），所以这里不需要
 * 浏览器会话。接口只做工作台接入这一件事：写一条规则 + 记录地址，或按工作台
 * 删除它们；不开放通用规则增删改。
 */
export function registerWorkbenchLinks(app: FastifyInstance, engine: Engine, identity: BaIdentity) {
  app.post('/api/workbench-links', async (request, reply) => {
    const user = await identity.identity(request.headers.authorization);
    if (!user) return reply.code(401).send({ error: '凭据无效或已过期' });
    const owner = user.id;
    const parsed = linkInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: '工作台接入信息不完整' });
    const input = parsed.data;
    // 用户可能还没在这个 PA 上登录过；先把最小用户行补上，规则才有归属。
    engine.store.ensureUser({ id: owner, name: user.name, avatar: null });
    const link = engine.store.transaction(() => {
      const existing = engine.store.workbenchLink(owner, input.workbenchId);
      if (existing?.ruleId) engine.store.deleteRule(owner, existing.ruleId);
      return engine.store.saveWorkbenchLink(owner, input);
    });
    engine.store.event(owner, 'workbench');
    return { workbenchId: link.workbenchId };
  });

  app.delete('/api/workbench-links/:workbenchId', async (request, reply) => {
    const user = await identity.identity(request.headers.authorization);
    if (!user) return reply.code(401).send({ error: '凭据无效或已过期' });
    const owner = user.id;
    const { workbenchId } = request.params as { workbenchId: string };
    const link = engine.store.deleteWorkbenchLink(owner, workbenchId);
    if (!link) return reply.code(404).send({ error: '这个工作台没有接入当前助手' });
    if (link.ruleId) engine.store.deleteRule(owner, link.ruleId);
    engine.store.event(owner, 'workbench');
    return { ok: true };
  });
}
