import type { BlueprintRepo } from './blueprints.js';
import type { Config } from './config.js';
import type { Store } from './store.js';
import type { WorkbenchIntegrationInfo, WorkbenchIntegrations } from './integrations.js';

export interface PaManagement {
  enabled: boolean;
  updatedAt: string | null;
  error: string | null;
}

interface LinkRow { enabled: number; updated_at: string; last_error: string | null }
interface LinkFailure { memberId: string; error: string }

/**
 * 每个用户自己决定哪些工作台交给自己的 PA。
 *
 * 状态按 (member_id, workbench_id) 存，不是工作台级开关：同一个人可以只把其中
 * 几个交给助手，另一个人对同一个工作台的勾选互不影响。
 *
 * 勾选时把发起地址和只读事项地址交给用户自己的 PA，取消勾选时按工作台 ID 解除接入。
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
        last_error TEXT,
        PRIMARY KEY(member_id, workbench_id));
      CREATE INDEX IF NOT EXISTS workbench_pa_links_member ON workbench_pa_links(member_id);
    `);
    const columns = this.store.db.prepare('PRAGMA table_info(workbench_pa_links)').all() as unknown as { name: string }[];
    if (!columns.some(column => column.name === 'last_error')) {
      this.store.db.exec('ALTER TABLE workbench_pa_links ADD COLUMN last_error TEXT');
    }
  }

  status(memberId: string, workbenchId: string): PaManagement {
    const row = this.link(memberId, workbenchId);
    return { enabled: Boolean(row?.enabled), updatedAt: row?.updated_at ?? null, error: row?.last_error ?? null };
  }

  async enable(memberId: string, workbenchId: string): Promise<PaManagement> {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    const existing = this.link(memberId, workbenchId);
    if (existing?.enabled && !existing.last_error) return this.status(memberId, workbenchId);
    if (!this.config.paUrl) throw new Error('还没有配置助手地址，暂时不能交给助手');

    // 已有发起地址就沿用；没有才生成，避免轮换掉别人正在用的 Token。
    let info = this.integrations.info(workbenchId);
    if (!info.startUrl) info = this.integrations.rotate(workbenchId).info;
    await this.postLink(memberId, workbenchId, blueprint.name, info);
    this.saveStatus(memberId, workbenchId, true, null);
    return this.status(memberId, workbenchId);
  }

  async disable(memberId: string, workbenchId: string): Promise<PaManagement> {
    const existing = this.link(memberId, workbenchId);
    if (!existing) return this.status(memberId, workbenchId);
    if (this.config.paUrl && (existing.enabled || existing.last_error)) {
      const response = await this.deleteLink(memberId, workbenchId);
      if (!response.ok && response.status !== 404) throw new Error(this.describe(response.status, '解除'));
    }
    this.saveStatus(memberId, workbenchId, false, null);
    return this.status(memberId, workbenchId);
  }

  async syncWorkbench(workbenchId: string): Promise<{ synced: number; failed: LinkFailure[] }> {
    const { failed } = await this.revokeUnauthorized(workbenchId);
    const members = this.store.all<{ member_id: string }>(
      'SELECT member_id FROM workbench_pa_links WHERE workbench_id=? AND enabled=1', workbenchId,
    );
    const result = { synced: 0, failed };
    if (!members.length) return result;
    const info = this.integrations.info(workbenchId);
    for (const { member_id: memberId } of members) {
      // 前一位成员的网络请求期间，查看权限可能已变更。
      const blueprint = this.blueprints.get(workbenchId);
      if (!blueprint || this.blueprints.viewError(blueprint, this.store.member(memberId))) continue;
      try {
        await this.postLink(memberId, workbenchId, blueprint.name, info);
      } catch (cause) {
        result.failed.push(this.recordFailure('sync', memberId, workbenchId, cause));
        continue;
      }
      this.saveStatus(memberId, workbenchId, true, null);
      result.synced++;
    }
    return result;
  }

  async removeWorkbench(workbenchId: string): Promise<{ removed: number; failed: LinkFailure[] }> {
    this.store.run('DELETE FROM workbench_pa_links WHERE workbench_id=? AND enabled=0 AND last_error IS NULL', workbenchId);
    return this.cleanupLinks(workbenchId, this.activeLinks(workbenchId));
  }

  async revokeUnauthorized(workbenchId: string): Promise<{ removed: number; failed: LinkFailure[] }> {
    const blueprint = this.blueprints.get(workbenchId);
    const members = this.activeLinks(workbenchId).filter(({ member_id }) =>
      !blueprint || this.blueprints.viewError(blueprint, this.store.member(member_id)),
    );
    return this.cleanupLinks(workbenchId, members);
  }

  private activeLinks(workbenchId: string): { member_id: string }[] {
    return this.store.all<{ member_id: string }>(
      'SELECT member_id FROM workbench_pa_links WHERE workbench_id=? AND (enabled=1 OR last_error IS NOT NULL)', workbenchId,
    );
  }

  private async cleanupLinks(workbenchId: string, members: { member_id: string }[]): Promise<{ removed: number; failed: LinkFailure[] }> {
    const result = { removed: 0, failed: [] as LinkFailure[] };
    for (const { member_id: memberId } of members) {
      try {
        const response = await this.deleteLink(memberId, workbenchId);
        if (response.status !== 200 && response.status !== 404) throw new Error(this.describe(response.status, '解除'));
      } catch (cause) {
        result.failed.push(this.recordFailure('cleanup', memberId, workbenchId, cause));
        continue;
      }
      this.store.run('DELETE FROM workbench_pa_links WHERE member_id=? AND workbench_id=?', memberId, workbenchId);
      result.removed++;
    }
    return result;
  }

  async retryPendingCleanups(): Promise<number> {
    const workbenches = this.store.all<{ workbench_id: string; exists_locally: number }>(`
      SELECT DISTINCT links.workbench_id, (blueprints.id IS NOT NULL) AS exists_locally
      FROM workbench_pa_links AS links LEFT JOIN blueprints ON blueprints.id=links.workbench_id
      WHERE blueprints.id IS NULL OR links.last_error IS NOT NULL
    `);
    let removed = 0;
    for (const { workbench_id: workbenchId, exists_locally: existsLocally } of workbenches) {
      const result = existsLocally ? await this.revokeUnauthorized(workbenchId) : await this.removeWorkbench(workbenchId);
      removed += result.removed;
    }
    return removed;
  }

  private link(memberId: string, workbenchId: string): LinkRow | undefined {
    return this.store.get<LinkRow>('SELECT enabled,updated_at,last_error FROM workbench_pa_links WHERE member_id=? AND workbench_id=?', memberId, workbenchId);
  }

  private saveStatus(memberId: string, workbenchId: string, enabled: boolean, error: string | null): void {
    const now = new Date().toISOString();
    this.store.run(`
      INSERT INTO workbench_pa_links(member_id,workbench_id,enabled,rule_id,created_at,updated_at,last_error) VALUES(?,?,?,NULL,?,?,?)
      ON CONFLICT(member_id,workbench_id) DO UPDATE SET enabled=excluded.enabled, rule_id=NULL, updated_at=excluded.updated_at, last_error=excluded.last_error
    `, memberId, workbenchId, Number(enabled), now, now, error);
  }

  private recordFailure(action: 'sync' | 'cleanup', memberId: string, workbenchId: string, cause: unknown): LinkFailure {
    const error = cause instanceof Error ? cause.message : String(cause);
    console.warn(`[workbench] PA link ${action} failed`, { workbenchId, memberId, error });
    this.saveStatus(memberId, workbenchId, false, error);
    return { memberId, error };
  }

  private async postLink(memberId: string, workbenchId: string, name: string, info: WorkbenchIntegrationInfo): Promise<void> {
    if (!info.startUrl || !info.itemsUrl) throw new Error('工作台还没有对外地址，暂时不能交给助手');
    const response = await this.call(memberId, 'POST', '/api/workbench-links', {
      workbenchId,
      name,
      hookUrl: info.startUrl,
      itemsUrl: info.itemsUrl,
      viewUrl: `${this.config.publicUrl.replace(/\/$/, '')}/#/workbench/${encodeURIComponent(workbenchId)}`,
    });
    if (!response.ok) throw new Error(this.describe(response.status, '接入'));
    const body = await response.json().catch(() => null) as { workbenchId?: unknown } | null;
    if (typeof body?.workbenchId !== 'string' || !body.workbenchId) throw new Error('助手没有返回工作台 ID，请稍后重试');
  }

  private deleteLink(memberId: string, workbenchId: string): Promise<Response> {
    return this.call(memberId, 'DELETE', `/api/workbench-links/${encodeURIComponent(workbenchId)}`);
  }

  private async call(memberId: string, method: 'POST' | 'DELETE', path: string, body?: unknown): Promise<Response> {
    if (!this.config.paUrl) throw new Error('还没有配置助手地址，暂时不能连接助手');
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
      throw new Error(`${reason}，请稍后重试`);
    }
  }

  private describe(status: number, action: string): string {
    if (status === 401) return '助手没有接受这次登录凭据，请重新登录后再试';
    if (status === 403) return `助手拒绝了这次${action}请求`;
    return `助手暂时不可用（${status}），请稍后重试`;
  }
}
