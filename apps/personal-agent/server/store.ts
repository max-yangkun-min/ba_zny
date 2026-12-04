import { checkRulesSize } from './rule-context.js';
import { questionMessage, textParts } from './feishu-rendering.js';
import { ActionOrigins } from "./action-origins.js";
import { migrateSchedules } from './schedule-migration.js';
import { UIEvents } from './ui-events.js';
import { Memory } from './memory.js';
import type { ContextAttachment } from '@blade-hq/agent-client';
import { ModOrganizations } from './mod-organizations.js';
import { ModData } from './mod-data.js';
import { inputModContext } from './mod-store.js';
import { ModStore } from './mod-store.js';
import { CardStore, readCard } from './cards.js';
import type { MessageCard } from '../shared/cards.js';
import { hasBrowserToolUse } from './browser-use.js';
import type { MessageOperationTarget } from '../shared/device.js';
import { Ledger } from './ledger.js';
import { WorkStore } from './work-store.js';
import type { Config } from './config.js';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync, createReadStream } from 'node:fs';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { messageText } from './message-content.js';
import { effectiveForwardingMode } from './feishu-forwarding-mode.js';
import type { Artifact, ArtifactCursor, Attachment, AskUserQuestionCard, ConfirmationCard, ConfirmationDefinition, Conversation, DebugEntry, McpAppCardItem, ModelSettings, Profile, Snapshot, Task, TaskStatus, UserMessage } from '../shared/types.js';
import { storedEventRaw, storedEventReferences, type InboundEvent } from './event-payload.js';

export class InvalidTextError extends Error {
  constructor() { super('文本包含无法保存的空字符，请移除后重试'); }
}

export const id = () => randomUUID();
export const now = () => new Date().toISOString();
/** Label of the address every user starts with. Shared with the settings page
 * and the assistant tools so all three name it the same way. */
export const DEFAULT_PUSH_LABEL = '默认推送';

const renderRules = (rules: Pick<Rule, 'text'>[]) => rules.map(rule => rule.text.split('\n')
  .map((line, index) => index === 0 ? `- ${line}` : `  ${line}`).join('\n')).join('\n');
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export interface ConversationRow {
  id: string; owner: string; task_id: string | null; title: string; ba_id: string | null;
  role: 'main' | 'worker' | 'display' | 'title' | 'assistant';
  archived?: number;
  status: string; error: string | null; capability_hash: string; capability: string; created_at: string;
}
export interface Rule {
  id: string;
  owner: string;
  text: string;
  source: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 用户交给本助手管理的一个工作台；地址来自工作台勾选时那次请求。 */
export interface WorkbenchLink {
  workbenchId: string;
  name: string;
  hookUrl: string;
  itemsUrl: string;
  viewUrl: string;
  ruleId: string | null;
  createdAt: string;
  updatedAt: string;
}
interface WorkbenchLinkRow {
  owner: string; workbench_id: string; name: string; hook_url: string;
  items_url: string; view_url: string; rule_id: string | null;
  created_at: string; updated_at: string;
}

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
  pushSource: string | null;
  messageId: string;
  status: string;
  reason: string | null;
  createdAt: string;
}

export interface CommandRow {
  id: string; owner: string; conversation_id: string; kind: 'user' | 'instruction' | 'result' | 'answer';
  payload: string; status: string; error: string | null; created_at: string;
}
export class Store {
  readonly db: DatabaseSync;
  private statements = new Map<string, StatementSync>();
  private eventWrites = new Map<string, number>();
  readonly uiEvents: UIEvents;
  readonly changes = new EventEmitter();
  readonly origins: ActionOrigins;
  readonly filesDir: string;
  readonly memory: Memory;
  readonly work: WorkStore;
  readonly ledger: Ledger;
  readonly mods: ModStore;
  readonly cards: CardStore;
  readonly modData: ModData;
  readonly organizations: ModOrganizations;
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
    // Concurrent workers may open the same existing database during startup.
    // Set the wait policy before WAL mode can request a write lock.
    this.db.exec('PRAGMA busy_timeout=5000');
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS model_settings(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, profile TEXT NOT NULL, token TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS provider_routes(owner TEXT PRIMARY KEY REFERENCES users(id), provider_id TEXT UNIQUE NOT NULL, capability TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS user_memory(owner TEXT PRIMARY KEY REFERENCES users(id), body TEXT NOT NULL, revision INTEGER NOT NULL, source_order INTEGER NOT NULL, sources TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workspace_groups(owner TEXT PRIMARY KEY REFERENCES users(id),group_id TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS logins(id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS subaccounts(parent TEXT NOT NULL REFERENCES users(id), oauth_id TEXT NOT NULL, account_id TEXT NOT NULL UNIQUE REFERENCES users(id), PRIMARY KEY(parent,oauth_id));
      CREATE TABLE IF NOT EXISTS conversations(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), task_id TEXT UNIQUE, title TEXT NOT NULL,
        ba_id TEXT, status TEXT NOT NULL DEFAULT 'created', error TEXT, capability_hash TEXT UNIQUE NOT NULL,
        capability TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), title TEXT NOT NULL, instruction TEXT NOT NULL,
        status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, error TEXT,
        generation INTEGER NOT NULL DEFAULT 1, reported_generation INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS attention_settings(id INTEGER PRIMARY KEY CHECK(id=1), interval_minutes INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS attention_preferences(owner TEXT PRIMARY KEY REFERENCES users(id), value TEXT NOT NULL);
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
      CREATE TABLE IF NOT EXISTS feishu_forwards(
        message_id TEXT PRIMARY KEY,publication_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,payload TEXT,status TEXT NOT NULL DEFAULT 'pending',
        remote_message_id TEXT,chat_id TEXT,connection_id TEXT,app_id TEXT,recipient TEXT,error TEXT);
      CREATE INDEX IF NOT EXISTS feishu_forwards_status ON feishu_forwards(status);
      CREATE INDEX IF NOT EXISTS feishu_forwards_publication ON feishu_forwards(publication_id);
      CREATE TABLE IF NOT EXISTS messages(
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, owner TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT NOT NULL, attachments TEXT NOT NULL, created_at TEXT NOT NULL,
        reply_to TEXT, source TEXT, dedupe TEXT, delivery TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS confirmation_cards(
        message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        definition TEXT NOT NULL, response TEXT);
      CREATE TABLE IF NOT EXISTS message_operation_targets(
        message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, target TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ask_user_questions(
        message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        tool_call_id TEXT NOT NULL, definition TEXT NOT NULL,
        status TEXT NOT NULL, answer TEXT, reply_message_id TEXT,
        UNIQUE(conversation_id,tool_call_id));
      CREATE TABLE IF NOT EXISTS mcp_app_cards(
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        ba_session_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        title TEXT NOT NULL,
        plugin TEXT NOT NULL DEFAULT '',
        height INTEGER NOT NULL DEFAULT 320,
        created_at TEXT NOT NULL,
        UNIQUE(owner, ba_session_id, source_id));
      CREATE INDEX IF NOT EXISTS mcp_app_cards_conversation_tool ON mcp_app_cards(owner, conversation_id, tool_call_id);
      CREATE TABLE IF NOT EXISTS message_mcp_apps(
        message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        card_id TEXT NOT NULL REFERENCES mcp_app_cards(id) ON DELETE CASCADE);
      CREATE UNIQUE INDEX IF NOT EXISTS message_dedupe ON messages(owner, source, dedupe) WHERE dedupe IS NOT NULL;
      CREATE INDEX IF NOT EXISTS messages_owner_role_sequence ON messages(owner, role, sequence DESC);
      CREATE TABLE IF NOT EXISTS commands(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, conversation_id TEXT NOT NULL REFERENCES conversations(id),
        kind TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', error TEXT, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS commands_pending ON commands(conversation_id) WHERE status IN ('pending');
      CREATE INDEX IF NOT EXISTS commands_conversation_status ON commands(conversation_id,status);
      CREATE INDEX IF NOT EXISTS commands_active_status ON commands(status,conversation_id) WHERE status IN ('pending');
      CREATE INDEX IF NOT EXISTS commands_delivery_error ON commands(owner,conversation_id) WHERE status IN ('pending','sent') AND error IS NOT NULL;
      UPDATE commands SET status='pending' WHERE status='uncertain';
      UPDATE messages SET delivery='pending' WHERE delivery='uncertain';
      UPDATE commands SET payload=json_remove(payload,'$.deliveryRecovery') WHERE json_type(payload,'$.deliveryRecovery') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS commands_owner_kind_message ON commands(owner,kind,json_extract(payload,'$.messageId'));
      CREATE INDEX IF NOT EXISTS tasks_active ON tasks(status,id);
      CREATE INDEX IF NOT EXISTS conversations_active ON conversations(id) WHERE ba_id IS NOT NULL AND status IN ('running','waiting_for_input');
      CREATE INDEX IF NOT EXISTS tasks_owner_updated ON tasks(owner,updated_at DESC,created_at DESC,id DESC);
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
      CREATE INDEX IF NOT EXISTS debug_assistant_conversation ON debug(owner, conversation_id, id DESC) WHERE kind='assistant';
      CREATE INDEX IF NOT EXISTS event_owner ON events(owner, sequence);
      CREATE TABLE IF NOT EXISTS browser_eligibility(
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        used INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS connector_browser_sessions(
        owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL, ba_id TEXT NOT NULL, PRIMARY KEY(owner,name));
      CREATE TABLE IF NOT EXISTS connector_authorizations(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL, ba_id TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS connector_cards(
        message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        name TEXT NOT NULL, label TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS connector_card_requirements(
        message_id TEXT PRIMARY KEY REFERENCES connector_cards(message_id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        tool_call_id TEXT NOT NULL, connection_id TEXT NOT NULL, app_id TEXT NOT NULL,
        operation TEXT NOT NULL, capabilities TEXT NOT NULL, started INTEGER NOT NULL DEFAULT 0,
        UNIQUE(conversation_id,tool_call_id,connection_id));
      CREATE TABLE IF NOT EXISTS browser_cards(
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        message_id TEXT UNIQUE NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        tab_id TEXT NOT NULL, title TEXT NOT NULL, host TEXT NOT NULL, preview BLOB);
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
      -- Display-only label lookup must not scan an owner's entire push history.
      CREATE INDEX IF NOT EXISTS channel_event_display_name ON channel_events(
        owner, platform, chat_id,
        json_extract(raw,'$._pa_event_references.connectionId'),
        json_extract(raw,'$._pa_event_references.appId'), id DESC)
        WHERE json_extract(raw,'$._pa_verified_place')=1
          AND json_extract(raw,'$._pa_event_references.chatName') IS NOT NULL;
      -- Credentials for the per-user push endpoint. token_hash is the lookup
      -- key; token_secret is the encrypted value, kept so a user can read their
      -- own URL back. A database copy alone cannot be replayed: the hash is
      -- one-way and the secret needs the key file.
      CREATE TABLE IF NOT EXISTS push_tokens(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), token_hash TEXT NOT NULL UNIQUE,
        token_secret TEXT, label TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, last_used_at TEXT);
      CREATE INDEX IF NOT EXISTS push_token_owner ON push_tokens(owner);
      CREATE UNIQUE INDEX IF NOT EXISTS push_token_owned_id ON push_tokens(owner,id);
      CREATE TABLE IF NOT EXISTS managed_push_tokens(
        owner TEXT NOT NULL, connection_id TEXT NOT NULL, token_id TEXT NOT NULL UNIQUE, bound INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(owner,connection_id),
        FOREIGN KEY(owner,token_id) REFERENCES push_tokens(owner,id) ON DELETE CASCADE);
      -- Whether this user already got their starting push address. A row means
      -- "done, never again"; the tokens themselves cannot say that, because a
      -- user who deleted their only address has none left and would otherwise
      -- look like a new user on every later login.
      CREATE TABLE IF NOT EXISTS push_default_grants(owner TEXT PRIMARY KEY REFERENCES users(id), granted_at TEXT NOT NULL,
        created_at TEXT);
      -- Behaviour rules the user teaches the assistant. Kept per owner and
      -- sent with each main turn as a context snapshot.
      CREATE TABLE IF NOT EXISTS rules(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), text TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS rule_owner ON rules(owner, created_at);
      -- 交给本助手管理的工作台。由用户在组织智能体的工作台页面勾选后写入，
      -- 地址来自那次请求本身；rule_id 指向这里为它维护的那条规则。
      CREATE TABLE IF NOT EXISTS workbench_links(
        owner TEXT NOT NULL REFERENCES users(id), workbench_id TEXT NOT NULL, name TEXT NOT NULL,
        hook_url TEXT NOT NULL, items_url TEXT NOT NULL, view_url TEXT NOT NULL,
        rule_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY(owner, workbench_id));
      -- Retired workspace metadata must not keep foreign keys to active conversations.
      DROP TABLE IF EXISTS workspace_bindings;
    `);
    const loginColumns = this.db.prepare('PRAGMA table_info(logins)').all() as {name:string}[];
    if (!loginColumns.some(c => c.name === 'source_verified')) this.db.exec('ALTER TABLE logins ADD COLUMN source_verified INTEGER NOT NULL DEFAULT 0');
    if (!loginColumns.some(c => c.name === 'actor')) {
      this.db.exec('ALTER TABLE logins ADD COLUMN actor TEXT REFERENCES users(id)');
      this.run('UPDATE logins SET actor=owner,source_verified=1 WHERE actor IS NULL AND expires>?', Date.now());
    }
    const ruleColumns = this.db.prepare('PRAGMA table_info(rules)').all() as {name:string}[];
    if (!ruleColumns.some(c => c.name === 'source')) this.db.exec('ALTER TABLE rules ADD COLUMN source TEXT');
    const recoveryColumns=this.db.prepare('PRAGMA table_info(connector_card_requirements)').all() as {name:string}[];
    if(!recoveryColumns.some(c=>c.name==='details')) this.db.exec("ALTER TABLE connector_card_requirements ADD COLUMN details TEXT NOT NULL DEFAULT '{}'");
    const previewColumns = this.db.prepare('PRAGMA table_info(browser_cards)').all() as { name: string }[];
    if (!previewColumns.some(c => c.name === 'preview_status')) this.db.exec('ALTER TABLE browser_cards ADD COLUMN preview_status TEXT');
    if (!previewColumns.some(c => c.name === 'preview_revision')) this.db.exec('ALTER TABLE browser_cards ADD COLUMN preview_revision INTEGER NOT NULL DEFAULT 0');
    const columns = this.db.prepare('PRAGMA table_info(conversations)').all() as { name: string }[];
    if (!columns.some(c => c.name === 'archived')) this.db.exec('ALTER TABLE conversations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
    if (!columns.some(c => c.name === 'role')) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN role TEXT NOT NULL DEFAULT 'main'; UPDATE conversations SET role='worker' WHERE task_id IS NOT NULL;");
    }
    const oneMainSql = (this.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='one_main'").get() as { sql?: string } | undefined)?.sql;
    if (oneMainSql && !oneMainSql.includes("role='main'")) this.db.exec('DROP INDEX IF EXISTS one_main');
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS one_main ON conversations(owner) WHERE role='main'; CREATE UNIQUE INDEX IF NOT EXISTS one_display ON conversations(owner) WHERE role='display'; CREATE INDEX IF NOT EXISTS conversations_owner_active ON conversations(owner,archived,role,created_at); CREATE INDEX IF NOT EXISTS conversations_role_active ON conversations(role,id) WHERE archived=0; CREATE INDEX IF NOT EXISTS conversations_ba_active ON conversations(owner,ba_id) WHERE archived=0 AND ba_id IS NOT NULL;");
    // Accounts that already exist are not new users, so record them as handled
    // without giving them a default address. This runs exactly once, on the
    // start that first adds the created_at column, which is the schema marker —
    // running it on every start would also catch a user whose login was
    // interrupted after saveUser but before ensureDefaultPushToken, and that
    // user would then never get the address they were promised.
    const grantColumns = this.db.prepare('PRAGMA table_info(push_default_grants)').all() as { name: string }[];
    if (!grantColumns.some(c => c.name === 'created_at')) {
      this.db.exec(`ALTER TABLE push_default_grants ADD COLUMN created_at TEXT;
        INSERT OR IGNORE INTO push_default_grants(owner, granted_at)
          SELECT id, 'pre-feature' FROM users;`);
    }
    const taskColumns = this.db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[];
    if (!taskColumns.some(c => c.name === 'requester_conversation_id')) this.db.exec('ALTER TABLE tasks ADD COLUMN requester_conversation_id TEXT REFERENCES conversations(id)');
    this.run('INSERT OR IGNORE INTO attention_settings VALUES(1,120)');
    // 旧记录全部来自飞书。仅补缺失列，保留 token、bound、enabled 与暂停意图。
    const managedColumns = this.db.prepare('PRAGMA table_info(managed_push_tokens)').all() as {name:string}[];
    this.transaction(() => {
      if (!managedColumns.some(c => c.name === 'connector_name')) this.db.exec("ALTER TABLE managed_push_tokens ADD COLUMN connector_name TEXT NOT NULL DEFAULT 'connector.builtin.feishu'");
      if (!managedColumns.some(c => c.name === 'platform')) this.db.exec("ALTER TABLE managed_push_tokens ADD COLUMN platform TEXT NOT NULL DEFAULT 'feishu'");
    });
    const scheduleColumns = this.db.prepare('PRAGMA table_info(schedules)').all() as { name: string }[];
    if (!scheduleColumns.some(c => c.name === 'trigger_ids')) this.db.exec('ALTER TABLE schedules ADD COLUMN trigger_ids TEXT');
    if (!scheduleColumns.some(c => c.name === 'recipientConversationId')) this.db.exec("ALTER TABLE schedules ADD COLUMN recipientConversationId TEXT REFERENCES conversations(id); ALTER TABLE schedules ADD COLUMN workRefs TEXT NOT NULL DEFAULT '{}'; ALTER TABLE schedules ADD COLUMN dueAt TEXT; ALTER TABLE schedules ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;");
    const runColumns = this.db.prepare('PRAGMA table_info(schedule_runs)').all() as { name: string }[];
    if (!runColumns.some(c => c.name === 'command_id')) this.db.exec('ALTER TABLE schedule_runs ADD COLUMN command_id TEXT');
    if (!runColumns.some(c => c.name === 'snapshot')) this.db.exec("ALTER TABLE schedule_runs ADD COLUMN snapshot TEXT NOT NULL DEFAULT '{}'");
    this.db.exec(`CREATE TABLE IF NOT EXISTS event_subscriptions(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id),value TEXT NOT NULL,revision INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS event_subscription_owner ON event_subscriptions(owner);
      CREATE TABLE IF NOT EXISTS event_decisions(owner TEXT NOT NULL,event_id INTEGER NOT NULL,subscription_id TEXT NOT NULL,revision INTEGER NOT NULL,recipient_id TEXT NOT NULL,matched INTEGER NOT NULL,reason TEXT NOT NULL,implementation TEXT NOT NULL,duration_ms INTEGER NOT NULL,usage TEXT,command_id TEXT,created_at TEXT NOT NULL,retry_at INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(event_id,subscription_id));`);
    const decisionColumns = this.db.prepare('PRAGMA table_info(event_decisions)').all() as { name: string }[];
    if (!decisionColumns.some(c => c.name === 'retry_at')) this.db.exec('ALTER TABLE event_decisions ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0');
    migrateSchedules(this);
    this.memory = new Memory(this);
    this.work = new WorkStore(this);
    this.origins = new ActionOrigins(this);
    this.ledger = new Ledger(this);
    this.transaction(() => {
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='connector_guides'").get()) {
      this.db.exec(`
        UPDATE activity_runs SET status='interrupted',reported=1 WHERE command_id IN
          (SELECT command_id FROM connector_guides WHERE command_id IN
            (SELECT id FROM commands WHERE status='pending' AND json_type(payload,'$.prepared') IS NULL));
        UPDATE commands SET status='cancelled' WHERE status='pending' AND json_type(payload,'$.prepared') IS NULL
          AND id IN (SELECT command_id FROM connector_guides);
        DROP TABLE connector_guides;
      `);
    }
    });
    this.mods = new ModStore(this);
    this.cards = new CardStore(this);
    this.modData = new ModData(this);
    this.organizations = new ModOrganizations(this);
    this.uiEvents = new UIEvents(this);
    for (const { owner } of this.all<{ owner: string }>('SELECT DISTINCT owner FROM events')) this.pruneEvents(owner);
    this.changes.setMaxListeners(0);
  }
  private statement(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) { statement = this.db.prepare(sql); this.statements.set(sql, statement); }
    return statement;
  }
  run(sql: string, ...values: (string | number | null)[]) {
    // Node 22's SQLite TEXT reader truncates at NUL; reject before persisting it.
    if (values.some(value => typeof value === 'string' && value.includes('\0'))) throw new InvalidTextError();
    return this.statement(sql).run(...values);
  }
  get<T>(sql: string, ...values: (string | number | null)[]): T | undefined { return this.statement(sql).get(...values) as T | undefined; }
  all<T>(sql: string, ...values: (string | number | null)[]): T[] { return this.statement(sql).all(...values) as T[]; }
  private transactionOpen = false;
  get inTransaction() { return this.transactionOpen; }
  /**
   * Nested calls join the open transaction instead of starting a second one:
   * SQLite has no savepoints here, and a second BEGIN fails outright. The inner
   * failure therefore rolls back the outer work too, which is what every caller
   * that wraps business writes in a transaction already expects.
   */
  transaction<T>(fn: () => T): T {
    if (this.transactionOpen) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.transactionOpen = true;
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
    finally { this.transactionOpen = false; }
  }
  inputContexts(owner: string): ContextAttachment[] {
    const source = this.ledger.source.getStore();
    const command = source && this.get<{ payload: string }>('SELECT payload FROM commands WHERE id=? AND owner=?', source.commandId, owner);
    return command ? JSON.parse(command.payload).contextAttachments ?? [] : [];
  }
  encrypt(value: string) {
    const nonce = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    return Buffer.concat([nonce, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
  }
  decrypt(value: string) {
    const data = Buffer.from(value, 'base64'); const decipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(-16)); return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString('utf8');
  }
  /** 只有 BA 身份、还没在 PA 登录过的用户；登录后 saveUser 会覆盖这份占位资料。 */
  ensureUser(profile: Profile) {
    this.run('INSERT INTO users(id,profile,token) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING',
      profile.id, JSON.stringify(profile), this.encrypt(''));
  }
  saveUser(profile: Profile, token: string) {
    this.run('INSERT INTO users VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET profile=excluded.profile,token=excluded.token', profile.id, JSON.stringify(profile), this.encrypt(token));
  }
  profile(owner: string): Profile { return JSON.parse(this.get<{ profile: string }>('SELECT profile FROM users WHERE id=?', owner)!.profile); }
  updateProfile(profile: Profile) {
    const value = JSON.stringify(profile);
    this.run('UPDATE users SET profile=? WHERE id=? AND profile<>?', value, profile.id, value);
  }
  userPreferences(owner: string): Record<string, unknown> {
    // Keep the existing per-user JSON store; UI preferences do not need a
    // separate database or any change to delivery/attention behavior.
    const row = this.get<{ value: string }>('SELECT value FROM attention_preferences WHERE owner=?', owner);
    return row ? JSON.parse(row.value) : {};
  }
  saveUserPreferences(owner: string, patch: Record<string, unknown>) {
    const value = { ...this.userPreferences(owner), ...patch };
    this.run('INSERT INTO attention_preferences(owner,value) VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET value=excluded.value', owner, JSON.stringify(value));
  }
  modelSettings(): ModelSettings | null {
    const row = this.get<{ value: string }>('SELECT value FROM model_settings WHERE id=1');
    return row ? JSON.parse(row.value) : null;
  }
  saveModelSettings(settings: ModelSettings, initialize = false) {
    this.run(initialize ? 'INSERT OR IGNORE INTO model_settings VALUES(1,?)' : 'INSERT INTO model_settings VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value', JSON.stringify(settings));
  }
  refreshPendingPreparedModels(owner: string, settings: ModelSettings) {
    const rows = this.all<{ id: string; payload: string }>("SELECT id,payload FROM commands WHERE owner=? AND status='pending' AND json_type(payload,'$.prepared')='object'", owner);
    for (const row of rows) {
      const payload = JSON.parse(row.payload) as { prepared?: { options?: Record<string, unknown> } };
      if (!payload.prepared?.options) continue;
      payload.prepared.options.model = settings.model;
      payload.prepared.options.thinkingOverride = settings.thinking;
      if (settings.reasoningLevel) payload.prepared.options.reasoningLevel = settings.reasoningLevel;
      else delete payload.prepared.options.reasoningLevel;
      this.run('UPDATE commands SET payload=?, error=NULL WHERE id=?', JSON.stringify(payload), row.id);
    }
  }
  token(owner: string) { return this.decrypt(this.get<{ token: string }>('SELECT token FROM users WHERE id=?', owner)!.token); }
  providerRoute(owner: string) {
    const select = () => this.get<{ provider_id: string; capability: string }>('SELECT provider_id,capability FROM provider_routes WHERE owner=?', owner);
    let route = select();
    if (!route) {
      this.run('INSERT INTO provider_routes VALUES(?,?,?) ON CONFLICT(owner) DO NOTHING', owner, `pa-${id()}`, this.encrypt(randomBytes(32).toString('base64url')));
      route = select()!;
    }
    return { providerId: route.provider_id, capability: this.decrypt(route.capability) };
  }
  login(owner: string, actor = owner, sourceVerified = false) {
    const cookie = randomBytes(32).toString('base64url');
    this.run('INSERT INTO logins(id,owner,expires,actor,source_verified) VALUES(?,?,?,?,?)', hash(cookie), owner, Date.now() + 30 * 86400_000, actor, sourceVerified ? 1 : 0);
    return cookie;
  }
  authenticate(cookie?: string) {
    return cookie ? this.get<{ owner: string }>('SELECT owner FROM logins WHERE id=? AND expires>?', hash(cookie), Date.now())?.owner : undefined;
  }
  loginVerified(cookie?: string) {
    return !!(cookie && this.get<{ source_verified: number }>('SELECT source_verified FROM logins WHERE id=? AND expires>?', hash(cookie), Date.now())?.source_verified);
  }
  loginActor(cookie?: string) {
    return cookie ? this.get<{ actor: string }>('SELECT coalesce(actor,owner) actor FROM logins WHERE id=? AND expires>?',hash(cookie),Date.now())?.actor : undefined;
  }
  createConversation(owner: string, title: string, taskId: string | null = null, role: ConversationRow['role'] = taskId ? 'worker' : 'main') {
    const secret = randomBytes(32).toString('base64url'); const conversationId = id();
    this.run('INSERT INTO conversations(id,owner,task_id,title,capability_hash,capability,created_at,role) VALUES(?,?,?,?,?,?,?,?)', conversationId, owner, taskId, title, hash(secret), this.encrypt(secret), now(), role);
    return this.conversation(conversationId)!;
  }
  main(owner: string) {
    return this.get<ConversationRow>("SELECT * FROM conversations WHERE owner=? AND role='main'", owner) ?? this.createConversation(owner, '我的助手');
  }
  async reset(owner: string) {
    const files = this.all<{ id: string }>('SELECT id FROM files WHERE owner=?', owner);
    const main = this.transaction(() => {
      // Local pending inputs may already be accepted remotely; reset still retires their original sessions.
      this.run(`UPDATE channel_events SET status='cancelled',reason='助手已重置，旧投递已取消'
        WHERE owner=? AND push_source IS NOT NULL AND (status='pending' OR (status='routed' AND batch_key IN
          (SELECT id FROM commands WHERE owner=? AND status='pending')))`, owner, owner);
      this.run('DELETE FROM tool_receipts WHERE conversation_id IN (SELECT id FROM conversations WHERE owner=?)', owner);
      this.run('UPDATE connector_authorizations SET expires=0 WHERE owner=?', owner);
      this.run('DELETE FROM schedule_messages WHERE message_id IN (SELECT id FROM messages WHERE owner=?)', owner);
      for (const table of [ 'card_types', 'command_origins', 'ui_events', 'event_decisions', 'event_subscriptions', 'activity_steps', 'activity_publications', 'activity_runs', 'activity_threads', 'display_state', 'work_activities', 'work_records', 'schedule_runs', 'schedules', 'commands', 'debug', 'mcp_app_cards', 'messages', 'tasks', 'conversations', 'files']) this.run(`DELETE FROM ${table} WHERE owner=?`, owner);
      return this.main(owner);
    });
    await Promise.all(files.map(async file => {
      try { await rm(join(this.filesDir, file.id), { force: true }); }
      catch { this.debug(owner, main.id, 'error', { message: '旧附件文件清理失败，附件访问权限已撤销', fileId: file.id }); }
    }));
    await rm(join(this.directory, 'cards', 'users', owner), { recursive: true, force: true }).catch(() => {});
    return main;
  }
  conversation(conversationId: string) { return this.get<ConversationRow>('SELECT * FROM conversations WHERE id=? AND archived=0', conversationId); }
  sessionConversation(owner: string, sessionId: string) {
    const matches = this.all<ConversationRow>("SELECT * FROM conversations WHERE owner=? AND ba_id=? AND archived=0 AND role IN ('main','assistant','worker') LIMIT 2", owner, sessionId);
    return matches.length === 1 ? matches[0] : undefined;
  }
  assistants(owner: string) {
    return this.all<Pick<ConversationRow, 'id' | 'title' | 'status'>>(
      "SELECT id,title,status FROM conversations WHERE owner=? AND role='assistant' AND archived=0 ORDER BY created_at,id", owner);
  }
  interactive(owner: string, conversationId?: string) {
    const conversation = conversationId ? this.conversation(conversationId) : this.main(owner);
    if (!conversation || conversation.owner !== owner || !['main','assistant'].includes(conversation.role)) throw new Error('找不到此对话');
    return conversation;
  }

  event(owner: string, kind = 'state') {
    const sequence = Number(this.run('INSERT INTO events(owner,kind) VALUES(?,?)', owner, kind).lastInsertRowid);
    const writes = (this.eventWrites.get(owner) ?? 0) + 1;
    if (writes >= 256) {
      this.eventWrites.set(owner, 0);
      this.pruneEvents(owner);
    } else {
      this.eventWrites.set(owner, writes);
    }
    this.changes.emit(owner); return sequence;
  }
  private pruneEvents(owner: string) {
    // Keep a bounded replay window plus the latest sequence of every event kind so
    // cursor(owner), rulesRevision(owner), and stale SSE reconnects stay lossless.
    this.run(`DELETE FROM events WHERE owner=?
      AND sequence<=COALESCE((SELECT sequence FROM events WHERE owner=? ORDER BY sequence DESC LIMIT 1 OFFSET 500),0)
      AND sequence NOT IN (SELECT max(sequence) FROM events WHERE owner=? GROUP BY kind)`, owner, owner, owner);
  }
  cursor(owner: string) { return this.get<{ n: number }>('SELECT coalesce(max(sequence),0) n FROM events WHERE owner=?', owner)!.n; }
  messages(owner: string, before?: number, limit = 100, conversationId?: string, scheduleMessageIds?: string[]): UserMessage[] {
    // Cards are read per page below: one more LEFT JOIN on the wide message query
    // would widen every row, including the 99% that carry no card.
    const scope = conversationId ? "m.source=?" : "NOT EXISTS(SELECT 1 FROM conversations a WHERE a.id=m.source AND a.role='assistant')";
    const rows = this.all<any>(`SELECT m.*,sm.schedule_id,sm.title schedule_title,sm.run_ids,ms.source mod_source,b.conversation_id,b.tab_id,b.title browser_title,b.host browser_host,c.status browser_status,b.preview_revision,k.name connector_name,k.label connector_label,k.completed connector_completed,t.target operation_target,q.definition confirmation_definition,q.response confirmation_response,a.definition question_definition,a.tool_call_id,a.status question_status,a.answer question_answer FROM messages m LEFT JOIN schedule_messages sm ON sm.message_id=m.id LEFT JOIN mod_message_sources ms ON ms.message_id=m.id LEFT JOIN message_operation_targets t ON t.message_id=m.id LEFT JOIN connector_cards k ON k.message_id=m.id LEFT JOIN browser_cards b ON b.message_id=m.id LEFT JOIN conversations c ON c.id=b.conversation_id LEFT JOIN confirmation_cards q ON q.message_id=m.id LEFT JOIN ask_user_questions a ON a.message_id=m.id WHERE m.owner=? AND ${scope} AND m.sequence<? ${scheduleMessageIds ? 'AND sm.message_id IS NOT NULL AND m.id IN (SELECT value FROM json_each(?))' : ''} ORDER BY m.sequence DESC LIMIT ?`, owner, ...(conversationId ? [conversationId] : []), before ?? Number.MAX_SAFE_INTEGER, ...(scheduleMessageIds ? [JSON.stringify(scheduleMessageIds)] : []), limit);
    const cards = new Map<string, MessageCard>();
    const mcpApps = new Map<string, McpAppCardItem>();
    if (rows.length) {
      const ids = rows.map(r => r.id);
      const placeholders = ids.map(() => '?').join(',');
      for (const row of this.all<{ message_id: string; definition: string; data: string; response: string | null; card_type_id: string | null }>(`SELECT message_id,definition,data,response,card_type_id FROM message_cards WHERE message_id IN (${placeholders})`, ...ids)) {
        cards.set(row.message_id, readCard(row.definition, row.data, row.response, row.card_type_id).card);
      }
      for (const row of this.all<{ message_id: string; id: string; source_id: string; title: string; plugin: string; height: number }>(`SELECT ma.message_id,a.id,a.source_id,a.title,a.plugin,a.height FROM message_mcp_apps ma JOIN mcp_app_cards a ON a.id=ma.card_id WHERE ma.message_id IN (${placeholders})`, ...ids)) {
        mcpApps.set(row.message_id, { cardId: row.id, sourceId: row.source_id, title: row.title, plugin: row.plugin, height: row.height });
      }
    }
    return rows.reverse().map(r => ({ id: r.id, ...(r.schedule_id ? { scheduleRun: { scheduleId: r.schedule_id, title: r.schedule_title, runs: JSON.parse(r.run_ids).map((runId: string) => this.scheduleRun(owner, runId)) } } : {}), sequence: r.sequence, role: r.role, ...(r.mod_source && r.mod_source !== 'null' ? { sourceMod: JSON.parse(r.mod_source) } : {}), content: r.content, attachments: JSON.parse(r.attachments), ...(r.operation_target ? { operationTarget: JSON.parse(r.operation_target) } : {}), createdAt: r.created_at, replyTo: r.reply_to, delivery: r.delivery, ...(r.connector_name ? { connector: { name: r.connector_name, label: r.connector_label, completed: !!r.connector_completed } } : {}), ...(r.conversation_id ? { browser: { conversationId: r.conversation_id, tabId: r.tab_id, title: r.browser_title, host: r.browser_host, status: r.browser_status, previewRevision: r.preview_revision } } : {}), ...(r.confirmation_definition ? { confirmation: { ...JSON.parse(r.confirmation_definition), response: r.confirmation_response ? JSON.parse(r.confirmation_response) : null } } : {}), ...(r.question_definition ? { askUserQuestion: { ...JSON.parse(r.question_definition), toolCallId: r.tool_call_id, status: r.question_status, answer: r.question_answer ? JSON.parse(r.question_answer) : null } } : {}), ...(rows.length && cards.has(r.id) ? { card: cards.get(r.id)! } : {}), ...(rows.length && mcpApps.has(r.id) ? { mcpApp: mcpApps.get(r.id)! } : {}) }));
  }
  upsertMcpAppCard(owner: string, input: { conversationId: string; baSessionId: string; toolCallId: string; sourceId: string; title: string; plugin?: string; height?: number }): McpAppCardItem {
    const height = Number.isFinite(input.height) && (input.height ?? 0) > 0 ? Math.round(input.height!) : 320;
    const title = input.title.trim() || '应用卡片';
    const plugin = (input.plugin ?? '').trim();
    const existing = this.get<{ id: string; title: string; plugin: string; height: number }>(
      'SELECT id,title,plugin,height FROM mcp_app_cards WHERE owner=? AND ba_session_id=? AND source_id=?',
      owner, input.baSessionId, input.sourceId,
    );
    if (existing) {
      if ((title && existing.title !== title) || (plugin && existing.plugin !== plugin) || existing.height !== height) {
        this.run('UPDATE mcp_app_cards SET title=?,plugin=?,height=? WHERE id=?', title || existing.title, plugin || existing.plugin, height, existing.id);
      }
      return { cardId: existing.id, sourceId: input.sourceId, title: title || existing.title, plugin: plugin || existing.plugin, height };
    }
    const cardId = id();
    this.run(
      'INSERT INTO mcp_app_cards(id,owner,conversation_id,ba_session_id,tool_call_id,source_id,title,plugin,height,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      cardId, owner, input.conversationId, input.baSessionId, input.toolCallId, input.sourceId, title, plugin, height, new Date().toISOString(),
    );
    return { cardId, sourceId: input.sourceId, title, plugin, height };
  }
  mcpAppCard(owner: string, cardId: string) {
    return this.get<{ id: string; owner: string; conversation_id: string; ba_session_id: string; tool_call_id: string; source_id: string; title: string; plugin: string; height: number }>(
      'SELECT a.* FROM mcp_app_cards a JOIN conversations c ON c.id=a.conversation_id AND c.archived=0 WHERE a.owner=? AND a.id=?',
      owner, cardId,
    );
  }
  mcpAppCardForConversation(owner: string, conversationId: string, selector: { toolCallId?: string; sourceId?: string }) {
    if (selector.sourceId && selector.toolCallId) {
      return this.get<{ id: string; source_id: string; title: string; plugin: string; height: number }>(
        'SELECT id,source_id,title,plugin,height FROM mcp_app_cards WHERE owner=? AND conversation_id=? AND source_id=? AND tool_call_id=? LIMIT 1',
        owner, conversationId, selector.sourceId, selector.toolCallId,
      );
    }
    if (selector.sourceId) {
      return this.get<{ id: string; source_id: string; title: string; plugin: string; height: number }>(
        'SELECT id,source_id,title,plugin,height FROM mcp_app_cards WHERE owner=? AND conversation_id=? AND source_id=? LIMIT 1',
        owner, conversationId, selector.sourceId,
      );
    }
    if (selector.toolCallId) {
      return this.get<{ id: string; source_id: string; title: string; plugin: string; height: number }>(
        'SELECT id,source_id,title,plugin,height FROM mcp_app_cards WHERE owner=? AND conversation_id=? AND tool_call_id=? ORDER BY rowid DESC LIMIT 1',
        owner, conversationId, selector.toolCallId,
      );
    }
    return undefined;
  }
  publishMcpAppCard(messageId: string, cardId: string) {
    this.run('INSERT OR REPLACE INTO message_mcp_apps(message_id,card_id) VALUES(?,?)', messageId, cardId);
  }
  scheduleRun(owner: string, runId: string) {
    const run = this.get<{id: string; scheduled_at: string; status: string; error: string | null; command_id: string | null; activity_id: string | null; execution_status: string | null; command_status: string | null; result: string | null}>(`SELECT r.id,r.scheduled_at,r.status,r.error,r.command_id,a.activity_id,a.status execution_status,c.status command_status,a.result FROM schedule_runs r LEFT JOIN activity_runs a ON a.command_id=r.command_id LEFT JOIN commands c ON c.id=r.command_id WHERE r.owner=? AND r.id=?`, owner, runId);
    if (!run) throw new Error('执行记录不存在');
    // Only explicit, owned continuation edges replace a predecessor. Separate
    // failed branches still count, even while another branch is running.
    const executions = this.all<{status: string; result: string}>(`SELECT CASE WHEN c.status='failed' THEN 'failed' WHEN c.status='cancelled' THEN 'interrupted' ELSE a.status END status,a.result
      FROM activity_runs a LEFT JOIN commands c ON c.id=a.command_id WHERE a.owner=? AND a.schedule_run_id=?
      AND NOT (a.status IN ('interrupted','resumed') AND EXISTS (
        SELECT 1 FROM activity_runs successor JOIN commands next ON next.id=successor.command_id AND next.owner=a.owner
        WHERE successor.owner=a.owner AND successor.schedule_run_id=a.schedule_run_id AND successor.command_id<>a.command_id
        AND ((a.status='resumed' AND next.kind='answer' AND json_extract(next.payload,'$.questionCommandId')=a.command_id)
          OR (a.status='interrupted' AND (json_extract(next.payload,'$.resumedFrom')=a.command_id OR EXISTS(
            SELECT 1 FROM json_each(next.payload,'$.contextAttachments') j WHERE json_extract(j.value,'$.id')='pa:background-resume' AND json_extract(j.value,'$.data.commandId')=a.command_id))))))`, owner, runId);
    const active = ['pending','running','waiting','waiting_for_input','steered'];
    const incomplete = executions.find(a => ![...active,'completed'].includes(a.status) || JSON.parse(a.result).err_msg);
    const status = run.status === 'failed' || incomplete || ['failed','cancelled'].includes(run.command_status ?? '') ? 'incomplete'
      : executions.some(a => active.includes(a.status)) ? 'running'
      : executions.length && executions.every(a => a.status === 'completed') ? 'completed' : 'incomplete';
    const result = JSON.parse(incomplete?.result ?? run.result ?? '{}');
    return { id: run.id, scheduledAt: run.scheduled_at, status: status as 'running' | 'completed' | 'incomplete', commandId: run.command_id, activityId: run.activity_id, error: run.error ?? result.err_msg ?? result.runtime_error ?? null };
  }
  recordScheduleRun(owner: string, scheduleId: string, title: string, runId: string) {
    const latest = this.get<{id: string; schedule_id: string | null; run_ids: string | null}>(`SELECT m.id,s.schedule_id,s.run_ids FROM messages m LEFT JOIN schedule_messages s ON s.message_id=m.id WHERE m.owner=? AND NOT EXISTS(SELECT 1 FROM conversations c WHERE c.id=m.source AND c.role='assistant') ORDER BY m.sequence DESC LIMIT 1`, owner);
    if (latest?.schedule_id === scheduleId) {
      const runs = JSON.parse(latest.run_ids!) as string[];
      if (!runs.includes(runId)) this.run('UPDATE schedule_messages SET run_ids=? WHERE message_id=?', JSON.stringify([...runs, runId]), latest.id);
    } else {
      const messageId = this.insertMessage(owner, 'assistant', '', []);
      this.run('INSERT INTO schedule_messages VALUES(?,?,?,?)', messageId, scheduleId, title, JSON.stringify([runId]));
    }
  }
  messageOperationTarget(owner: string, messageId: string): MessageOperationTarget | undefined {
    const row = this.get<{ target: string }>('SELECT t.target FROM message_operation_targets t JOIN messages m ON m.id=t.message_id WHERE m.owner=? AND m.id=?', owner, messageId);
    return row ? JSON.parse(row.target) : undefined;
  }
  browserCandidates(owner: string): ConversationRow[] {
    const active = `c.owner=? AND c.role IN ('main','worker','assistant') AND c.archived=0 AND c.ba_id IS NOT NULL
      AND (c.status IN ('running','waiting_for_input') OR EXISTS(SELECT 1 FROM tasks t WHERE t.id=c.task_id AND t.status IN ('running','waiting')))`;
    // Backfill persisted tool records for active sessions once.
    const unseen = this.all<{ id: string }>(`SELECT c.id FROM conversations c WHERE ${active} AND NOT EXISTS(SELECT 1 FROM browser_eligibility e WHERE e.conversation_id=c.id)`, owner);
    if (unseen.length) this.transaction(() => {
      for (const c of unseen) {
        const used = this.all<{ data: string }>('SELECT data FROM debug WHERE conversation_id=?', c.id).some(row => hasBrowserToolUse(JSON.parse(row.data)));
        this.run('INSERT OR IGNORE INTO browser_eligibility(conversation_id,used) VALUES(?,?)', c.id, Number(used));
      }
    });
    return this.all<ConversationRow>(`SELECT c.* FROM conversations c JOIN browser_eligibility e ON e.conversation_id=c.id AND e.used=1 WHERE ${active} AND NOT EXISTS(SELECT 1 FROM browser_cards b WHERE b.conversation_id=c.id) ORDER BY c.created_at DESC`, owner);
  }
  message(owner: string, messageId: string) { return this.get<any>('SELECT * FROM messages WHERE owner=? AND id=?', owner, messageId); }
  messageText(owner: string, messageId: string): string | undefined {
    const row = this.get<{ content: string; definition: string | null; response: string | null }>('SELECT m.content,c.definition,c.response FROM messages m LEFT JOIN confirmation_cards c ON c.message_id=m.id WHERE m.owner=? AND m.id=?', owner, messageId);
    const stored = this.cards.messageCard(messageId);
    return row ? messageText({ content: row.content, askUserQuestion: this.question(owner, messageId) ?? undefined, ...(row.definition ? { confirmation: { ...JSON.parse(row.definition), response: row.response ? JSON.parse(row.response) : null } } : {}), ...(stored ? { card: { definition: stored.definition, card: stored.card } } : {}) }) : undefined;
  }
  question(owner: string, messageId: string): AskUserQuestionCard | null {
    const row = this.get<{ definition: string; tool_call_id: string; status: AskUserQuestionCard['status']; answer: string | null; mod_source: string | null }>('SELECT ms.source mod_source,q.definition,q.tool_call_id,q.status,q.answer FROM ask_user_questions q JOIN messages m ON m.id=q.message_id LEFT JOIN mod_message_sources ms ON ms.message_id=m.id WHERE m.owner=? AND m.id=?', owner, messageId);
    return row ? { ...JSON.parse(row.definition), ...(row.mod_source && row.mod_source !== 'null' ? { sourceMod: JSON.parse(row.mod_source) } : {}), toolCallId: row.tool_call_id, status: row.status, answer: row.answer ? JSON.parse(row.answer) : null } : null;
  }
  confirmation(owner: string, messageId: string): ConfirmationCard | undefined {
    const row = this.get<{ definition: string; response: string | null }>('SELECT c.definition,c.response FROM confirmation_cards c JOIN messages m ON m.id=c.message_id WHERE m.owner=? AND m.id=?', owner, messageId);
    return row ? { ...JSON.parse(row.definition), response: row.response ? JSON.parse(row.response) : null } : undefined;
  }
  insertMessage(owner: string, role: 'user' | 'assistant', content: string, attachments: Attachment[], options: { messageId?: string; source?: string; dedupe?: string; replyTo?: string; confirmation?: ConfirmationDefinition; askUserQuestion?: AskUserQuestionCard; notification?: 'message'|'decision'|'completed'; operationTarget?: MessageOperationTarget; modContext?: ContextAttachment } = {}) {
    const messageId = options.messageId ?? id();
    this.run('INSERT INTO messages(id,owner,role,content,attachments,created_at,reply_to,source,dedupe,delivery) VALUES(?,?,?,?,?,?,?,?,?,?)', messageId, owner, role, content, JSON.stringify(attachments), now(), options.replyTo ?? null, options.source ?? null, options.dedupe ?? null, role === 'user' ? 'pending' : 'sent');
    const independent = options.source ? this.conversation(options.source)?.role === 'assistant' : false;
    const modContext = options.modContext ?? (independent ? undefined : inputModContext(this.inputContexts(owner)));
    if (modContext) this.mods.recordMessageSource(owner, messageId, modContext);
    else if (options.replyTo) this.run('INSERT OR IGNORE INTO mod_message_sources(message_id,source) SELECT ?,source FROM mod_message_sources WHERE message_id=?', messageId, options.replyTo);
    if (options.operationTarget) this.run('INSERT INTO message_operation_targets(message_id,target) VALUES(?,?)', messageId, JSON.stringify(options.operationTarget));
    if (options.confirmation) this.run('INSERT INTO confirmation_cards(message_id,definition) VALUES(?,?)', messageId, JSON.stringify(options.confirmation));
    if (options.askUserQuestion) {
      if (!options.source) throw new Error('提问缺少来源会话');
      const { toolCallId, status, answer, ...definition } = options.askUserQuestion;
      this.run('INSERT INTO ask_user_questions(message_id,conversation_id,tool_call_id,definition,status,answer) VALUES(?,?,?,?,?,?)', messageId, options.source, toolCallId, JSON.stringify(definition), status, answer ? JSON.stringify(answer) : null);
    }
    this.ledger.publish(owner, messageId);
    const forwarding = effectiveForwardingMode(this.userPreferences(owner).feishuMessageSync);
    // Only owner-facing publications; bot-bound assistants already reply in place.
    if (role === 'assistant' && options.source && forwarding !== 'off'
      && (forwarding === 'all' || options.askUserQuestion || options.notification === 'decision' || options.notification === 'completed')
      && !(this.get("SELECT name FROM sqlite_master WHERE type='table' AND name='feishu_bot_bindings'") && this.get("SELECT id FROM feishu_bot_bindings WHERE owner=? AND assistant_id=? AND status<>'disconnected'", owner, options.source))) {
      const definition = options.askUserQuestion ? JSON.stringify({questions:options.askUserQuestion.questions}) : undefined;
      const rendered = questionMessage(messageId, content + (attachments.length ? `\n\n附件请在 PA 查看：${attachments.map(file=>file.name).join('、')}` : ''), definition);
      for (const [index, part] of textParts(rendered.text).entries()) {
        this.run('INSERT OR IGNORE INTO feishu_forwards(message_id,publication_id,owner,conversation_id,payload) VALUES(?,?,?,?,?)', index ? `${messageId}:part:${index}` : messageId, messageId, owner, options.source, JSON.stringify({...part,card_callback_enabled:false,...(!index && rendered.question ? {question:rendered.question} : {})}));
      }
    }
    return messageId;
  }
  command(owner: string, conversationId: string, kind: CommandRow['kind'], payload: unknown): string {
    if (!this.inTransaction) return this.transaction(() => this.command(owner, conversationId, kind, payload));
    // A whole later run may finish while PA is closed. Invalidate before enqueueing, preserving the old bytes.
    this.run('UPDATE browser_cards SET preview_status=NULL,preview_revision=preview_revision+1 WHERE conversation_id=?', conversationId);
    const commandId = id();
    const data = payload as Record<string, unknown>;
    this.ledger.track(owner, this.conversation(conversationId)!, commandId, kind, data);
    this.origins.record(owner, commandId, kind, data);
    const modContext = inputModContext(data.contextAttachments as ContextAttachment[] ?? []);
    if (modContext && typeof data.activityId === 'string') this.mods.recordActivitySource(data.activityId,modContext);
    this.run('INSERT INTO commands(id,owner,conversation_id,kind,payload,created_at) VALUES(?,?,?,?,?,?)', commandId, owner, conversationId, kind, JSON.stringify(payload), now()); return commandId;
  }
  /** Preserve the actual delegator. */
  taskRecipient(owner: string, taskId: string) {
    const source = this.get<{ id: string; role: string }>(`SELECT c.id,c.role FROM tasks t JOIN conversations c ON c.id=t.requester_conversation_id
      WHERE t.owner=? AND t.id=? AND c.owner=t.owner`, owner, taskId);
    return !source ? this.main(owner).id : source.id;
  }
  task(owner: string, taskId: string): Task | undefined {
    const r = this.get<any>('SELECT * FROM tasks WHERE owner=? AND id=?', owner, taskId);
    return r ? { requesterConversationId: r.requester_conversation_id ?? null, id: r.id, title: r.title, instruction: r.instruction, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at, error: r.error } : undefined;
  }
  tasks(owner: string): Task[] { return this.all<{ id: string }>('SELECT id FROM tasks WHERE owner=? ORDER BY updated_at DESC,created_at DESC,id DESC LIMIT 100', owner).map(t => this.task(owner, t.id)!); }
  setTask(owner: string, taskId: string, status: TaskStatus, error: string | null = null) {
    this.run('UPDATE tasks SET status=?,error=?,updated_at=? WHERE owner=? AND id=?', status, error, now(), owner, taskId); this.event(owner);
  }
  file(owner: string, fileId: string) { return this.get<Attachment>('SELECT id,name,mime,size FROM files WHERE owner=? AND id=?', owner, fileId); }
  artifacts(owner: string, limit = 40, cursor?: ArtifactCursor) {
    const rows = this.all<Artifact>(`WITH deliveries AS (
      SELECT json_extract(a.value,'$.id') AS file_id,m.created_at,m.sequence
      FROM messages m JOIN json_each(m.attachments) a WHERE m.owner=? AND m.role='assistant'
      UNION ALL
      SELECT a.value,w.updated_at,w.rowid
      FROM work_activities w JOIN json_each(w.refs,'$.fileIds') a WHERE w.owner=?
    ), published AS (
      SELECT f.id,f.name,f.mime,f.size,MAX(d.created_at) AS createdAt,MAX(d.sequence) AS sequence
      FROM deliveries d JOIN files f ON f.id=d.file_id AND f.owner=? GROUP BY f.id
    ), ranked AS (
      SELECT *,ROW_NUMBER() OVER (PARTITION BY name ORDER BY createdAt DESC,sequence DESC,id DESC) AS rank
      FROM published
    ) SELECT id,name,mime,size,createdAt,sequence FROM ranked
      WHERE rank=1 AND (createdAt<? OR (createdAt=? AND (sequence<? OR (sequence=? AND id<?))))
      ORDER BY createdAt DESC,sequence DESC,id DESC LIMIT ?`, owner, owner, owner,
    cursor?.createdAt ?? '\uffff', cursor?.createdAt ?? '\uffff', cursor?.sequence ?? Number.MAX_SAFE_INTEGER, cursor?.sequence ?? Number.MAX_SAFE_INTEGER, cursor?.id ?? '', limit + 1);
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return { items, nextCursor: rows.length > limit && last ? { createdAt: last.createdAt, sequence: last.sequence, id: last.id } : null };
  }
  async saveFile(owner: string, name: string, mime: string, bytes: Buffer, conversationId: string): Promise<Attachment> {
    const fileId = id(); const path = join(this.filesDir, fileId);
    await writeFile(path, bytes, { mode: 0o600, flag: 'wx' });
    try {
      // A reset may have removed the owning conversation during the write.
      if (this.conversation(conversationId)?.owner !== owner) throw new Error('助手已重置');
      this.run('INSERT INTO files VALUES(?,?,?,?,?)', fileId, owner, name, mime, bytes.length);
      return { id: fileId, name, mime, size: bytes.length };
    } catch (error) { await rm(path, { force: true }); throw error; }
  }
  async discardFile(owner: string, fileId: string) {
    if (!this.file(owner, fileId)) return;
    await rm(join(this.filesDir, fileId), { force: true });
    this.run('DELETE FROM files WHERE owner=? AND id=?', owner, fileId);
  }
  fileBytes(fileId: string) { return readFile(join(this.filesDir, fileId)); }
  fileStream(fileId: string) { return createReadStream(join(this.filesDir, fileId)); }
  debugMessages(owner: string, conversationId: string, messages: { identity: string; kind: string; data: unknown }[]) {
    if (!messages.length) return;
    this.transaction(() => {
      let changed = false;
      for (const message of messages) {
        const updated = this.writeDebug(owner, conversationId, message.kind, message.data, message.identity);
        changed = updated || changed;
      }
      if (changed) this.event(owner, 'debug');
    });
  }
  debug(owner: string, conversationId: string, kind: string, data: unknown, identity?: string) {
    if (this.writeDebug(owner, conversationId, kind, data, identity)) this.event(owner, 'debug');
  }
  private debugWrites = 0;
  private writeDebug(owner: string, conversationId: string, kind: string, data: unknown, identity?: string) {
    const json = JSON.stringify(data);
    if (hasBrowserToolUse(data)) this.run('INSERT INTO browser_eligibility(conversation_id,used) VALUES(?,1) ON CONFLICT(conversation_id) DO UPDATE SET used=1', conversationId);
    if (identity) {
      const previous = this.get<{ data: string }>('SELECT data FROM debug WHERE conversation_id=? AND identity=?', conversationId, identity);
      if (previous?.data === json) return false;
      this.run('INSERT INTO debug(owner,conversation_id,kind,data,created_at,identity) VALUES(?,?,?,?,?,?) ON CONFLICT(conversation_id,identity) DO UPDATE SET data=excluded.data', owner, conversationId, kind, json, now(), identity);
    } else this.run('INSERT INTO debug(owner,conversation_id,kind,data,created_at,identity) VALUES(?,?,?,?,?,?)', owner, conversationId, kind, json, now(), null);
    if (++this.debugWrites % 50 === 0) {
      this.run(`DELETE FROM debug WHERE owner=? AND conversation_id=?
        AND id<=COALESCE((SELECT id FROM debug WHERE owner=? AND conversation_id=? ORDER BY id DESC LIMIT 1 OFFSET 500), 0)`, owner, conversationId, owner, conversationId);
    }
    return true;
  }
  debugEntries(owner: string, conversationId: string, before = Number.MAX_SAFE_INTEGER): DebugEntry[] {
    return this.all<any>('SELECT * FROM debug WHERE owner=? AND conversation_id=? AND id<? ORDER BY id DESC LIMIT 100', owner, conversationId, before).reverse().map(r => ({ id: r.id, conversationId: r.conversation_id, kind: r.kind, data: JSON.parse(r.data), createdAt: r.created_at }));
  }
  snapshot(owner: string, conversationId?: string): Snapshot {
    // Read only the last useful tool intent through the conversation index, including finished tasks.
    const toolArgs = `CASE WHEN json_valid(json_extract(tool.value,'$.arguments'))
      THEN json_extract(tool.value,'$.arguments') ELSE '{}' END`;
    const scope = conversationId ? "c.id=? AND c.role IN ('main','worker','assistant')" : "c.role IN ('main','worker')";
    const conversations = this.all<ConversationRow & { last_tool_intent: string | null; active_execution_id: string | null; browser_preview_revision: number | null }>(`SELECT c.*,b.preview_revision AS browser_preview_revision,
      (SELECT execution_id FROM activity_runs r WHERE r.owner=c.owner AND r.conversation_id=c.id AND r.task_id IS NULL AND r.execution_id IS NOT NULL AND r.status IN ('pending','running','waiting_for_input') ORDER BY r.rowid DESC LIMIT 1) AS active_execution_id,
      (SELECT json_object('lastToolDescription',json_extract(${toolArgs},'$.description'),'lastToolSequence',d.id) FROM debug d, json_each(d.data,'$.tools') tool
       WHERE c.task_id IS NOT NULL AND d.owner=c.owner AND d.conversation_id=c.id AND d.kind='assistant'
         AND tool.type='object' AND json_type(${toolArgs},'$.description')='text'
         AND length(trim(json_extract(${toolArgs},'$.description')))>0
       ORDER BY d.id DESC,tool.key DESC LIMIT 1) AS last_tool_intent
      FROM conversations c LEFT JOIN browser_cards b ON b.conversation_id=c.id WHERE c.owner=? AND c.archived=0 AND ${scope} ORDER BY c.created_at`, owner, ...(conversationId ? [conversationId] : []))
      .map<Conversation>(r => {
        const intent = r.last_tool_intent ? JSON.parse(r.last_tool_intent) : {};
        return { role: r.role, id: r.id, taskId: r.task_id, title: r.title, status: r.status, error: r.error,
          ...(r.active_execution_id ? { activeExecutionId: r.active_execution_id } : {}),
          ...(r.browser_preview_revision === null ? {} : { browserPreviewRevision: r.browser_preview_revision }),
          ...intent, lastToolDescription: intent.lastToolDescription?.trim() || undefined,
          baUrl: r.ba_id ? `${this.config.baUrl}/chat/${encodeURIComponent(r.ba_id)}` : null };
      });
    return { messages: this.messages(owner, undefined, 100, conversationId), tasks: conversationId ? [] : this.tasks(owner), works: conversationId ? this.ledger.summaries(owner, 0, 100, '', conversationId) : [...this.ledger.summaries(owner), ...this.work.summaries(owner)], conversations, cursor: this.cursor(owner) };
  }
  close() { this.statements.clear(); this.db.close(); }

  pushEvent(event: InboundEvent, owner: string, source: string, verifiedPlace = false, ownerInput = false): { inserted: boolean; id: number } {
    const seen = this.get<{ id: number }>(
      'SELECT id FROM channel_events WHERE owner=? AND push_source=? AND message_id=?',
      owner, source, event.messageId);
    if (seen) return { inserted: false, id: seen.id };
    const result = this.run(`INSERT INTO channel_events
      (event_uid,delivery_id,account_id,platform,chat_id,chat_type,message_id,sender_id,content,
       origin,occurred_at_ms,observed_at_ms,event_type,mentions_me,raw,status,owner,push_source,push_dedupe,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?)`,
      `push:${JSON.stringify([owner, source, event.messageId])}`, event.deliveryId, event.accountId, event.platform, event.chatId,
      event.chatType, event.messageId, event.senderId, event.content, event.origin,
      event.occurredAtMs, event.observedAtMs, event.type, event.mentionsMe ? 1 : 0,
      JSON.stringify(storedEventRaw(event, verifiedPlace, ownerInput)), owner, source, 'push', now());
    const inserted = Number(result.changes) > 0;
    if (inserted) this.event(owner, 'channel');
    return { inserted, id: Number(result.lastInsertRowid) };
  }
  recentSourceEvents(owner: string, source: string, limit: number) {
    return this.all<any>('SELECT * FROM channel_events WHERE owner=? AND push_source=? ORDER BY id DESC LIMIT ?', owner, source, limit)
      .map(row => ({ id: row.id as number, event: this.rowToEvent(row) }));
  }
  pendingPushes(owner: string, limit = 50): { id: number; source: string; receivedAtMs: number; event: InboundEvent }[] {
    return this.all<any>(`SELECT * FROM channel_events
      WHERE owner=? AND push_source IS NOT NULL AND status='pending' AND NOT EXISTS (SELECT 1 FROM event_decisions d WHERE d.event_id=channel_events.id AND d.matched=-1 AND d.retry_at>?) ORDER BY id LIMIT ?`, owner, Date.now(), limit)
      .map(row => ({ id: row.id as number, source: row.push_source as string, receivedAtMs: Date.parse(row.created_at), event: this.rowToEvent(row) }));
  }
  pushOwners(): string[] {
    return this.all<{ owner: string }>(`SELECT DISTINCT owner FROM channel_events
      WHERE push_source IS NOT NULL AND status='pending' AND owner IS NOT NULL`).map(r => r.owner);
  }
  channelEvents(owner: string, limit = 200): ChannelEventView[] {
    return this.all<any>(`SELECT id,event_uid,platform,chat_id,chat_type,message_id,sender_id,content,
        mentions_me,status,reason,push_source,created_at,raw
      FROM channel_events WHERE owner=? ORDER BY id DESC LIMIT ?`, owner, limit)
      .map(r => {
        const raw = (typeof r.raw === 'string' ? JSON.parse(r.raw || '{}') : {}) as any;
        const sender = (raw?.sender ?? {}) as Record<string, unknown>;
        const names = storedEventReferences(raw);
        return {
          id: r.id as number, eventUid: r.event_uid as string, platform: r.platform as string,
          chatId: r.chat_id as string, chatType: r.chat_type as string,
          title: (r.push_source as string | null) ?? (typeof raw?.chat_name === 'string' ? raw.chat_name : String(r.chat_id ?? '')),
          senderId: r.sender_id as string,
          senderName: names.senderName ?? (typeof sender.name === 'string' ? sender.name : ''),
          content: r.content as string, mentionsMe: Boolean(r.mentions_me),
          pushSource: (r.push_source as string | null) ?? null, messageId: r.message_id as string,
          status: r.status as string, reason: (r.reason as string | null) ?? null,
          createdAt: r.created_at as string,
        };
      });
  }
  private rowToEvent(row: any): InboundEvent {
    const raw = typeof row.raw === 'string' ? JSON.parse(row.raw || '{}') : row.raw;
    return {
      ...storedEventReferences(raw),
      ...(Array.isArray(raw?._pa_personal_messages) ? { personalMessages: raw._pa_personal_messages } : {}),
      ...(raw?._pa_fragment ? { fragment: raw._pa_fragment } : {}),
      ...(Array.isArray(raw?.conversionErrors) ? { conversionErrors: raw.conversionErrors } : {}),
      eventUid: row.event_uid, deliveryId: row.delivery_id, accountId: row.account_id,
      platform: row.platform, chatId: row.chat_id, chatType: row.chat_type, messageId: row.message_id,
      senderId: row.sender_id, content: row.content, origin: row.origin,
      occurredAtMs: row.occurred_at_ms, observedAtMs: row.observed_at_ms, type: row.event_type,
      mentionsMe: Boolean(row.mentions_me),
      raw,
    };
  }

  createPushToken(owner: string, label = ''): { id: string; token: string; label: string; createdAt: string } {
    const tokenId = id();
    const token = randomBytes(32).toString('base64url');
    const createdAt = now();
    this.run('INSERT INTO push_tokens(id,owner,token_hash,token_secret,label,enabled,created_at) VALUES(?,?,?,?,?,1,?)',
      tokenId, owner, hash(token), this.encrypt(token), label.slice(0, 60), createdAt);
    // Tells an open settings page to reload its list, whichever path created
    // the address: the settings mutation or the assistant's tool.
    this.event(owner, 'push');
    return { id: tokenId, token, label, createdAt };
  }
  /** Every user gets one usable address when first signing in, so a webhook can
   * be wired up before anyone opens the settings page.
   *
   * This runs on every successful login, so it must be idempotent across later
   * logins, not just within one: `push_default_grants` records that a user has
   * been through this once, and after that the answer is always no. Only the
   * grant decides. The tokens cannot stand in for it, because a user who deleted
   * their only address has none left and would look new every time they sign in;
   * an existing address likewise keeps the list as it is. Deleting the grant
   * would make the next login mint a new default, which is the escape hatch if
   * this ever needs redoing. */
  ensureDefaultPushToken(owner: string) {
    this.transaction(() => {
      if (this.get('SELECT owner FROM push_default_grants WHERE owner=?', owner)) return;
      // A user who already has an address is not new either, even if they were
      // created before this table existed. Record them without adding one, so
      // deleting that address later still does not bring a default back.
      if (!this.get('SELECT id FROM push_tokens WHERE owner=? LIMIT 1', owner)) this.createPushToken(owner, DEFAULT_PUSH_LABEL);
      const at = now();
      this.run('INSERT INTO push_default_grants VALUES(?,?,?)', owner, at, at);
    });
  }
  rotatePushToken(owner: string, tokenId: string): { token: string } | undefined {
    const token = randomBytes(32).toString('base64url');
    const result = this.run('UPDATE push_tokens SET token_hash=?,token_secret=? WHERE id=? AND owner=? AND NOT EXISTS(SELECT 1 FROM managed_push_tokens m WHERE m.owner=push_tokens.owner AND m.token_id=push_tokens.id)',
      hash(token), this.encrypt(token), tokenId, owner);
    return Number(result.changes) ? { token } : undefined;
  }
  enablePushToken(owner: string, tokenId: string, enabled: boolean): boolean {
    return Number(this.run('UPDATE push_tokens SET enabled=? WHERE id=? AND owner=? AND NOT EXISTS(SELECT 1 FROM managed_push_tokens m WHERE m.owner=push_tokens.owner AND m.token_id=push_tokens.id)', enabled ? 1 : 0, tokenId, owner).changes) > 0;
  }
  deletePushToken(owner: string, tokenId: string): boolean {
    return Number(this.run('DELETE FROM push_tokens WHERE id=? AND owner=? AND NOT EXISTS(SELECT 1 FROM managed_push_tokens m WHERE m.owner=push_tokens.owner AND m.token_id=push_tokens.id)', tokenId, owner).changes) > 0;
  }
  managedPushToken(owner: string, tokenId: string): { connection_id: string; bound: number; connector_name: string; platform: string } | undefined {
    return this.get<{connection_id:string;bound:number;connector_name:string;platform:string}>('SELECT connection_id,bound,connector_name,platform FROM managed_push_tokens WHERE owner=? AND token_id=?',owner,tokenId);
  }
  ensureManagedPushToken(owner: string, connectionId: string, connectorName: string, platform: string) {
    if (!connectionId) throw new Error('请先关联当前连接');
    return this.transaction(() => {
      const row=this.get<{id:string;token_secret:string;label:string;created_at:string;connector_name:string;platform:string}>('SELECT p.id,p.token_secret,p.label,p.created_at,m.connector_name,m.platform FROM managed_push_tokens m JOIN push_tokens p ON p.owner=m.owner AND p.id=m.token_id WHERE m.owner=? AND m.connection_id=?',owner,connectionId);
      if (row && (row.connector_name !== connectorName || row.platform !== platform)) throw new Error('连接绑定身份不一致，请刷新后重试');
      const existing = row ? {id:row.id,token:row.token_secret ? this.decrypt(row.token_secret) : '',label:row.label,createdAt:row.created_at} : undefined;
      if (existing) {
        if (!existing.token) throw new Error('连接专用地址暂不可用，请检查凭据存储');
        return existing;
      }
      const created = this.createPushToken(owner,'连接器消息');
      this.run('INSERT INTO managed_push_tokens(owner,connection_id,token_id,connector_name,platform) VALUES(?,?,?,?,?)',owner,connectionId,created.id,connectorName,platform);
      return created;
    });
  }
  markManagedPushBound(owner: string, connectionId: string, tokenId: string) {
    this.run('UPDATE managed_push_tokens SET bound=1 WHERE owner=? AND connection_id=? AND token_id=?',owner,connectionId,tokenId);
    this.event(owner,'push');
  }
  deleteManagedPushToken(owner: string, connectionId: string): boolean {
    const changed = Number(this.run('DELETE FROM push_tokens WHERE owner=? AND id IN (SELECT token_id FROM managed_push_tokens WHERE owner=? AND connection_id=?)',owner,owner,connectionId).changes)>0;
    if (changed) this.event(owner,'push');
    return changed;
  }
  pushTokens(owner: string): { id: string; label: string; enabled: boolean; createdAt: string; lastUsedAt: string | null; token: string; managed: boolean; source: 'user'|'connector'; connector_name?: string; platform?: string; connection_id?: string; bound?: boolean }[] {
    return this.all<any>('SELECT p.id,p.label,p.enabled,p.created_at,p.last_used_at,p.token_secret,m.connection_id,m.bound,m.connector_name,m.platform FROM push_tokens p LEFT JOIN managed_push_tokens m ON m.owner=p.owner AND m.token_id=p.id WHERE p.owner=? ORDER BY p.created_at DESC', owner)
      .map(r => ({
        id: r.id as string, label: r.label as string, enabled: Boolean(r.enabled),
        createdAt: r.created_at as string, lastUsedAt: (r.last_used_at as string | null) ?? null,
        token: r.token_secret ? this.decrypt(r.token_secret as string) : '',
        managed: Boolean(r.connection_id), source: r.connection_id ? 'connector' as const : 'user' as const,
        ...(r.connection_id ? {connector_name:r.connector_name as string,platform:r.platform as string,connection_id:r.connection_id as string,bound:Boolean(r.bound)} : {}),
      }));
  }
  pushTokenOwner(token: string): { id: string; owner: string } | undefined {
    return this.get<{ id: string; owner: string }>(
      'SELECT id,owner FROM push_tokens WHERE token_hash=? AND enabled=1', hash(token));
  }
  touchPushToken(tokenId: string) { this.run('UPDATE push_tokens SET last_used_at=? WHERE id=?', now(), tokenId); }

  workbenchLinks(owner: string): WorkbenchLink[] {
    return this.all<WorkbenchLinkRow>('SELECT * FROM workbench_links WHERE owner=? ORDER BY updated_at DESC', owner)
      .map(row => ({
        workbenchId: row.workbench_id, name: row.name, hookUrl: row.hook_url,
        itemsUrl: row.items_url, viewUrl: row.view_url,
        ruleId: row.rule_id, createdAt: row.created_at, updatedAt: row.updated_at,
      }));
  }
  workbenchLink(owner: string, workbenchId: string): WorkbenchLink | undefined {
    return this.workbenchLinks(owner).find(item => item.workbenchId === workbenchId);
  }
  saveWorkbenchLink(owner: string, link: Omit<WorkbenchLink, 'ruleId' | 'createdAt' | 'updatedAt'>): WorkbenchLink {
    const at = now();
    this.run(`INSERT INTO workbench_links(owner,workbench_id,name,hook_url,items_url,view_url,rule_id,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(owner,workbench_id) DO UPDATE SET name=excluded.name, hook_url=excluded.hook_url,
        items_url=excluded.items_url, view_url=excluded.view_url, rule_id=excluded.rule_id, updated_at=excluded.updated_at`,
      owner, link.workbenchId, link.name, link.hookUrl, link.itemsUrl, link.viewUrl, null, at, at);
    return this.workbenchLink(owner, link.workbenchId)!;
  }
  deleteWorkbenchLink(owner: string, workbenchId: string): WorkbenchLink | undefined {
    const link = this.workbenchLink(owner, workbenchId);
    if (!link) return undefined;
    this.run('DELETE FROM workbench_links WHERE owner=? AND workbench_id=?', owner, workbenchId);
    return link;
  }

  addRule(owner: string, text: string, source?: string): Rule {
    const rule: Rule = { id: id(), owner, text: text.trim(), source: source ?? null, createdAt: now(), updatedAt: now() };
    checkRulesSize([...this.rules(owner), rule]);
    this.run('INSERT INTO rules(id,owner,text,source,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      rule.id, rule.owner, rule.text, rule.source, rule.createdAt, rule.updatedAt);
    this.event(owner, 'rules');
    return rule;
  }
  rules(owner: string): Rule[] {
    return this.all<any>(`SELECT id,owner,text,source,created_at,updated_at FROM rules
      WHERE owner=? AND NOT EXISTS (SELECT 1 FROM workbench_links w WHERE w.owner=rules.owner AND w.rule_id=rules.id)
      ORDER BY created_at`, owner)
      .map(r => ({ id: r.id as string, owner: r.owner as string, text: r.text as string, source: r.source as string | null,
        createdAt: r.created_at as string, updatedAt: r.updated_at as string }));
  }
  updateRule(owner: string, ruleId: string, text: string, source?: string): Rule | undefined {
    const rules = this.rules(owner);
    if (!rules.some(rule => rule.id === ruleId)) return undefined;
    checkRulesSize(rules.map(rule => rule.id === ruleId ? { ...rule, text: text.trim(), source: source ?? rule.source } : rule));
    const changed = this.run('UPDATE rules SET text=?,source=coalesce(?,source),updated_at=? WHERE id=? AND owner=?',
      text.trim(), source ?? null, now(), ruleId, owner);
    if (!Number(changed.changes)) return undefined;
    this.event(owner, 'rules');
    return this.rules(owner).find(rule => rule.id === ruleId);
  }
  deleteRule(owner: string, ruleId: string): boolean {
    const removed = Number(this.run('DELETE FROM rules WHERE id=? AND owner=?', ruleId, owner).changes) > 0;
    if (removed) this.event(owner, 'rules');
    return removed;
  }
  rulesRevision(owner: string): number {
    return this.get<{ revision: number }>("SELECT coalesce(max(sequence),0) revision FROM events WHERE owner=? AND kind='rules'", owner)!.revision;
  }
  rulesMarkdown(owner: string): string {
    return renderRules(this.rules(owner));
  }
}
