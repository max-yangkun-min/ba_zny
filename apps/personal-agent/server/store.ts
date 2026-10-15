import { BA_URL } from './config.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Attachment, Conversation, DebugEntry, ModelSettings, Profile, Snapshot, Task, TaskStatus, UserMessage } from '../shared/types.js';

export const id = () => randomUUID();
export const now = () => new Date().toISOString();
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export interface ConversationRow {
  id: string; owner: string; task_id: string | null; title: string; ba_id: string | null;
  status: string; error: string | null; capability_hash: string; capability: string; created_at: string;
}
export interface CommandRow {
  id: string; owner: string; conversation_id: string; kind: 'user' | 'instruction' | 'result';
  payload: string; status: string; error: string | null; created_at: string;
}
export class Store {
  readonly db: DatabaseSync;
  readonly changes = new EventEmitter();
  readonly filesDir: string;
  private key: Buffer;
  constructor(readonly directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.filesDir = join(directory, 'files'); mkdirSync(this.filesDir, { recursive: true, mode: 0o700 });
    const keyfile = join(directory, 'key');
    if (!existsSync(keyfile)) writeFileSync(keyfile, randomBytes(32), { mode: 0o600, flag: 'wx' });
    this.key = readFileSync(keyfile);
    this.db = new DatabaseSync(join(directory, 'assistant.sqlite'));
    chmodSync(join(directory, 'assistant.sqlite'), 0o600);
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS model_settings(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, profile TEXT NOT NULL, token TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workspace_groups(owner TEXT PRIMARY KEY REFERENCES users(id),group_id TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS logins(id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS conversations(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), task_id TEXT UNIQUE, title TEXT NOT NULL,
        ba_id TEXT, status TEXT NOT NULL DEFAULT 'created', error TEXT, capability_hash TEXT UNIQUE NOT NULL,
        capability TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS one_main ON conversations(owner) WHERE task_id IS NULL;
      CREATE TABLE IF NOT EXISTS tasks(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), title TEXT NOT NULL, instruction TEXT NOT NULL,
        status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, error TEXT,
        generation INTEGER NOT NULL DEFAULT 1, reported_generation INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS schedules(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), title TEXT NOT NULL,
        description TEXT NOT NULL, script TEXT NOT NULL, instruction TEXT NOT NULL, workdir TEXT NOT NULL,
        cron TEXT NOT NULL, timezone TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
        deleted INTEGER NOT NULL DEFAULT 0, expires_at TEXT NOT NULL, next_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS schedule_runs(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, schedule_id TEXT NOT NULL REFERENCES schedules(id),
        scheduled_at TEXT NOT NULL, script TEXT NOT NULL, output TEXT NOT NULL DEFAULT '', exit_code INTEGER,
        timed_out INTEGER NOT NULL DEFAULT 0, error TEXT, task_id TEXT REFERENCES tasks(id),
        status TEXT NOT NULL DEFAULT 'checking', UNIQUE(schedule_id,scheduled_at));
      CREATE INDEX IF NOT EXISTS schedule_due ON schedules(enabled,deleted,next_at);
      CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS messages(
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, owner TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT NOT NULL, attachments TEXT NOT NULL, created_at TEXT NOT NULL,
        reply_to TEXT, source TEXT, dedupe TEXT, delivery TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS message_dedupe ON messages(owner, source, dedupe) WHERE dedupe IS NOT NULL;
      CREATE TABLE IF NOT EXISTS commands(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, conversation_id TEXT NOT NULL REFERENCES conversations(id),
        kind TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', error TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tool_receipts(
        conversation_id TEXT NOT NULL, request_id TEXT NOT NULL, name TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL,
        PRIMARY KEY(conversation_id, request_id));
      CREATE TABLE IF NOT EXISTS events(sequence INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, kind TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS debug(
        id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, conversation_id TEXT NOT NULL, kind TEXT NOT NULL,
        data TEXT NOT NULL, created_at TEXT NOT NULL, identity TEXT,
        UNIQUE(conversation_id, identity));
      CREATE INDEX IF NOT EXISTS message_owner ON messages(owner, sequence);
      CREATE INDEX IF NOT EXISTS debug_conversation ON debug(owner, conversation_id, id);
      CREATE INDEX IF NOT EXISTS event_owner ON events(owner, sequence);
      -- Retired workspace metadata must not keep foreign keys to active conversations.
      DROP TABLE IF EXISTS workspace_bindings;
    `);
    this.changes.setMaxListeners(0);
  }
  run(sql: string, ...values: (string | number | null)[]) { return this.db.prepare(sql).run(...values); }
  get<T>(sql: string, ...values: (string | number | null)[]): T | undefined { return this.db.prepare(sql).get(...values) as T | undefined; }
  all<T>(sql: string, ...values: (string | number | null)[]): T[] { return this.db.prepare(sql).all(...values) as T[]; }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  encrypt(value: string) {
    const nonce = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    return Buffer.concat([nonce, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
  }
  decrypt(value: string) {
    const data = Buffer.from(value, 'base64'); const decipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(-16)); return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString('utf8');
  }
  saveUser(profile: Profile, token: string) {
    this.run('INSERT INTO users VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET profile=excluded.profile,token=excluded.token', profile.id, JSON.stringify(profile), this.encrypt(token));
  }
  profile(owner: string): Profile { return JSON.parse(this.get<{ profile: string }>('SELECT profile FROM users WHERE id=?', owner)!.profile); }
  modelSettings(): ModelSettings | null {
    const row = this.get<{ value: string }>('SELECT value FROM model_settings WHERE id=1');
    return row ? JSON.parse(row.value) : null;
  }
  saveModelSettings(settings: ModelSettings, initialize = false) {
    this.run(initialize ? 'INSERT OR IGNORE INTO model_settings VALUES(1,?)' : 'INSERT INTO model_settings VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value', JSON.stringify(settings));
  }
  token(owner: string) { return this.decrypt(this.get<{ token: string }>('SELECT token FROM users WHERE id=?', owner)!.token); }
  login(owner: string) {
    const cookie = randomBytes(32).toString('base64url');
    this.run('INSERT INTO logins VALUES(?,?,?)', hash(cookie), owner, Date.now() + 30 * 86400_000);
    return cookie;
  }
  authenticate(cookie?: string) {
    return cookie ? this.get<{ owner: string }>('SELECT owner FROM logins WHERE id=? AND expires>?', hash(cookie), Date.now())?.owner : undefined;
  }
  createConversation(owner: string, title: string, taskId: string | null = null) {
    const secret = randomBytes(32).toString('base64url'); const conversationId = id();
    this.run('INSERT INTO conversations(id,owner,task_id,title,capability_hash,capability,created_at) VALUES(?,?,?,?,?,?,?)', conversationId, owner, taskId, title, hash(secret), this.encrypt(secret), now());
    return this.conversation(conversationId)!;
  }
  main(owner: string) {
    return this.get<ConversationRow>('SELECT * FROM conversations WHERE owner=? AND task_id IS NULL', owner) ?? this.createConversation(owner, '我的助手');
  }
  reset(owner: string) {
    const files = this.all<{ id: string }>('SELECT id FROM files WHERE owner=?', owner);
    const main = this.transaction(() => {
      this.run('DELETE FROM tool_receipts WHERE conversation_id IN (SELECT id FROM conversations WHERE owner=?)', owner);
      for (const table of ['schedule_runs', 'schedules', 'commands', 'debug', 'messages', 'tasks', 'conversations', 'files']) this.run(`DELETE FROM ${table} WHERE owner=?`, owner);
      return this.main(owner);
    });
    for (const file of files) {
      try { rmSync(join(this.filesDir, file.id), { force: true }); }
      catch { this.debug(owner, main.id, 'error', { message: '旧附件文件清理失败，附件访问权限已撤销', fileId: file.id }); }
    }
    return main;
  }
  conversation(conversationId: string) { return this.get<ConversationRow>('SELECT * FROM conversations WHERE id=?', conversationId); }
  capability(token: string) { return this.get<ConversationRow>('SELECT * FROM conversations WHERE capability_hash=?', hash(token)); }
  event(owner: string, kind = 'state') {
    const sequence = Number(this.run('INSERT INTO events(owner,kind) VALUES(?,?)', owner, kind).lastInsertRowid);
    this.changes.emit(owner); return sequence;
  }
  cursor(owner: string) { return this.get<{ n: number }>('SELECT coalesce(max(sequence),0) n FROM events WHERE owner=?', owner)!.n; }
  messages(owner: string, before?: number, limit = 100): UserMessage[] {
    const rows = this.all<any>('SELECT * FROM messages WHERE owner=? AND sequence<? ORDER BY sequence DESC LIMIT ?', owner, before ?? Number.MAX_SAFE_INTEGER, limit);
    return rows.reverse().map(r => ({ id: r.id, sequence: r.sequence, role: r.role, content: r.content, attachments: JSON.parse(r.attachments), createdAt: r.created_at, replyTo: r.reply_to, delivery: r.delivery }));
  }
  message(owner: string, messageId: string) { return this.get<any>('SELECT * FROM messages WHERE owner=? AND id=?', owner, messageId); }
  insertMessage(owner: string, role: 'user' | 'assistant', content: string, attachments: Attachment[], options: { messageId?: string; source?: string; dedupe?: string; replyTo?: string } = {}) {
    const messageId = options.messageId ?? id();
    this.run('INSERT INTO messages(id,owner,role,content,attachments,created_at,reply_to,source,dedupe,delivery) VALUES(?,?,?,?,?,?,?,?,?,?)', messageId, owner, role, content, JSON.stringify(attachments), now(), options.replyTo ?? null, options.source ?? null, options.dedupe ?? null, role === 'user' ? 'pending' : 'sent');
    return messageId;
  }
  command(owner: string, conversationId: string, kind: CommandRow['kind'], payload: unknown) {
    const commandId = id(); this.run('INSERT INTO commands(id,owner,conversation_id,kind,payload,created_at) VALUES(?,?,?,?,?,?)', commandId, owner, conversationId, kind, JSON.stringify(payload), now()); return commandId;
  }
  task(owner: string, taskId: string): Task | undefined {
    const r = this.get<any>('SELECT * FROM tasks WHERE owner=? AND id=?', owner, taskId);
    return r ? { id: r.id, title: r.title, instruction: r.instruction, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at, error: r.error } : undefined;
  }
  tasks(owner: string): Task[] { return this.all<{ id: string }>('SELECT id FROM tasks WHERE owner=? ORDER BY updated_at DESC,created_at DESC,id DESC LIMIT 100', owner).map(t => this.task(owner, t.id)!); }
  setTask(owner: string, taskId: string, status: TaskStatus, error: string | null = null) {
    this.run('UPDATE tasks SET status=?,error=?,updated_at=? WHERE owner=? AND id=?', status, error, now(), owner, taskId); this.event(owner);
  }
  file(owner: string, fileId: string) { return this.get<Attachment>('SELECT id,name,mime,size FROM files WHERE owner=? AND id=?', owner, fileId); }
  saveFile(owner: string, name: string, mime: string, bytes: Buffer): Attachment {
    const fileId = id(); writeFileSync(join(this.filesDir, fileId), bytes, { mode: 0o600, flag: 'wx' });
    this.run('INSERT INTO files VALUES(?,?,?,?,?)', fileId, owner, name, mime, bytes.length);
    return { id: fileId, name, mime, size: bytes.length };
  }
  fileBytes(fileId: string) { return readFileSync(join(this.filesDir, fileId)); }
  debug(owner: string, conversationId: string, kind: string, data: unknown, identity?: string) {
    const json = JSON.stringify(data);
    if (identity) {
      const previous = this.get<{ data: string }>('SELECT data FROM debug WHERE conversation_id=? AND identity=?', conversationId, identity);
      if (previous?.data === json) return;
      this.run('INSERT INTO debug(owner,conversation_id,kind,data,created_at,identity) VALUES(?,?,?,?,?,?) ON CONFLICT(conversation_id,identity) DO UPDATE SET data=excluded.data', owner, conversationId, kind, json, now(), identity);
    } else this.run('INSERT INTO debug(owner,conversation_id,kind,data,created_at,identity) VALUES(?,?,?,?,?,?)', owner, conversationId, kind, json, now(), null);
    this.event(owner, 'debug');
  }
  debugEntries(owner: string, conversationId: string, before = Number.MAX_SAFE_INTEGER): DebugEntry[] {
    return this.all<any>('SELECT * FROM debug WHERE owner=? AND conversation_id=? AND id<? ORDER BY id DESC LIMIT 100', owner, conversationId, before).reverse().map(r => ({ id: r.id, conversationId: r.conversation_id, kind: r.kind, data: JSON.parse(r.data), createdAt: r.created_at }));
  }
  snapshot(owner: string): Snapshot {
    const conversations = this.all<ConversationRow>('SELECT * FROM conversations WHERE owner=? ORDER BY created_at', owner).map<Conversation>(r => ({ id: r.id, taskId: r.task_id, title: r.title, status: r.status, error: r.error, baUrl: r.ba_id ? `${BA_URL}/chat/${encodeURIComponent(r.ba_id)}` : null }));
    return { messages: this.messages(owner), tasks: this.tasks(owner), conversations, cursor: this.cursor(owner) };
  }
  close() { this.db.close(); }
}
