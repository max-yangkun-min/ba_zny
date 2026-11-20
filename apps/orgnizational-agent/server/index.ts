import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { fastifyTRPCPlugin, type CreateFastifyContextOptions } from '@trpc/server/adapters/fastify';
import { existsSync } from 'node:fs';
import { loadConfig, projectRoot } from './config.js';
import { join } from 'node:path';
import { Store } from './store.js';
import { registerAuth } from './auth.js';
import { createRouter } from './router.js';
import { BlueprintRepo } from './blueprints.js';
import { BuilderService } from './builder.js';
import { ExternalConfirmations } from './external.js';
import { OrgDirectory } from './org.js';
import { SkillsDirectory } from './skills.js';
import { backupData, backupDirFor, restoreIfMissing, scheduleBackup } from './backup.js';
import { WorkbenchIntegrations } from './integrations.js';
import { WorkbenchPaLinks } from './pa-links.js';
import { OAuthPatProvider } from './oauth-pat.js';
import { KnowledgeDirectory } from './knowledge.js';
import { ConnectorsDirectory } from './connectors.js';
import { PositionBlueprintRepo } from './position-blueprints.js';
import { RuntimeService } from './runtime.js';
import { WorkbenchAgents } from './workbench-agents.js';
import { WorkbenchChat } from './workbench-chat.js';
import { TeamsDirectory } from './teams.js';
import { renderConfirmationPage, renderPointConfirmationPage } from './external-page.js';

export async function createApp(config = loadConfig()) {
  const backupDir = backupDirFor(config.dataDir);
  restoreIfMissing(config.dataDir, backupDir);
  console.log(`[store] 数据目录 ${config.dataDir}`);
  const store = new Store(config.dataDir);
  const members = store.members().length;
  const sessions = store.get<{ n: number }>('SELECT count(*) AS n FROM logins WHERE expires>?', Date.now())?.n ?? 0;
  console.log(`[store] ${members} 位成员 · ${sessions} 个有效登录`);
  const blueprints = new BlueprintRepo(store.db, () => scheduleBackup(store, config.dataDir, backupDir), () => backupData(store, config.dataDir, backupDir));
  blueprints.init();
  backupData(store, config.dataDir, backupDir);
  const integrations = new WorkbenchIntegrations(store, config, blueprints);
  const paLinks = new WorkbenchPaLinks(store, integrations, blueprints, config);
  const external = new ExternalConfirmations(store, config.publicUrl);
  const org = new OrgDirectory(store, config);
  const skills = new SkillsDirectory(store, config);
  const knowledge = new KnowledgeDirectory(store, config);
  const connectors = new ConnectorsDirectory(store, config);
  const positions = new PositionBlueprintRepo(store.db, config.organizationId, config.organizationName);
  positions.init();
  const runtime = new RuntimeService(store, blueprints, config.baUrl);
  const agents = new WorkbenchAgents(store, config, blueprints, runtime);
  const workbenchChat = new WorkbenchChat(store, config, blueprints, runtime, (itemId, text) => agents.notify(itemId, text));
  const teams = new TeamsDirectory(config, new OAuthPatProvider(store, config));
  void agents.resumeActive().then(count => { if (count) console.log('[workbench] resumed task agents', count); }).catch(error => console.error('[workbench] resume agents failed', error));
  const patrolTimer = setInterval(() => {
    void agents.patrol().then(count => { if (count) console.log('[workbench] patrol nudged', count); }).catch(error => console.error('[workbench] patrol failed', error));
    void paLinks.retryPendingCleanups().catch(error => console.warn('[workbench] PA link cleanup retry failed', error));
  }, 5 * 60 * 1000);
  patrolTimer.unref();
  const builder = new BuilderService(config, store, blueprints, org, integrations, skills, knowledge, connectors);
  const app = Fastify({
    logger: { level: 'info', redact: ['req.headers.authorization', 'req.headers.cookie'] },
  });

  await app.register(cookie);
  registerAuth(app, config, store, memberId => blueprints.claimSeeded(memberId));
  app.get('/api/health', () => ({ ok: true }));

  app.get('/api/workbench/:id/confirmation-index/:pointId/:token', async (request, reply) => {
    const { id, pointId, token } = request.params as { id: string; pointId: string; token: string };
    if (!integrations.verifyConfirmationIndex(id, pointId, token)) return reply.code(401).send({ error: '确认索引 Token 无效' });
    try { return { ok: true, ...integrations.confirmationIndex(id, pointId) }; }
    catch (error) { return reply.code(404).send({ error: error instanceof Error ? error.message : '确认点不存在' }); }
  });

  app.post('/api/workbench/:id/confirmations/:pointId/:itemId/:token', async (request, reply) => {
    const { id, pointId, itemId, token } = request.params as { id: string; pointId: string; itemId: string; token: string };
    if (!integrations.verifyItemConfirmation(id, pointId, itemId, token)) return reply.code(401).send({ error: '任务确认链接无效，或该任务已经离开这个确认点' });
    const confirmed = integrations.confirmItem(id, pointId, itemId, request.body);
    void agents.externalConfirmed(id, pointId, itemId, request.body).catch(error => console.error('[workbench] external notify failed', error));
    return { ok: true, ...confirmed };
  });

  // 旧的确认点级链接不再生效：它无法区分同一阶段里的不同任务。
  app.post('/api/workbench/:id/confirmations/:pointId/:token', async (_request, reply) => {
    return reply.code(410).send({ error: '这个确认链接已停用，请从具体任务详情重新打开确认页' });
  });

  app.post('/api/workbench/:id/confirm/:token', async (request, reply) => {
    const { id, token } = request.params as { id: string; token: string };
    const info = external.info(token);
    if (!info || info.workbenchId !== id) return reply.code(404).send({ error: '确认链接无效或不属于这个工作台' });
    const confirmed = external.confirmByToken(token);
    if (!confirmed) return reply.code(404).send({ error: '确认链接无效或已过期' });
    return { ok: true, confirmation: confirmed };
  });

  app.post('/api/workbench/:id/runtime/:itemId/advance/:token', async (request, reply) => {
    const { id, itemId, token } = request.params as { id: string; itemId: string; token: string };
    if (!integrations.verify(id, token)) return reply.code(401).send({ error: '工作台接口 Token 无效' });
    try {
      return { ok: true, item: runtime.advance(id, itemId, 'ai', 'AI') };
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : '不能推进' });
    }
  });

  app.post('/api/workbench/:id/runtime/:itemId/complete/:token', async (request, reply) => {
    const { id, itemId, token } = request.params as { id: string; itemId: string; token: string };
    if (!integrations.verify(id, token)) return reply.code(401).send({ error: '工作台接口 Token 无效' });
    try { return { ok: true, item: runtime.complete(id, itemId, 'ai') }; }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : '不能完成' }); }
  });

  app.get('/api/workbench/:id/members/:token', async (request, reply) => {
    const { id, token } = request.params as { id: string; token: string };
    if (!integrations.verify(id, token)) return reply.code(401).send({ error: '工作台接口 Token 无效' });
    return { members: integrations.members(id) };
  });

  // 只读查看事项；和发起 Webhook 共用同一个 token，不另加权限层。
  app.get('/api/workbench/:id/items/:token', async (request, reply) => {
    const { id, token } = request.params as { id: string; token: string };
    if (!integrations.verify(id, token)) return reply.code(401).send({ error: '工作台接口 Token 无效' });
    try {
      const { items } = runtime.list(id);
      return { items: items.map(item => ({
        id: item.id, title: item.title, issueKey: item.issueKey, status: item.status,
        assigneeId: item.assigneeId ?? null, pending: item.pending.kind,
        updatedAt: item.updatedAt, completedAt: item.completedAt ?? null,
      })) };
    } catch (error) {
      return reply.code(404).send({ error: error instanceof Error ? error.message : '工作台不存在' });
    }
  });


  app.post('/api/workbench/:id/start/:token', async (request, reply) => {
    const { id, token } = request.params as { id: string; token: string };
    if (!integrations.verify(id, token)) return reply.code(401).send({ error: '工作台接口 Token 无效' });
    const body = request.body && typeof request.body === 'object' ? request.body as Record<string, unknown> : {};
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 120) : undefined;
    const content = typeof body.content === 'string' ? body.content : typeof body.description === 'string' ? body.description : '';
    const requestedAssignee = typeof body.assigneeId === 'string' ? body.assigneeId.trim() : typeof body.assignee_id === 'string' ? body.assignee_id.trim() : '';
    const payload = { ...body, ...(title ? { title } : {}), ...(content ? { content } : {}) };
    const run = integrations.start(id, payload);
    let item;
    try {
      item = runtime.createFromStart(id, 'webhook', payload, title, undefined, undefined, requestedAssignee || undefined);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : '发起任务失败' });
    }
    void agents.start(item.id).catch(error => console.error('[workbench] task agent start failed', { itemId: item.id, error: String(error) }));
    return { ...run, workbenchId: id, itemId: item.id, stageId: item.stageId, assigneeId: item.assigneeId };
  });

  app.get('/api/external/confirm/:token', async (request, reply) => {
    const info = external.info((request.params as { token: string }).token);
    if (!info) return reply.code(404).send({ error: '确认链接无效或已过期' });
    return info;
  });
  app.post('/api/external/confirm/:token', async (request, reply) => {
    const info = external.confirmByToken((request.params as { token: string }).token);
    if (!info) return reply.code(404).send({ error: '确认链接无效或已过期' });
    return { ok: true, confirmation: info };
  });
  app.get('/external/confirm-point/:id/:pointId/:itemId/:token', async (request, reply) => {
    const { id, pointId, itemId, token } = request.params as { id: string; pointId: string; itemId: string; token: string };
    if (!integrations.verifyItemConfirmation(id, pointId, itemId, token)) return reply.code(404).type('text/html; charset=utf-8').send('<!doctype html><meta charset="utf-8"><p>确认链接无效、已过期，或这个任务已经离开当前确认点。</p>');
    const point = integrations.itemConfirmation(id, pointId, itemId);
    const blueprint = blueprints.get(id);
    if (!point || !blueprint) return reply.code(404).type('text/html; charset=utf-8').send('<!doctype html><meta charset="utf-8"><p>确认点已不在流程里。</p>');
    return reply.type('text/html; charset=utf-8').send(renderPointConfirmationPage({
      workbenchName: blueprint.name,
      itemTitle: point.itemTitle,
      label: point.label,
      description: point.description,
      actor: point.actor,
      role: point.role,
      workbenchId: id,
      pointId,
      itemId,
      token,
      confirmed: point.confirmed,
    }));
  });

  // 旧的三段确认页不再可用。
  app.get('/external/confirm-point/:id/:pointId/:token', async (_request, reply) => {
    return reply.code(410).type('text/html; charset=utf-8').send('<!doctype html><meta charset="utf-8"><p>这个确认链接已停用，请从具体任务详情重新打开确认页。</p>');
  });

  app.get('/external/confirm/:token', async (request, reply) => {
    const token = (request.params as { token: string }).token;
    const info = external.info(token);
    return reply.code(info ? 200 : 404).type('text/html; charset=utf-8').send(renderConfirmationPage(info, token));
  });

  await app.register(fastifyTRPCPlugin, {
    prefix: '/api/trpc',
    trpcOptions: {
      router: createRouter(store, blueprints, builder, external, org, skills, integrations, knowledge, connectors, positions, runtime, agents, workbenchChat, teams, paLinks),
      createContext: ({ req }: CreateFastifyContextOptions) => ({
        store,
        blueprints,
        builder,
        external,
        org,
        integrations,
        knowledge,
        connectors,
        positions,
        runtime,
        agents,
        chat: workbenchChat,
        teams,
        paLinks,
        memberId: store.authenticate(req.cookies.oa_session),
      }),
      onError: ({ error }: { error: { code: string; message: string } }) => {
        if (error.code === 'INTERNAL_SERVER_ERROR') app.log.error({ message: error.message }, 'API error');
      },
    },
  });

  const webRoot = join(projectRoot(), 'dist/web');
  if (existsSync(join(webRoot, 'index.html'))) {
    await app.register(fastifyStatic, { root: webRoot, prefix: '/' });
    app.setNotFoundHandler((request, reply) =>
      request.url.startsWith('/api/') ? reply.code(404).send({ error: '接口不存在' }) : reply.sendFile('index.html'),
    );
  }

  app.addHook('onClose', async () => { backupData(store, config.dataDir, backupDir); store.close(); });
  return { app, store, config, external };
}

if (!process.argv.includes('--no-listen')) {
  const { app, config } = await createApp();
  await app.listen({ host: config.host, port: config.port });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void app.close().then(() => process.exit(0)));
  }
}
