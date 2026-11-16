import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Member {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  is_admin: boolean;
  created_at: string;
}

interface MemberRow {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  is_admin: number;
  token: string;
  created_at: string;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * 成员与会话。
 *
 * 这里不存密码：身份完全来自 BA OAuth。`members` 是 BA 用户的本地缓存，
 * 加岗位分配；`token` 是 BA PAT，加密后只给服务端使用，浏览器只有 cookie。
 */
export class Store {
  readonly db: DatabaseSync;
  private readonly key: Buffer;
  private readonly statements = new Map<string, ReturnType<DatabaseSync['prepare']>>();

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const keyfile = join(directory, 'key');
    if (!existsSync(keyfile)) writeFileSync(keyfile, randomBytes(32), { mode: 0o600, flag: 'wx' });
    this.key = readFileSync(keyfile);
    this.db = new DatabaseSync(join(directory, 'org.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS members(
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        display_name TEXT NOT NULL,
        avatar_url TEXT,
        is_admin INTEGER NOT NULL DEFAULT 0,
        token TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS logins(
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL REFERENCES members(id),
        expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS builder_sessions(
        workbench_id TEXT PRIMARY KEY REFERENCES blueprints(id) ON DELETE CASCADE,
        ba_session_id TEXT,
        capability TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS builder_messages(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workbench_id TEXT NOT NULL REFERENCES blueprints(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        data TEXT,
        created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS builder_message_workbench ON builder_messages(workbench_id, id);
    `);
    // 团队接口要的是 blade-oauth 的 PAT，BA 的凭据它不认。这一列单独存那把
    // OAuth PAT（加密），为空表示还没取到；登录和 BA 凭据仍各管各的。
    const memberColumns = this.db.prepare('PRAGMA table_info(members)').all() as unknown as { name: string }[];
    if (!memberColumns.some(column => column.name === 'oauth_token')) {
      this.db.exec('ALTER TABLE members ADD COLUMN oauth_token TEXT');
    }
  }

  private statement(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  run(sql: string, ...values: (string | number | null)[]) { return this.statement(sql).run(...values); }
  get<T>(sql: string, ...values: (string | number | null)[]): T | undefined {
    return this.statement(sql).get(...values) as T | undefined;
  }
  all<T>(sql: string, ...values: (string | number | null)[]): T[] {
    return this.statement(sql).all(...values) as unknown as T[];
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  seal(value: string) { return this.encrypt(value); }
  unseal(value: string) { return this.decrypt(value); }

  private encrypt(value: string) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    return Buffer.concat([nonce, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
  }

  private decrypt(value: string) {
    const data = Buffer.from(value, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(-16));
    return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString('utf8');
  }

  upsertMember(profile: { id: string; username: string; display_name: string; avatar_url: string | null; is_admin: boolean }, token: string): Member {
    const now = new Date().toISOString();
    this.statement(`
      INSERT INTO members(id, username, display_name, avatar_url, is_admin, token, created_at, updated_at)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        username=excluded.username, display_name=excluded.display_name, avatar_url=excluded.avatar_url,
        is_admin=excluded.is_admin, token=excluded.token, updated_at=excluded.updated_at
    `).run(profile.id, profile.username, profile.display_name, profile.avatar_url, profile.is_admin ? 1 : 0, this.encrypt(token), now, now);
    return this.member(profile.id)!;
  }

  member(id: string): Member | undefined {
    const row = this.statement('SELECT id, username, display_name, avatar_url, is_admin, token, created_at FROM members WHERE id=?').get(id) as MemberRow | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      username: row.username,
      display_name: row.display_name,
      avatar_url: row.avatar_url,
      is_admin: Boolean(row.is_admin),
      created_at: row.created_at,
    };
  }

  token(id: string): string {
    const row = this.statement('SELECT token FROM members WHERE id=?').get(id) as { token: string } | undefined;
    if (!row) throw new Error('成员不存在');
    return this.decrypt(row.token);
  }

  /** blade-oauth 的 PAT；团队接口用它，和 BA 的凭据分开存。 */
  oauthToken(id: string): string {
    const row = this.statement('SELECT oauth_token FROM members WHERE id=?').get(id) as { oauth_token: string | null } | undefined;
    if (!row) throw new Error('成员不存在');
    return row.oauth_token ? this.decrypt(row.oauth_token) : '';
  }

  setOauthToken(id: string, token: string): void {
    this.statement('UPDATE members SET oauth_token=? WHERE id=?').run(token ? this.encrypt(token) : null, id);
  }

  /** 浏览器只拿这个随机 cookie，库里存哈希。 */
  login(memberId: string): string {
    const cookie = randomBytes(32).toString('base64url');
    this.statement('INSERT INTO logins(id, member_id, expires) VALUES(?,?,?)').run(hash(cookie), memberId, Date.now() + 30 * 86400_000);
    return cookie;
  }

  authenticate(cookie: string | undefined): string | undefined {
    if (!cookie) return undefined;
    const row = this.statement('SELECT member_id FROM logins WHERE id=? AND expires>?').get(hash(cookie), Date.now()) as { member_id: string } | undefined;
    return row?.member_id;
  }

  logout(cookie: string | undefined) {
    if (cookie) this.statement('DELETE FROM logins WHERE id=?').run(hash(cookie));
  }

  members() {
    return this.db.prepare('SELECT id, username, display_name, avatar_url, is_admin FROM members ORDER BY display_name').all() as unknown as {
      id: string; username: string; display_name: string; avatar_url: string | null; is_admin: number;
    }[];
  }

  close() {
    this.db.close();
  }
}
