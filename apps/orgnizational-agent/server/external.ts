import { createHash, randomBytes } from 'node:crypto';
import type { ExternalConfirmation } from '../shared/external.js';
import type { Store } from './store.js';

interface Row {
  id: string;
  token_hash: string;
  workbench_id: string;
  workbench_name: string;
  item_id: string;
  item_title: string;
  chain_id: string;
  node_id: string;
  actor: string;
  role: string;
  status: string;
  created_by: string;
  created_at: string;
  confirmed_at: string | null;
  confirmed_via: string | null;
  expires_at: string;
}

export interface CreateConfirmationInput {
  workbenchId: string;
  workbenchName: string;
  itemId: string;
  itemTitle: string;
  chainId: string;
  nodeId: string;
  actor: string;
  role: string;
  createdBy: string;
}

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

/**
 * 外部卡点确认。
 *
 * 一个节点一条记录：admin 可以生成一次性链接，外部的人打开页面点确认；
 * 本系统用户也可以在抽屉里代为确认。两种方式都落审计字段，不依赖外部系统。
 */
export class ExternalConfirmations {
  constructor(private readonly store: Store, private readonly publicUrl: string) {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS external_confirmations(
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        workbench_id TEXT NOT NULL,
        workbench_name TEXT NOT NULL,
        item_id TEXT NOT NULL,
        item_title TEXT NOT NULL,
        chain_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        role TEXT NOT NULL,
        status TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        confirmed_at TEXT,
        confirmed_via TEXT,
        expires_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS external_confirmations_item ON external_confirmations(workbench_id, item_id);
    `);
  }

  private view(row: Row): ExternalConfirmation {
    return {
      id: row.id,
      workbenchId: row.workbench_id,
      workbenchName: row.workbench_name,
      itemId: row.item_id,
      itemTitle: row.item_title,
      chainId: row.chain_id,
      nodeId: row.node_id,
      actor: row.actor,
      role: row.role,
      status: row.status as ExternalConfirmation['status'],
      createdAt: row.created_at,
      confirmedAt: row.confirmed_at,
      confirmedVia: row.confirmed_via as ExternalConfirmation['confirmedVia'],
    };
  }

  list(workbenchId: string, itemId: string): ExternalConfirmation[] {
    const rows = this.store.all<Row>(
      'SELECT * FROM external_confirmations WHERE workbench_id=? AND item_id=? ORDER BY created_at DESC',
      workbenchId, itemId,
    );
    return rows.map(row => this.view(row));
  }

  create(input: CreateConfirmationInput): { confirmation: ExternalConfirmation; token: string; url: string; webhook: string } {
    const token = randomBytes(24).toString('base64url');
    const id = `ext-${randomBytes(8).toString('hex')}`;
    const now = new Date();
    const expires = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
    this.store.transaction(() => {
      this.store.run(
        "UPDATE external_confirmations SET status='revoked' WHERE workbench_id=? AND item_id=? AND chain_id=? AND node_id=? AND status='pending'",
        input.workbenchId, input.itemId, input.chainId, input.nodeId,
      );
      this.store.run(`
        INSERT INTO external_confirmations(id,token_hash,workbench_id,workbench_name,item_id,item_title,chain_id,node_id,actor,role,status,created_by,created_at,expires_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `, id, hash(token), input.workbenchId, input.workbenchName, input.itemId, input.itemTitle,
        input.chainId, input.nodeId, input.actor, input.role, 'pending', input.createdBy, now.toISOString(), expires);
    });
    const row = this.store.get<Row>('SELECT * FROM external_confirmations WHERE id=?', id)!;
    const base = this.publicUrl.replace(/\/$/, '');
    return { confirmation: this.view(row), token, url: `${base}/external/confirm/${token}`, webhook: `${base}/api/workbench/${encodeURIComponent(input.workbenchId)}/confirm/${token}` };
  }

  info(token: string): ExternalConfirmation | null {
    const row = this.store.get<Row>('SELECT * FROM external_confirmations WHERE token_hash=?', hash(token));
    if (!row) return null;
    if (new Date(row.expires_at).getTime() < Date.now()) return null;
    return this.view(row);
  }

  confirmByToken(token: string): ExternalConfirmation | null {
    const row = this.store.get<Row>('SELECT * FROM external_confirmations WHERE token_hash=?', hash(token));
    if (!row || new Date(row.expires_at).getTime() < Date.now()) return null;
    if (row.status === 'pending') {
      this.store.run("UPDATE external_confirmations SET status='confirmed', confirmed_at=?, confirmed_via='link' WHERE id=?", new Date().toISOString(), row.id);
    }
    return this.info(token);
  }

  confirmManually(input: CreateConfirmationInput): ExternalConfirmation {
    const pending = this.store.get<Row>(
      "SELECT * FROM external_confirmations WHERE workbench_id=? AND item_id=? AND chain_id=? AND node_id=? AND status='pending' ORDER BY created_at DESC LIMIT 1",
      input.workbenchId, input.itemId, input.chainId, input.nodeId,
    );
    let row = pending;
    if (!row) {
      const created = this.create(input);
      row = this.store.get<Row>('SELECT * FROM external_confirmations WHERE id=?', created.confirmation.id)!;
    }
    this.store.run("UPDATE external_confirmations SET status='confirmed', confirmed_at=?, confirmed_via='manual', created_by=? WHERE id=?",
      new Date().toISOString(), input.createdBy, row.id);
    return this.view(this.store.get<Row>('SELECT * FROM external_confirmations WHERE id=?', row.id)!);
  }
}
