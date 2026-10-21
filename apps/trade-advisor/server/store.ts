import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export class ApiError extends Error { constructor(message: string, public statusCode = 400) { super(message); } }
export type User = {id: string; username: string; role: 'admin' | 'user'; daily_limit: number; disabled: boolean};
type Data = Record<string, any>;
const collections = new Set(['skills','recommendations','review_results','auto_reviews','holdings','premarket_intels','weekly_reports']);

export class Store {
  db: DatabaseSync;
  constructor(readonly directory: string) {
    mkdirSync(directory, {recursive: true, mode: 0o700});
    this.db = new DatabaseSync(join(directory, 'trade-advisor.sqlite'));
    chmodSync(join(directory, 'trade-advisor.sqlite'), 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, username TEXT NOT NULL, role TEXT NOT NULL,
        daily_limit INTEGER NOT NULL, disabled INTEGER NOT NULL, auth_epoch TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS logins(token_hash TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS records(id TEXT PRIMARY KEY, collection TEXT NOT NULL, owner TEXT REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS records_owner_collection ON records(owner,collection);`);
  }
  close() { this.db.close(); }
  user(id: string): User | null {
    const row = this.db.prepare('SELECT id,username,role,daily_limit,disabled FROM users WHERE id=?').get(id) as any;
    return row ? {...row, disabled: !!row.disabled} : null;
  }
  authenticate(token: string): User {
    const row = this.db.prepare('SELECT owner FROM logins WHERE token_hash=? AND expires>?').get(digest(token), Date.now()) as any;
    const user = row && this.user(row.owner);
    if (!user || user.disabled) throw new ApiError('请先登录，或账号已禁用', 401);
    return user;
  }
  provisionUser(profile: {id:string; username:string}, role: User['role'], defaultLimit: number) {
    const old = this.user(profile.id);
    if (old?.disabled) throw new ApiError('账号已禁用，请联系管理员', 403);
    this.db.prepare(`INSERT INTO users VALUES(?,?,?,?,0,?) ON CONFLICT(id) DO UPDATE SET username=excluded.username,role=excluded.role`)
      .run(profile.id, profile.username, role, defaultLimit, randomBytes(32).toString('hex'));
    return this.user(profile.id)!;
  }
  createLogin(owner: string) {
    const user = this.user(owner);
    if (!user || user.disabled) throw new ApiError('请重新登录', 401);
    const token = randomBytes(32).toString('base64url');
    this.db.prepare('DELETE FROM logins WHERE expires<=?').run(Date.now());
    this.db.prepare('INSERT INTO logins VALUES (?,?,?)').run(digest(token), owner, Date.now() + 30 * 86400000);
    return {token, record:user};
  }
  logout(token: string) { this.db.prepare('DELETE FROM logins WHERE token_hash=?').run(digest(token)); }
  revokeLogins(owner:string) {
    this.db.prepare('DELETE FROM logins WHERE owner=?').run(owner);
    this.db.prepare('UPDATE users SET auth_epoch=? WHERE id=?').run(randomBytes(32).toString('hex'),owner);
  }
  private admin(user: User) { if (this.user(user.id)?.role !== 'admin' || this.user(user.id)?.disabled) throw new ApiError('仅管理员可操作', 403); }
  updateUser(actor: User, id: string, body: Data) {
    this.admin(actor);
    const old = this.user(id); if (!old) throw new ApiError('用户不存在',404);
    if (!body || typeof body !== 'object' || Object.keys(body).some(k => !['daily_limit','disabled'].includes(k))) throw new ApiError('只能修改推荐额度与启用状态');
    const next = {...old,...body};
    if (!Number.isInteger(next.daily_limit) || next.daily_limit < 0 || next.daily_limit > 10000 || typeof next.disabled !== 'boolean') throw new ApiError('用户信息格式错误');
    if (actor.id === id && next.disabled) throw new ApiError('禁止禁用自己',403);
    this.keepAdmin(id,next);
    this.db.prepare('UPDATE users SET daily_limit=?,disabled=? WHERE id=?').run(next.daily_limit,+next.disabled,id);
    if (next.disabled && !old.disabled) this.revokeLogins(id);
    return this.user(id)!;
  }
  private keepAdmin(id: string, next?: User) {
    const old = this.user(id);
    if (old?.role === 'admin' && !old.disabled && (!next || next.disabled || next.role !== 'admin')
      && (this.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin' AND disabled=0").get() as any).n <= 1) throw new ApiError('必须保留至少一个有效管理员',403);
  }
  deleteUser(actor: User, id: string) {
    this.admin(actor); if (actor.id === id) throw new ApiError('禁止删除自己',403);
    this.keepAdmin(id);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='v2_jobs'").get()){
        for(const table of ['v2_events','v2_capabilities','v2_quota','v2_receipts','v2_evidence','v2_tool_events'])this.db.prepare(`DELETE FROM ${table} WHERE job_id IN (SELECT id FROM v2_jobs WHERE owner=?)`).run(id);
        this.db.prepare('DELETE FROM v2_ticks WHERE subscription_id IN (SELECT id FROM v2_subscriptions WHERE owner=?)').run(id);
        for(const table of ['v2_notifications','v2_delivery','v2_subscriptions','v2_jobs','v2_drafts','v2_bindings','v2_settings'])this.db.prepare(`DELETE FROM ${table} WHERE owner=?`).run(id);
        this.db.prepare('DELETE FROM v2_versions WHERE strategy_id IN (SELECT id FROM v2_strategies WHERE owner=?)').run(id);
        this.db.prepare('DELETE FROM v2_strategies WHERE owner=?').run(id);
      }
      this.db.prepare('DELETE FROM users WHERE id=?').run(id);this.db.exec('COMMIT');return {ok:true};
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  list(actor: User, collection: string, sort = '', filter = ''): Data[] {
    if (collection === 'users') { this.admin(actor); return (this.db.prepare('SELECT id FROM users ORDER BY username').all() as any[]).map(row => this.user(row.id)!); }
    this.collection(collection);
    const rows = (collection === 'skills'
      ? this.db.prepare('SELECT body FROM records WHERE collection=?').all(collection)
      : this.db.prepare('SELECT body FROM records WHERE collection=? AND owner=?').all(collection, actor.id)) as any[];
    let data = rows.map(row => JSON.parse(row.body));
    if (filter) {
      const match = filter.match(/^(name|keyword)\s*=\s*"(.*)"$/s);
      if (!match) throw new ApiError('不支持的筛选条件');
      data = data.filter(row => row[match[1]] === match[2]);
    }
    if (sort) {
      if (!/^-?[a-z_]+$/.test(sort)) throw new ApiError('排序字段无效');
      const key = sort.replace(/^-/, ''); data.sort((a,b) => String(a[key] ?? '').localeCompare(String(b[key] ?? '')) * (sort.startsWith('-') ? -1 : 1));
    }
    return data;
  }
  private collection(name: string) { if (!collections.has(name)) throw new ApiError('数据类型不存在',404); }
  private writable(actor: User, name: string) { this.collection(name); if (name === 'skills') this.admin(actor); }
  save(actor: User, name: string, body: Data, id?: string) {
    this.writable(actor,name);
    let old: Data = {};
    if (id) { old = this.list(actor,name).find(row => row.id === id) || {}; if (!old.id) throw new ApiError('记录不存在',404); }
    const next: Data = {...old,...body,id:id || randomUUID(),owner:name === 'skills' ? null : actor.id, updated:new Date().toISOString()};
    next.created = old.created || next.updated;
    if (name === 'recommendations') for (const key of ['picks','market_snapshot']) if (typeof next[key] === 'string') {
      try { next[key] = JSON.parse(next[key]); } catch { throw new ApiError(`${key} 格式错误`); }
    }
    if (name === 'holdings' && (!/^\d{6}$/.test(next.code) || !Number.isFinite(next.cost) || next.cost < 0 || !Number.isInteger(next.qty) || next.qty < 0)) throw new ApiError('持仓代码、成本或数量无效');
    this.db.prepare('INSERT INTO records VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(next.id,name,next.owner,JSON.stringify(next));
    return next;
  }
  remove(actor: User, name: string, id: string) {
    this.writable(actor,name);
    if (!this.list(actor,name).some(row => row.id === id)) throw new ApiError('记录不存在',404);
    this.db.prepare('DELETE FROM records WHERE id=?').run(id); return {ok:true};
  }
}
