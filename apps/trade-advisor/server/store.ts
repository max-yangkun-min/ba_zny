import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync, existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
const derive = promisify(scrypt);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export class ApiError extends Error { constructor(message: string, public statusCode = 400) { super(message); } }
export type User = {id: string; username: string; role: 'admin' | 'user'; daily_limit: number; disabled: boolean};
type Data = Record<string, any>;
const collections = new Set(['skills','recommendations','review_results','auto_reviews','holdings','premarket_intels','weekly_reports']);

export class Store {
  db: DatabaseSync;
  secretFile: string;
  constructor(directory: string) {
    mkdirSync(directory, {recursive: true, mode: 0o700});
    this.db = new DatabaseSync(join(directory, 'trade-advisor.sqlite'));
    chmodSync(join(directory, 'trade-advisor.sqlite'), 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, role TEXT NOT NULL,
        daily_limit INTEGER NOT NULL, disabled INTEGER NOT NULL, salt TEXT NOT NULL, password_hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS logins(token_hash TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS records(id TEXT PRIMARY KEY, collection TEXT NOT NULL, owner TEXT REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS records_owner_collection ON records(owner,collection);`);
    this.secretFile = join(directory, 'bootstrap.secret');
    if (this.needsBootstrap() && !existsSync(this.secretFile)) writeFileSync(this.secretFile, randomBytes(32).toString('hex'), {mode: 0o600});
  }
  close() { this.db.close(); }
  needsBootstrap() { return (this.db.prepare('SELECT COUNT(*) AS n FROM users').get() as any).n === 0; }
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
  async login(username: string, password: string) {
    const row = this.db.prepare('SELECT * FROM users WHERE username=?').get(username) as any;
    const hash = await derive(password, row?.salt || 'invalid-login', 64) as Buffer;
    if (!row || row.disabled || !timingSafeEqual(hash, Buffer.from(row.password_hash, 'hex'))) throw new ApiError('用户名或密码错误', 401);
    const token = randomBytes(32).toString('base64url');
    this.db.prepare('DELETE FROM logins WHERE expires<=?').run(Date.now());
    this.db.prepare('INSERT INTO logins VALUES (?,?,?)').run(digest(token), row.id, Date.now() + 7 * 86400000);
    return {token, record: this.user(row.id)!};
  }
  logout(token: string) { this.db.prepare('DELETE FROM logins WHERE token_hash=?').run(digest(token)); }
  private admin(user: User) { if (user.role !== 'admin') throw new ApiError('仅管理员可操作', 403); }
  private async userValues(body: Data) {
    if (!/^[a-zA-Z0-9_.-]{3,64}$/.test(body.username) || !['admin','user'].includes(body.role)
      || !Number.isInteger(body.daily_limit) || body.daily_limit < 0 || body.daily_limit > 10000 || typeof body.disabled !== 'boolean') throw new ApiError('用户信息格式错误');
    if (body.password !== undefined && (typeof body.password !== 'string' || body.password.length < 12 || body.password.length > 1024)) throw new ApiError('密码须为12至1024位');
    const salt = randomBytes(16).toString('hex');
    const hash = body.password === undefined ? null : (await derive(body.password, salt, 64) as Buffer).toString('hex');
    return {salt, hash};
  }
  async bootstrap(body: Data) {
    if (!this.needsBootstrap()) throw new ApiError('初始化入口已关闭', 403);
    if (!existsSync(this.secretFile) || body.secret !== readFileSync(this.secretFile,'utf8')) throw new ApiError('初始化凭证错误', 403);
    const user: Data = {...body, role:'admin', daily_limit:20, disabled:false};
    if (!user.password) throw new ApiError('请设置密码');
    const credentials = await this.userValues(user);
    // Hashing is async; recheck after it before the atomic SQLite write.
    if (!this.needsBootstrap()) throw new ApiError('初始化入口已关闭', 403);
    this.insertUser(user, credentials);
    unlinkSync(this.secretFile);
    return {ok:true};
  }
  private insertUser(body: Data, credentials: {salt: string; hash: string | null}) {
    const id = randomUUID();
    this.db.prepare('INSERT INTO users VALUES (?,?,?,?,?,?,?)').run(id,body.username,body.role,body.daily_limit,+body.disabled,credentials.salt,credentials.hash!);
    return this.user(id)!;
  }
  async createUser(actor: User, body: Data) {
    this.admin(actor);let defaultLimit=20;
    if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='v2_settings'").get()){const row=this.db.prepare('SELECT body FROM v2_settings WHERE owner=?').get('@system') as any;const configured=row?JSON.parse(row.body).defaultLimit:20;if(Number.isInteger(configured)&&configured>=0&&configured<=10000)defaultLimit=configured;}
    const data: Data = {role:'user', daily_limit:defaultLimit, disabled:false, ...body};
    if (!data.password) throw new ApiError('请设置密码');
    const credentials = await this.userValues(data);
    // Authorization may have changed while scrypt yielded.
    this.admin(this.authenticateActor(actor));
    return this.insertUser(data, credentials);
  }
  private authenticateActor(actor: User) {
    const current = this.user(actor.id);
    if (!current || current.disabled) throw new ApiError('账号已失效',401);
    return current;
  }
  async updateUser(actor: User, id: string, body: Data) {
    this.admin(actor);
    const old = this.user(id); if (!old) throw new ApiError('用户不存在',404);
    const next = {...old,...body,id}; const credentials = await this.userValues(next);
    this.admin(this.authenticateActor(actor));
    if (actor.id === id && (next.disabled || next.role !== old.role)) throw new ApiError('禁止禁用或降级自己',403);
    this.keepAdmin(id,next);
    this.db.prepare('UPDATE users SET username=?,role=?,daily_limit=?,disabled=? WHERE id=?').run(next.username,next.role,next.daily_limit,+next.disabled,id);
    if (credentials.hash) {
      this.db.prepare('UPDATE users SET salt=?,password_hash=? WHERE id=?').run(credentials.salt,credentials.hash,id);
      this.db.prepare('DELETE FROM logins WHERE owner=?').run(id);
    }
    return this.user(id)!;
  }
  private keepAdmin(id: string, next?: User) {
    const old = this.user(id);
    if (old?.role === 'admin' && !old.disabled && (!next || next.disabled || next.role !== 'admin')
      && (this.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin' AND disabled=0").get() as any).n <= 1) throw new ApiError('必须保留至少一个有效管理员',403);
  }
  async changePassword(actor:User,current:string,password:string){
    if(typeof current!=='string'||current.length>1024)throw new ApiError('当前密码无效');
    const row=this.db.prepare('SELECT salt,password_hash FROM users WHERE id=?').get(actor.id) as any;
    const derived=await derive(current,row.salt,64) as Buffer;
    if(!timingSafeEqual(derived,Buffer.from(row.password_hash,'hex')))throw new ApiError('当前密码错误',403);
    const credentials=await this.userValues({...actor,password});
    this.authenticateActor(actor);
    const latest=this.db.prepare('SELECT password_hash FROM users WHERE id=?').get(actor.id) as any;
    if(latest.password_hash!==row.password_hash)throw new ApiError('密码已变化，请重新登录',409);
    this.db.exec('BEGIN IMMEDIATE');
    try{this.db.prepare('UPDATE users SET salt=?,password_hash=? WHERE id=?').run(credentials.salt,credentials.hash,actor.id);this.db.prepare('DELETE FROM logins WHERE owner=?').run(actor.id);this.db.exec('COMMIT');}catch(error){this.db.exec('ROLLBACK');throw error;}
    return {changed:true};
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
