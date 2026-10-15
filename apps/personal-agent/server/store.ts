import { type Config } from './config.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Artifact, ArtifactCursor, Attachment, Conversation, DebugEntry, ModelSettings, Profile, Snapshot, Task, TaskStatus, UserMessage } from '../shared/types.js';
import type { InboundEvent } from './event-payload.js';

export const id = () => randomUUID();
export const now = () => new Date().toISOString();

const renderRules = (rules: Pick<Rule, 'text'>[]) => rules.map(rule => rule.text.split('\n')
  .map((line, index) => index === 0 ? `- ${line}` : `  ${line}`).join('\n')).join('\n');
function checkRulesSize(rules: Pick<Rule, 'text'>[]) {
  // Bound both Unicode length and JSON byte size below the SDK attachment caps.
  if (Buffer.byteLength(JSON.stringify(renderRules(rules)), 'utf8') > 64_000) {
    throw new Error('规则总内容过长，请先合并或删除已有规则。');
  }
}
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export interface ConversationRow {
  id: string; owner: string; task_id: string | null; title: string; ba_id: string | null;
  status: string; error: string | null; capability_hash: string; capability: string; created_at: string;
}
/** One behaviour rule the user taught the assistant. */
export interface Rule {
  id: string;
  owner: string;
  text: string;
  createdAt: string;
  updatedAt: string;
}

/** One event pushed by an external system, as the 事件 list shows it. */
export interface ChannelEventView {
  id: number;
  eventUid: string;
  platform: string;
  chatId: string;
  chatType: string;
  title: string;
  senderId: string;
  senderName: string;
  content: string;
  mentionsMe: boolean;
  /** Caller-supplied source name; null on rows that were not pushed. */
  pushSource: string | null;
  /** The caller's own message id. */
  messageId: string;
  status: string;
  reason: string | null;
  createdAt: string;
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
  constructor(readonly directory: string, private config: Pick<Config, 'baUrl'>) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.filesDir = join(directory, 'files'); mkdirSync(this.filesDir, { recursive: true, mode: 0o700 });
    // Record which BA this directory belongs to. The directory name already
    // separates endpoints, so nothing reads this at runtime; it is written once
    // and kept, because an operator inspecting a directory (or adopting legacy
    // data, see `adoptLegacyDataDir`) needs to know which BA the contents came
    // from. Overwriting on every start would erase exactly that record.
    if (!existsSync(join(directory, 'endpoint'))) writeFileSync(join(directory, 'endpoint'), `${config.baUrl}\n`, { mode: 0o600, flag: 'wx' });
    const keyfile = join(directory, 'key');
    if (!existsSync(keyfile)) writeFileSync(keyfile, randomBytes(32), { mode: 0o600, flag: 'wx' });
    this.key = readFileSync(keyfile);
    this.db = new DatabaseSync(join(directory, 'assistant.sqlite'));
    chmodSync(join(directory, 'assistant.sqlite'), 0o600);
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS model_settings(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS email_settings(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS email_identities(owner TEXT PRIMARY KEY REFERENCES users(id), address TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS email_deliveries(
        owner TEXT NOT NULL REFERENCES users(id), request_id TEXT NOT NULL, digest TEXT NOT NULL,
        payload TEXT NOT NULL, created_at INTEGER NOT NULL, provider_id TEXT, status TEXT NOT NULL DEFAULT 'prepared',
        PRIMARY KEY(owner, request_id));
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
      CREATE INDEX IF NOT EXISTS messages_owner_role_sequence ON messages(owner, role, sequence DESC);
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
      CREATE INDEX IF NOT EXISTS event_owner_kind ON events(owner, kind, sequence);
      -- Pushed events. The caller supplies source and message_id, which
      -- together identify a message; push_dedupe marks the row as pushed so
      -- the partial index below never applies to other traffic.
      CREATE TABLE IF NOT EXISTS channel_events(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_uid TEXT NOT NULL UNIQUE, delivery_id TEXT,
        account_id TEXT NOT NULL, platform TEXT NOT NULL, chat_id TEXT NOT NULL,
        chat_type TEXT NOT NULL, message_id TEXT NOT NULL, sender_id TEXT NOT NULL,
        content TEXT NOT NULL, origin TEXT NOT NULL, occurred_at_ms INTEGER NOT NULL,
        observed_at_ms INTEGER NOT NULL, event_type TEXT NOT NULL, mentions_me INTEGER NOT NULL DEFAULT 0,
        raw TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        owner TEXT, conversation_id TEXT, batch_key TEXT, reason TEXT,
        push_source TEXT, push_dedupe TEXT,
        created_at TEXT NOT NULL);
      -- Replays are detected on (owner, source, message_id): both identifiers
      -- belong to the caller, and scoping by owner stops two users pushing the
      -- same source and id from dropping each other's events.
      CREATE UNIQUE INDEX IF NOT EXISTS channel_event_push_dedupe
        ON channel_events(owner, push_source, message_id) WHERE push_dedupe IS NOT NULL;
      CREATE INDEX IF NOT EXISTS channel_event_pending ON channel_events(status, id);
      CREATE INDEX IF NOT EXISTS channel_event_owner ON channel_events(owner, id);
      -- Credentials for the per-user push endpoint. token_hash is the lookup
      -- key; token_secret is the encrypted value, kept so a user can read their
      -- own URL back. A database copy alone cannot be replayed: the hash is
      -- one-way and the secret needs the key file.
      CREATE TABLE IF NOT EXISTS push_tokens(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), token_hash TEXT NOT NULL UNIQUE,
        token_secret TEXT, label TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, last_used_at TEXT);
      CREATE INDEX IF NOT EXISTS push_token_owner ON push_tokens(owner);
      -- Behaviour rules the user teaches the assistant. Kept per owner and
      -- sent with each main turn as a context snapshot.
      CREATE TABLE IF NOT EXISTS rules(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), text TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS rule_owner ON rules(owner, created_at);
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
  updateProfile(profile: Profile) {
    const value = JSON.stringify(profile);
    this.run('UPDATE users SET profile=? WHERE id=? AND profile<>?', value, profile.id, value);
  }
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
  artifacts(owner: string, limit = 40, cursor?: ArtifactCursor) {
    const rows = this.all<Artifact>(`SELECT f.id,f.name,f.mime,f.size,m.created_at AS createdAt,MAX(m.sequence) AS sequence
      FROM messages m JOIN json_each(m.attachments) a
      JOIN files f ON f.id=json_extract(a.value,'$.id') AND f.owner=m.owner
      WHERE m.owner=? AND m.role='assistant'
      GROUP BY f.id
      HAVING MAX(m.sequence)<? OR (MAX(m.sequence)=? AND f.id<?)
      ORDER BY sequence DESC,f.id DESC LIMIT ?`, owner,
    cursor?.sequence ?? Number.MAX_SAFE_INTEGER, cursor?.sequence ?? Number.MAX_SAFE_INTEGER, cursor?.id ?? '', limit + 1);
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return { items, nextCursor: rows.length > limit && last ? { sequence: last.sequence, id: last.id } : null };
  }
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
    const conversations = this.all<ConversationRow>('SELECT * FROM conversations WHERE owner=? ORDER BY created_at', owner).map<Conversation>(r => ({ id: r.id, taskId: r.task_id, title: r.title, status: r.status, error: r.error, baUrl: r.ba_id ? `${this.config.baUrl}/chat/${encodeURIComponent(r.ba_id)}` : null }));
    return { messages: this.messages(owner), tasks: this.tasks(owner), conversations, cursor: this.cursor(owner) };
  }
  close() { this.db.close(); }

  /** ---- Pushed events ----
   *
   * Events an external system pushed for one owner. Storing and delivering are
   * separate: the endpoint writes the row, and the wake loop turns pending rows
   * into an instruction afterwards, so a slow assistant never blocks the caller.
   */
  pushEvent(event: InboundEvent, owner: string, source: string): { inserted: boolean; id: number } {
    // Check first so the partial index is a backstop rather than the only guard:
    // a constraint error mid-batch would lose the events after it.
    const seen = this.get<{ id: number }>(
      'SELECT id FROM channel_events WHERE owner=? AND push_source=? AND message_id=?',
      owner, source, event.messageId);
    if (seen) return { inserted: false, id: seen.id };
    // `event_uid` carries a UNIQUE constraint, and the uid derived from the
    // caller's source and message id is only unique within that owner: two
    // users' systems both numbering from 1 is normal. Namespacing by owner
    // keeps the global constraint from becoming a cross-user collision.
    const result = this.run(`INSERT INTO channel_events
      (event_uid,delivery_id,account_id,platform,chat_id,chat_type,message_id,sender_id,content,
       origin,occurred_at_ms,observed_at_ms,event_type,mentions_me,raw,status,owner,push_source,push_dedupe,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?)`,
      `push:${JSON.stringify([owner, source, event.messageId])}`, event.deliveryId, event.accountId, event.platform, event.chatId,
      event.chatType, event.messageId, event.senderId, event.content, event.origin,
      event.occurredAtMs, event.observedAtMs, event.type, event.mentionsMe ? 1 : 0,
      JSON.stringify(event.raw ?? {}), owner, source, 'push', now());
    const inserted = Number(result.changes) > 0;
    if (inserted) this.event(owner, 'channel');
    return { inserted, id: Number(result.lastInsertRowid) };
  }
  /** Pushed events still waiting to reach the assistant, oldest first. */
  pendingPushes(owner: string, limit = 50): { id: number; source: string; receivedAtMs: number; event: InboundEvent }[] {
    return this.all<any>(`SELECT * FROM channel_events
      WHERE owner=? AND push_source IS NOT NULL AND status='pending' ORDER BY id LIMIT ?`, owner, limit)
      .map(row => ({ id: row.id as number, source: row.push_source as string, receivedAtMs: Date.parse(row.created_at), event: this.rowToEvent(row) }));
  }
  /** Owners with undelivered pushed events, for the wake loop. */
  pushOwners(): string[] {
    return this.all<{ owner: string }>(`SELECT DISTINCT owner FROM channel_events
      WHERE push_source IS NOT NULL AND status='pending' AND owner IS NOT NULL`).map(r => r.owner);
  }
  /** Mark pushed events handed to the assistant, recording their batch. */
  markPushesRouted(ids: number[], batchKey: string, reason: string) {
    for (const id of ids) {
      this.run("UPDATE channel_events SET status='routed',batch_key=?,reason=? WHERE id=?", batchKey, reason, id);
    }
  }
  /** Every pushed event for one owner, newest first, for the 事件 list. */
  channelEvents(owner: string, limit = 200): ChannelEventView[] {
    return this.all<any>(`SELECT id,event_uid,platform,chat_id,chat_type,message_id,sender_id,content,
        mentions_me,status,reason,push_source,created_at,raw
      FROM channel_events WHERE owner=? ORDER BY id DESC LIMIT ?`, owner, limit)
      .map(r => {
        const raw = (typeof r.raw === 'string' ? JSON.parse(r.raw || '{}') : {}) as any;
        const sender = (raw?.sender ?? {}) as Record<string, unknown>;
        return {
          id: r.id as number, eventUid: r.event_uid as string, platform: r.platform as string,
          chatId: r.chat_id as string, chatType: r.chat_type as string,
          title: (r.push_source as string | null) ?? (typeof raw?.chat_name === 'string' ? raw.chat_name : String(r.chat_id ?? '')),
          senderId: r.sender_id as string,
          senderName: typeof sender.name === 'string' ? sender.name : '',
          content: r.content as string, mentionsMe: Boolean(r.mentions_me),
          pushSource: (r.push_source as string | null) ?? null, messageId: r.message_id as string,
          status: r.status as string, reason: (r.reason as string | null) ?? null,
          createdAt: r.created_at as string,
        };
      });
  }
  private rowToEvent(row: any): InboundEvent {
    return {
      eventUid: row.event_uid, deliveryId: row.delivery_id, accountId: row.account_id,
      platform: row.platform, chatId: row.chat_id, chatType: row.chat_type, messageId: row.message_id,
      senderId: row.sender_id, content: row.content, origin: row.origin,
      occurredAtMs: row.occurred_at_ms, observedAtMs: row.observed_at_ms, type: row.event_type,
      mentionsMe: Boolean(row.mentions_me),
      raw: typeof row.raw === 'string' ? JSON.parse(row.raw || '{}') : row.raw,
    };
  }

  /** ---- Per-user push tokens ----
   *
   * The push endpoint authenticates on a URL-embedded token and resolves it to
   * exactly one owner, so every event it takes is attributed without the caller
   * naming an owner.
   */
  createPushToken(owner: string, label = ''): { id: string; token: string; label: string; createdAt: string } {
    const tokenId = id();
    const token = randomBytes(32).toString('base64url');
    const createdAt = now();
    this.run('INSERT INTO push_tokens(id,owner,token_hash,token_secret,label,enabled,created_at) VALUES(?,?,?,?,?,1,?)',
      tokenId, owner, hash(token), this.encrypt(token), label.slice(0, 60), createdAt);
    return { id: tokenId, token, label, createdAt };
  }
  /** Rotate the secret in place, keeping the row and its label. */
  rotatePushToken(owner: string, tokenId: string): { token: string } | undefined {
    const token = randomBytes(32).toString('base64url');
    const result = this.run('UPDATE push_tokens SET token_hash=?,token_secret=? WHERE id=? AND owner=?',
      hash(token), this.encrypt(token), tokenId, owner);
    return Number(result.changes) ? { token } : undefined;
  }
  enablePushToken(owner: string, tokenId: string, enabled: boolean): boolean {
    return Number(this.run('UPDATE push_tokens SET enabled=? WHERE id=? AND owner=?', enabled ? 1 : 0, tokenId, owner).changes) > 0;
  }
  deletePushToken(owner: string, tokenId: string): boolean {
    return Number(this.run('DELETE FROM push_tokens WHERE id=? AND owner=?', tokenId, owner).changes) > 0;
  }
  /** The tokens this owner can manage, including the secret so the panel can
   * show the full URL again instead of showing it only once. */
  pushTokens(owner: string): { id: string; label: string; enabled: boolean; createdAt: string; lastUsedAt: string | null; token: string }[] {
    return this.all<any>('SELECT id,label,enabled,created_at,last_used_at,token_secret FROM push_tokens WHERE owner=? ORDER BY created_at DESC', owner)
      .map(r => ({
        id: r.id as string, label: r.label as string, enabled: Boolean(r.enabled),
        createdAt: r.created_at as string, lastUsedAt: (r.last_used_at as string | null) ?? null,
        // Rows created before the secret was stored are unrecoverable; the panel
        // is told so rather than being handed a URL that would not work.
        token: r.token_secret ? this.decrypt(r.token_secret as string) : '',
      }));
  }
  /** Resolve a presented secret to its owner, or undefined when unknown or off. */
  pushTokenOwner(token: string): { id: string; owner: string } | undefined {
    return this.get<{ id: string; owner: string }>(
      'SELECT id,owner FROM push_tokens WHERE token_hash=? AND enabled=1', hash(token));
  }
  touchPushToken(tokenId: string) { this.run('UPDATE push_tokens SET last_used_at=? WHERE id=?', now(), tokenId); }

  /** ---- Behaviour rules ----
   *
   * Short statements the user teaches the assistant ("tell me when my manager
   * messages me"). Stored per owner and rendered into the main role prompt, so
   * the assistant sees them on every turn without being told again.
   */
  addRule(owner: string, text: string): Rule {
    const rule: Rule = { id: id(), owner, text: text.trim(), createdAt: now(), updatedAt: now() };
    checkRulesSize([...this.rules(owner), rule]);
    this.run('INSERT INTO rules(id,owner,text,created_at,updated_at) VALUES(?,?,?,?,?)',
      rule.id, rule.owner, rule.text, rule.createdAt, rule.updatedAt);
    this.event(owner, 'rules');
    return rule;
  }
  rules(owner: string): Rule[] {
    return this.all<any>('SELECT id,owner,text,created_at,updated_at FROM rules WHERE owner=? ORDER BY created_at', owner)
      .map(r => ({ id: r.id as string, owner: r.owner as string, text: r.text as string,
        createdAt: r.created_at as string, updatedAt: r.updated_at as string }));
  }
  updateRule(owner: string, ruleId: string, text: string): Rule | undefined {
    const rules = this.rules(owner);
    if (!rules.some(rule => rule.id === ruleId)) return undefined;
    checkRulesSize(rules.map(rule => rule.id === ruleId ? { text: text.trim() } : rule));
    const changed = this.run('UPDATE rules SET text=?,updated_at=? WHERE id=? AND owner=?',
      text.trim(), now(), ruleId, owner);
    if (!Number(changed.changes)) return undefined;
    this.event(owner, 'rules');
    return this.rules(owner).find(rule => rule.id === ruleId);
  }
  deleteRule(owner: string, ruleId: string): boolean {
    const removed = Number(this.run('DELETE FROM rules WHERE id=? AND owner=?', ruleId, owner).changes) > 0;
    if (removed) this.event(owner, 'rules');
    return removed;
  }
  /** Render this owner's rules as the markdown list sent with each main turn.
   *
   * Empty when there are none, so the prompt keeps a clean shape. Continuation
   * lines are indented so a multi-line rule stays one list item instead of
   * breaking out of the list.
   */
  rulesRevision(owner: string): number {
    return this.get<{ revision: number }>("SELECT coalesce(max(sequence),0) revision FROM events WHERE owner=? AND kind='rules'", owner)!.revision;
  }
  rulesMarkdown(owner: string): string {
    return renderRules(this.rules(owner));
  }
}
