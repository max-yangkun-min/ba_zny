import { randomBytes, randomUUID } from 'node:crypto';
import type { BlueprintRepo } from './blueprints.js';
import type { Config } from './config.js';
import type { Store } from './store.js';
import { deriveConfirmations, type ConfirmationPoint } from '../shared/blueprint.js';

interface TokenRow { workbench_id: string; token: string | null; hint: string; created_at: string }
interface ConfirmationTokenRow { workbench_id: string; point_id: string; token: string; hint: string; created_at: string }
interface ItemConfirmationTokenRow { workbench_id: string; point_id: string; item_id: string; token: string; hint: string; created_at: string }

export interface ConfirmationWebhook {
  id: string;
  stageId: string;
  kind: ConfirmationPoint['kind'];
  label: string;
  description: string;
  actor: string;
  role: string;
  ruleId?: string;
  chainId?: string;
  nodeId?: string;
  webhook: string;
  pageUrl: string;
  webhookTemplate: string;
  pageUrlTemplate: string;
  indexUrl: string;
  hasToken: boolean;
  hint: string | null;
}

export interface ItemConfirmation {
  id: string;
  itemId: string;
  itemTitle: string;
  stageId: string;
  label: string;
  description: string;
  actor: string;
  role: string;
  pageUrl: string;
  webhook: string;
  confirmed: boolean;
}

export interface IntegrationMember { id: string; name: string; role: string }

export interface WorkbenchIntegrationInfo {
  startUrl: string | null;
  membersUrl: string | null;
  itemsUrl: string | null;
  members: IntegrationMember[];
  confirmations: ConfirmationWebhook[];
  hasToken: boolean;
  hint: string | null;
}

/**
 * 对外集成：
 * - 发起工作：每个工作台一个 token；
 * - 确认：只为流程里实际存在的确认点生成，每个确认点一个独立 token。
 *   确认点从 stage.human / stage.counterparty 推导，流程删掉卡点后旧 webhook 自动移除。
 */
export class WorkbenchIntegrations {
  constructor(private readonly store: Store, private readonly config: Config, private readonly blueprints: BlueprintRepo) {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS workbench_api_tokens(
        workbench_id TEXT PRIMARY KEY,
        token TEXT,
        hint TEXT NOT NULL,
        created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workbench_confirmation_tokens(
        workbench_id TEXT NOT NULL,
        point_id TEXT NOT NULL,
        token TEXT NOT NULL,
        hint TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(workbench_id, point_id));
      CREATE TABLE IF NOT EXISTS workbench_confirmation_index_tokens(
        workbench_id TEXT NOT NULL,
        point_id TEXT NOT NULL,
        token TEXT NOT NULL,
        hint TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(workbench_id, point_id));
      CREATE TABLE IF NOT EXISTS workbench_item_confirmation_tokens(
        workbench_id TEXT NOT NULL,
        point_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        token TEXT NOT NULL,
        hint TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(workbench_id, point_id, item_id));
      CREATE TABLE IF NOT EXISTS workbench_confirmation_events(
        id TEXT PRIMARY KEY,
        workbench_id TEXT NOT NULL,
        point_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        stage_id TEXT,
        created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workbench_runs(
        id TEXT PRIMARY KEY,
        workbench_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        stage_id TEXT,
        created_at TEXT NOT NULL);
    `);
    const runColumns = this.store.db.prepare('PRAGMA table_info(workbench_runs)').all() as unknown as { name: string }[];
    if (!runColumns.some(column => column.name === 'stage_id')) this.store.db.exec('ALTER TABLE workbench_runs ADD COLUMN stage_id TEXT');
    const eventColumns = this.store.db.prepare('PRAGMA table_info(workbench_confirmation_events)').all() as unknown as { name: string }[];
    if (!eventColumns.some(column => column.name === 'item_id')) this.store.db.exec('ALTER TABLE workbench_confirmation_events ADD COLUMN item_id TEXT');
    if (!eventColumns.some(column => column.name === 'stage_id')) this.store.db.exec('ALTER TABLE workbench_confirmation_events ADD COLUMN stage_id TEXT');
    const columns = this.store.db.prepare('PRAGMA table_info(workbench_api_tokens)').all() as unknown as { name: string }[];
    if (columns.some(column => column.name === 'token_hash')) {
      this.store.db.exec('DROP TABLE workbench_api_tokens');
      this.store.db.exec(`CREATE TABLE workbench_api_tokens(
        workbench_id TEXT PRIMARY KEY,
        token TEXT,
        hint TEXT NOT NULL,
        created_at TEXT NOT NULL);`);
    }
  }

  info(workbenchId: string): WorkbenchIntegrationInfo {
    const row = this.store.get<TokenRow>('SELECT * FROM workbench_api_tokens WHERE workbench_id=?', workbenchId);
    const token = row?.token ? this.store.unseal(row.token) : null;
    const base = this.config.publicUrl.replace(/\/$/, '');
    return {
      startUrl: token ? `${base}/api/workbench/${encodeURIComponent(workbenchId)}/start/${encodeURIComponent(token)}` : null,
      membersUrl: token ? `${base}/api/workbench/${encodeURIComponent(workbenchId)}/members/${encodeURIComponent(token)}` : null,
      itemsUrl: token ? `${base}/api/workbench/${encodeURIComponent(workbenchId)}/items/${encodeURIComponent(token)}` : null,
      members: this.members(workbenchId),
      confirmations: this.confirmationWebhooks(workbenchId),
      hasToken: Boolean(token),
      hint: row?.hint ?? null,
    };
  }

  members(workbenchId: string): IntegrationMember[] {
    return this.blueprints.members(workbenchId).map(member => ({
      id: member.member_id,
      name: this.store.member(member.member_id)?.display_name ?? member.member_id,
      role: member.role,
    }));
  }

  rotate(workbenchId: string): { token: string; info: WorkbenchIntegrationInfo } {
    if (!this.blueprints.get(workbenchId)) throw new Error('工作台不存在');
    const token = this.newToken();
    this.store.run(`
      INSERT INTO workbench_api_tokens(workbench_id,token,hint,created_at) VALUES(?,?,?,?)
      ON CONFLICT(workbench_id) DO UPDATE SET token=excluded.token, hint=excluded.hint, created_at=excluded.created_at
    `, workbenchId, this.store.seal(token), token.slice(-6), new Date().toISOString());
    return { token, info: this.info(workbenchId) };
  }

  rotateConfirmation(workbenchId: string, pointId: string): { token: string; info: WorkbenchIntegrationInfo } {
    const point = this.point(workbenchId, pointId);
    if (!point) throw new Error('确认点不存在，先在流程里添加这个确认');
    const token = this.newToken();
    this.store.run(`
      INSERT INTO workbench_confirmation_tokens(workbench_id,point_id,token,hint,created_at) VALUES(?,?,?,?,?)
      ON CONFLICT(workbench_id,point_id) DO UPDATE SET token=excluded.token, hint=excluded.hint, created_at=excluded.created_at
    `, workbenchId, pointId, this.store.seal(token), token.slice(-6), new Date().toISOString());
    return { token, info: this.info(workbenchId) };
  }

  verify(workbenchId: string, token: string | undefined): boolean {
    if (!token) return false;
    const row = this.store.get<TokenRow>('SELECT * FROM workbench_api_tokens WHERE workbench_id=?', workbenchId);
    return Boolean(row?.token) && this.store.unseal(row!.token!) === token;
  }

  itemConfirmation(workbenchId: string, pointId: string, itemId: string): ItemConfirmation | null {
    const point = this.point(workbenchId, pointId);
    const item = this.store.get<{ id: string; title: string; stage_id: string; completed_at: string | null }>('SELECT id,title,stage_id,completed_at FROM work_items WHERE id=? AND workbench_id=?', itemId, workbenchId);
    if (!point || !item || item.stage_id !== point.stageId) return null;
    let row = this.store.get<ItemConfirmationTokenRow>('SELECT * FROM workbench_item_confirmation_tokens WHERE workbench_id=? AND point_id=? AND item_id=?', workbenchId, pointId, itemId);
    if (!row) {
      const token = this.newToken();
      const now = new Date().toISOString();
      this.store.run('INSERT INTO workbench_item_confirmation_tokens(workbench_id,point_id,item_id,token,hint,created_at) VALUES(?,?,?,?,?,?)', workbenchId, pointId, itemId, this.store.seal(token), token.slice(-6), now);
      row = this.store.get<ItemConfirmationTokenRow>('SELECT * FROM workbench_item_confirmation_tokens WHERE workbench_id=? AND point_id=? AND item_id=?', workbenchId, pointId, itemId);
    }
    if (!row) return null;
    const token = this.store.unseal(row.token);
    const base = this.config.publicUrl.replace(/\/$/, '');
    return {
      id: point.id,
      itemId,
      itemTitle: item.title,
      stageId: point.stageId,
      label: point.label,
      description: point.description,
      actor: point.actor,
      role: point.role,
      pageUrl: `${base}/external/confirm-point/${encodeURIComponent(workbenchId)}/${encodeURIComponent(pointId)}/${encodeURIComponent(itemId)}/${encodeURIComponent(token)}`,
      webhook: `${base}/api/workbench/${encodeURIComponent(workbenchId)}/confirmations/${encodeURIComponent(pointId)}/${encodeURIComponent(itemId)}/${encodeURIComponent(token)}`,
      confirmed: this.hasItemConfirmed(workbenchId, pointId, itemId),
    };
  }

  hasItemConfirmed(workbenchId: string, pointId: string, itemId: string): boolean {
    if (this.store.get('SELECT 1 AS ok FROM work_item_confirmations WHERE workbench_id=? AND point_id=? AND item_id=? LIMIT 1', workbenchId, pointId, itemId)) return true;
    return Boolean(this.store.get('SELECT 1 AS ok FROM workbench_confirmation_events WHERE workbench_id=? AND point_id=? AND item_id=? LIMIT 1', workbenchId, pointId, itemId));
  }

  verifyItemConfirmation(workbenchId: string, pointId: string, itemId: string, token: string | undefined): boolean {
    if (!token || !this.itemConfirmation(workbenchId, pointId, itemId)) return false;
    const row = this.store.get<ItemConfirmationTokenRow>('SELECT * FROM workbench_item_confirmation_tokens WHERE workbench_id=? AND point_id=? AND item_id=?', workbenchId, pointId, itemId);
    return Boolean(row?.token) && this.store.unseal(row!.token!) === token;
  }

  confirmItem(workbenchId: string, pointId: string, itemId: string, payload: unknown) {
    const point = this.point(workbenchId, pointId);
    if (!point) throw new Error('确认点不存在');
    const id = `confirm-${randomUUID()}`;
    this.store.run('INSERT INTO workbench_confirmation_events(id,workbench_id,point_id,item_id,payload,stage_id,created_at) VALUES(?,?,?,?,?,?,?)', id, workbenchId, pointId, itemId, JSON.stringify(payload ?? {}), point.stageId, new Date().toISOString());
    return { id, workbenchId, pointId, itemId, kind: point.kind, stageId: point.stageId, status: 'confirmed' };
  }

  confirmationIndex(workbenchId: string, pointId: string) {
    const point = this.point(workbenchId, pointId);
    if (!point) throw new Error('确认点不存在');
    const rows = this.store.all<{ id: string; title: string }>('SELECT id,title FROM work_items WHERE workbench_id=? AND stage_id=? AND completed_at IS NULL ORDER BY created_at', workbenchId, point.stageId);
    const items = rows.map(row => {
      const confirmation = this.itemConfirmation(workbenchId, pointId, row.id);
      return confirmation ? {
        itemId: row.id,
        itemTitle: row.title,
        webhook: confirmation.webhook,
        pageUrl: confirmation.pageUrl,
        confirmed: confirmation.confirmed,
      } : null;
    }).filter((item): item is NonNullable<typeof item> => Boolean(item));
    return { workbenchId, pointId, stageId: point.stageId, label: point.label, generatedAt: new Date().toISOString(), items };
  }

  verifyConfirmationIndex(workbenchId: string, pointId: string, token: string | undefined): boolean {
    if (!token || !this.point(workbenchId, pointId)) return false;
    const row = this.store.get<{ token: string }>('SELECT token FROM workbench_confirmation_index_tokens WHERE workbench_id=? AND point_id=?', workbenchId, pointId);
    return Boolean(row?.token) && this.store.unseal(row!.token) === token;
  }

  confirmation(workbenchId: string, pointId: string): ConfirmationWebhook | null {
    return this.info(workbenchId).confirmations.find(point => point.id === pointId) ?? null;
  }

  hasConfirmed(workbenchId: string, pointId: string): boolean {
    return Boolean(this.store.get('SELECT 1 AS ok FROM workbench_confirmation_events WHERE workbench_id=? AND point_id=? LIMIT 1', workbenchId, pointId));
  }

  verifyConfirmation(workbenchId: string, pointId: string, token: string | undefined): boolean {
    if (!token || !this.point(workbenchId, pointId)) return false;
    const row = this.store.get<ConfirmationTokenRow>('SELECT * FROM workbench_confirmation_tokens WHERE workbench_id=? AND point_id=?', workbenchId, pointId);
    return Boolean(row?.token) && this.store.unseal(row!.token!) === token;
  }

  confirm(workbenchId: string, pointId: string, payload: unknown) {
    const point = this.point(workbenchId, pointId);
    if (!point) throw new Error('确认点不存在');
    const id = `confirm-${randomUUID()}`;
    this.store.run('INSERT INTO workbench_confirmation_events(id,workbench_id,point_id,payload,created_at) VALUES(?,?,?,?,?)', id, workbenchId, pointId, JSON.stringify(payload ?? {}), new Date().toISOString());
    return { id, workbenchId, pointId, kind: point.kind, stageId: point.stageId, status: 'confirmed' };
  }

  confirmationEvents(workbenchId: string, pointId?: string) {
    const rows = pointId
      ? this.store.all<{ id: string; point_id: string; payload: string; created_at: string }>('SELECT id,point_id,payload,created_at FROM workbench_confirmation_events WHERE workbench_id=? AND point_id=? ORDER BY created_at DESC LIMIT 100', workbenchId, pointId)
      : this.store.all<{ id: string; point_id: string; payload: string; created_at: string }>('SELECT id,point_id,payload,created_at FROM workbench_confirmation_events WHERE workbench_id=? ORDER BY created_at DESC LIMIT 100', workbenchId);
    return rows.map(row => ({ id: row.id, pointId: row.point_id, payload: JSON.parse(row.payload) as unknown, createdAt: row.created_at }));
  }

  start(workbenchId: string, payload: unknown): { runId: string; status: string; stageId: string | null } {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    const runId = `run-${randomUUID()}`;
    const stageId = blueprint.flow.triggerStageId ?? null;
    this.store.run('INSERT INTO workbench_runs(id,workbench_id,payload,stage_id,created_at) VALUES(?,?,?,?,?)', runId, workbenchId, JSON.stringify(payload ?? {}), stageId, new Date().toISOString());
    return { runId, status: 'received', stageId };
  }

  runs(workbenchId: string) {
    return this.store.all<{ id: string; payload: string; stage_id: string | null; created_at: string }>('SELECT id,payload,stage_id,created_at FROM workbench_runs WHERE workbench_id=? ORDER BY created_at DESC LIMIT 50', workbenchId)
      .map(row => ({ id: row.id, payload: JSON.parse(row.payload) as unknown, stageId: row.stage_id, createdAt: row.created_at }));
  }

  private point(workbenchId: string, pointId: string): ConfirmationPoint | undefined {
    const blueprint = this.blueprints.get(workbenchId);
    return blueprint ? deriveConfirmations(blueprint).find(item => item.id === pointId) : undefined;
  }

  private confirmationWebhooks(workbenchId: string): ConfirmationWebhook[] {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) return [];
    const points = deriveConfirmations(blueprint);
    const ids = new Set(points.map(point => point.id));
    for (const row of this.store.all<ConfirmationTokenRow>('SELECT * FROM workbench_confirmation_tokens WHERE workbench_id=?', workbenchId)) {
      if (!ids.has(row.point_id)) this.store.run('DELETE FROM workbench_confirmation_tokens WHERE workbench_id=? AND point_id=?', workbenchId, row.point_id);
    }
    const base = this.config.publicUrl.replace(/\/$/, '');
    return points.map(point => {
      let row = this.store.get<ConfirmationTokenRow>('SELECT * FROM workbench_confirmation_tokens WHERE workbench_id=? AND point_id=?', workbenchId, point.id);
      if (!row) {
        const token = this.newToken();
        this.store.run('INSERT INTO workbench_confirmation_tokens(workbench_id,point_id,token,hint,created_at) VALUES(?,?,?,?,?)', workbenchId, point.id, this.store.seal(token), token.slice(-6), new Date().toISOString());
        row = this.store.get<ConfirmationTokenRow>('SELECT * FROM workbench_confirmation_tokens WHERE workbench_id=? AND point_id=?', workbenchId, point.id)!;
      }
      let indexRow = this.store.get<{ token: string }>('SELECT token FROM workbench_confirmation_index_tokens WHERE workbench_id=? AND point_id=?', workbenchId, point.id);
      if (!indexRow) {
        const indexToken = this.newToken();
        this.store.run('INSERT INTO workbench_confirmation_index_tokens(workbench_id,point_id,token,hint,created_at) VALUES(?,?,?,?,?)', workbenchId, point.id, this.store.seal(indexToken), indexToken.slice(-6), new Date().toISOString());
        indexRow = this.store.get<{ token: string }>('SELECT token FROM workbench_confirmation_index_tokens WHERE workbench_id=? AND point_id=?', workbenchId, point.id)!;
      }
      const indexToken = this.store.unseal(indexRow.token);
      return {
        ...point,
        indexUrl: `${base}/api/workbench/${encodeURIComponent(workbenchId)}/confirmation-index/${encodeURIComponent(point.id)}/${encodeURIComponent(indexToken)}`,
        webhook: `${base}/api/workbench/${encodeURIComponent(workbenchId)}/confirmations/${encodeURIComponent(point.id)}/{itemId}/{token}`,
        webhookTemplate: `${base}/api/workbench/${encodeURIComponent(workbenchId)}/confirmations/${encodeURIComponent(point.id)}/{itemId}/{token}`,
        pageUrl: `${base}/external/confirm-point/${encodeURIComponent(workbenchId)}/${encodeURIComponent(point.id)}/{itemId}/{token}`,
        pageUrlTemplate: `${base}/external/confirm-point/${encodeURIComponent(workbenchId)}/${encodeURIComponent(point.id)}/{itemId}/{token}`,
        hasToken: true,
        hint: row.hint,
      };
    });
  }

  private newToken() {
    return randomBytes(24).toString('base64url');
  }
}
