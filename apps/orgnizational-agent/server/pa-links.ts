import type { BlueprintRepo } from './blueprints.js';
import type { Config } from './config.js';
import type { Store } from './store.js';
import type { WorkbenchIntegrations } from './integrations.js';

export interface PaManagement {
  enabled: boolean;
  updatedAt: string | null;
}

interface LinkRow { enabled: number; rule_id: string | null; updated_at: string }

/**
 * 每个用户自己决定哪些工作台交给自己的 PA。
 *
 * 状态按 (member_id, workbench_id) 存，不是工作台级开关：同一个人可以只把其中
 * 几个交给助手，另一个人对同一个工作台的勾选互不影响。
 *
 * 勾选时直接调用户自己的 PA：把发起地址和只读事项地址交给它，PA 写入一条规则
 * 并返回 ruleId；取消勾选按这个 ruleId 删除。OA 只存 ruleId，不复制规则文本。
 */
export class WorkbenchPaLinks {
  constructor(
    private readonly store: Store,
    private readonly integrations: WorkbenchIntegrations,
    private readonly blueprints: BlueprintRepo,
    private readonly config: Config,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS workbench_pa_links(
        member_id TEXT NOT NULL,
        workbench_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        rule_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(member_id, workbench_id));
      CREATE INDEX IF NOT EXISTS workbench_pa_links_member ON workbench_pa_links(member_id);
    `);
    const columns = this.store.db.prepare('PRAGMA table_info(workbench_pa_links)').all() as unknown as { name: string }[];
    if (!columns.some(column => column.name === 'rule_id')) {
      this.store.db.exec('ALTER TABLE workbench_pa_links ADD COLUMN rule_id TEXT');
    }
  }

  status(memberId: string, workbenchId: string): PaManagement {
    const row = this.store.get<LinkRow>('SELECT enabled,rule_id,updated_at FROM workbench_pa_links WHERE member_id=? AND workbench_id=?', memberId, workbenchId);
    return { enabled: Boolean(row?.enabled), updatedAt: row?.updated_at ?? null };
  }

  /** 勾选：交给用户自己的 PA，并记住它返回的规则 id。 */
  async enable(memberId: string, workbenchId: string): Promise<PaManagement> {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    if (!this.config.paUrl) throw new Error('还没有配置助手地址，暂时不能交给助手');
    const existing = this.store.get<LinkRow>('SELECT enabled,rule_id,updated_at FROM workbench_pa_links WHERE member_id=? AND workbench_id=?', memberId, workbenchId);
    if (existing?.enabled && existing.rule_id) return this.status(memberId, workbenchId);

    // 已有发起地址就沿用；没有才生成，避免轮换掉别人正在用的 Token。
    if (!this.integrations.info(workbenchId).startUrl) this.integrations.rotate(workbenchId);
    const info = this.integrations.info(workbenchId);
    if (!info.startUrl || !info.itemsUrl) throw new Error('工作台还没有对外地址，暂时不能交给助手');
    const response = await this.call(memberId, 'POST', '/api/workbench-links', {
      workbenchId,
      name: blueprint.name,
      hookUrl: info.startUrl,
      itemsUrl: info.itemsUrl,
      viewUrl: `${this.config.publicUrl.replace(/\/$/, '')}/#/workbench/${encodeURIComponent(workbenchId)}`,
    });
    if (!response.ok) throw new Error(this.describe(response.status, '接入'));
    const body = await response.json().catch(() => null) as { ruleId?: unknown } | null;
    if (typeof body?.ruleId !== 'string' || !body.ruleId) throw new Error('助手没有返回规则 id，请稍后重试');

    const now = new Date().toISOString();
    this.store.run(`
      INSERT INTO workbench_pa_links(member_id,workbench_id,enabled,rule_id,created_at,updated_at) VALUES(?,?,1,?,?,?)
      ON CONFLICT(member_id,workbench_id) DO UPDATE SET enabled=1, rule_id=excluded.rule_id, updated_at=excluded.updated_at
    `, memberId, workbenchId, body.ruleId, now, now);
    return this.status(memberId, workbenchId);
  }

  /** 取消勾选：让 PA 删掉那条规则，再清本地状态。 */
  async disable(memberId: string, workbenchId: string): Promise<PaManagement> {
    const existing = this.store.get<LinkRow>('SELECT enabled,rule_id,updated_at FROM workbench_pa_links WHERE member_id=? AND workbench_id=?', memberId, workbenchId);
    if (!existing) return this.status(memberId, workbenchId);
    if (this.config.paUrl && existing.rule_id) {
      const response = await this.call(memberId, 'DELETE', `/api/workbench-links/${encodeURIComponent(workbenchId)}`, undefined, workbenchId);
      // 404 表示 PA 那边已经没有这条规则了，本地清掉即可。
      if (!response.ok && response.status !== 404) throw new Error(this.describe(response.status, '解除'));
    }
    this.store.run(
      'UPDATE workbench_pa_links SET enabled=0, rule_id=NULL, updated_at=? WHERE member_id=? AND workbench_id=?',
      new Date().toISOString(), memberId, workbenchId,
    );
    return this.status(memberId, workbenchId);
  }

  private async call(memberId: string, method: 'POST' | 'DELETE', path: string, body?: unknown, storedWorkbenchId?: string): Promise<Response> {
    const token = this.store.token(memberId);
    try {
      return await this.fetchImpl(`${this.config.paUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(8_000),
      });
    } catch (error) {
      const reason = error instanceof Error && error.name === 'TimeoutError' ? '你的助手暂时没有响应' : '暂时连不上你的助手';
      throw new Error(storedWorkbenchId ? `${reason}，工作台仍是交给助手的状态，请稍后重试` : `${reason}，请稍后重试`);
    }
  }

  private describe(status: number, action: string): string {
    if (status === 401) return '助手没有接受这次登录凭据，请重新登录后再试';
    if (status === 403) return `助手拒绝了这次${action}请求`;
    return `助手暂时不可用（${status}），请稍后重试`;
  }
}
