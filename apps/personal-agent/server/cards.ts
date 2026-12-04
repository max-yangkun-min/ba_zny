import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_CARDS, DEFAULT_INSTALLED, cardDataSchema, cardDefinition, extractBlockFormFields, type CardBlock, type CardCategory, type CardDefinition, type CardLayout, type CardType, type MessageCard } from '../shared/cards.js';
import { extractTemplateFormFields } from '../shared/card-template.js';
import { CARD_ARCHIVE_DATA_FILE, CARD_ARCHIVE_TEMPLATE_FILE, packCardArchive, unpackCardArchive } from './card-archive.js';
import type { Store } from './store.js';

const SHIPPED_MARKET_DIR = (() => {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [resolve(here, '../cards/market'), resolve(here, '../../cards/market')];
  return candidates.find(dir => existsSync(dir)) ?? candidates[0];
})();

export class CardError extends Error {
  constructor(readonly code: 'BAD_REQUEST' | 'NOT_FOUND' | 'FORBIDDEN', message: string) { super(message); }
}

/**
 * A published snapshot is read leniently: an older definition that no longer
 * satisfies the current schema must still render, never disappear from history.
 */
export function readCard(definition: string, data: string, response: string | null, typeId: string | null) {
  const parsed = cardDefinition.safeParse(JSON.parse(definition));
  const value = parsed.success ? parsed.data : JSON.parse(definition) as CardDefinition;
  return {
    definition: value,
    card: {
      typeId, name: value.name, layout: value.layout, actions: value.actions ?? [],
      ...(value.template ? { template: value.template } : {}),
      data: JSON.parse(data), response: response ? JSON.parse(response) : null,
    },
  };
}

type Row = { id: string; builtin: string | null; revision: number; definition: string; enabled: number; archived: number };

const project = (row: Row): CardType => ({
  id: row.id,
  builtin: row.builtin,
  revision: row.revision,
  definition: cardDefinition.parse(JSON.parse(row.definition)),
  enabled: !!row.enabled,
  archived: !!row.archived,
});

/**
 * Card definitions are product configuration, not message content: a user owns
 * their set, keeps one stable identity per card while revisions accumulate,
 * and every published message keeps the definition it was rendered with.
 */
export class CardStore {
  constructor(private store: Store) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS card_types(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        builtin TEXT, revision INTEGER NOT NULL, definition TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, archived INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(owner, builtin));
      CREATE TABLE IF NOT EXISTS card_type_versions(
        card_type_id TEXT NOT NULL REFERENCES card_types(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL, definition TEXT NOT NULL, PRIMARY KEY(card_type_id, revision));
      CREATE TABLE IF NOT EXISTS message_cards(
        message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        card_type_id TEXT, revision INTEGER NOT NULL,
        definition TEXT NOT NULL, data TEXT NOT NULL, response TEXT);
    `);
    this.ensureMarketFiles();
  }

  /** Market cards live in their own directory under <data>/cards/market/<key>/card.json. */
  marketFilePath(key: string) {
    return join(this.store.directory, 'cards', 'market', key, CARD_ARCHIVE_DATA_FILE);
  }

  /** User cards live under <data>/cards/users/<owner>/<cardId>/card.json (never storing meta.json). */
  userCardDir(owner: string, cardId: string) {
    return join(this.store.directory, 'cards', 'users', owner, cardId);
  }

  userCardFilePath(owner: string, cardId: string) {
    return join(this.userCardDir(owner, cardId), CARD_ARCHIVE_DATA_FILE);
  }

  /** Load market card definition (including sample and template.html) directly from cards/market/<key>/ when present. */
  private marketDefinition(builtin: (typeof BUILTIN_CARDS)[number]): CardDefinition {
    const dir = join(SHIPPED_MARKET_DIR, builtin.key);
    const shippedPath = join(dir, CARD_ARCHIVE_DATA_FILE);
    if (existsSync(shippedPath)) {
      try {
        const raw = JSON.parse(readFileSync(shippedPath, 'utf8')) as Record<string, unknown>;
        const { key: _k, category: _c, ...rest } = raw;
        const tplPath = join(dir, CARD_ARCHIVE_TEMPLATE_FILE);
        if (existsSync(tplPath)) rest.template = readFileSync(tplPath, 'utf8').trim();
        const parsed = cardDefinition.safeParse(rest);
        if (parsed.success) return parsed.data;
      } catch {
        // Fall back to bundled definition if file cannot be parsed.
      }
    }
    return builtin.definition;
  }

  private ensureMarketFiles() {
    for (const builtin of BUILTIN_CARDS) {
      const def = this.marketDefinition(builtin);
      const dir = join(this.store.directory, 'cards', 'market', builtin.key);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const { template, ...jsonDef } = def;
      writeFileSync(join(dir, CARD_ARCHIVE_DATA_FILE), `${JSON.stringify(jsonDef, null, 2)}\n`, { mode: 0o600 });
      const tplPath = join(dir, CARD_ARCHIVE_TEMPLATE_FILE);
      if (template) writeFileSync(tplPath, `${template.trim()}\n`, { mode: 0o600 });
      else rmSync(tplPath, { force: true });
    }
  }

  private writeUserCardFile(owner: string, cardId: string, definition: CardDefinition) {
    const dir = this.userCardDir(owner, cardId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { template, ...jsonDef } = definition;
    writeFileSync(join(dir, CARD_ARCHIVE_DATA_FILE), `${JSON.stringify(jsonDef, null, 2)}\n`, { mode: 0o600 });
    const tplPath = join(dir, CARD_ARCHIVE_TEMPLATE_FILE);
    if (template) writeFileSync(tplPath, `${template.trim()}\n`, { mode: 0o600 });
    else rmSync(tplPath, { force: true });
  }

  private removeUserCardFile(owner: string, cardId: string) {
    rmSync(this.userCardDir(owner, cardId), { recursive: true, force: true });
  }

  private readCardRow(owner: string, row: Row): CardType {
    const dir = this.userCardDir(owner, row.id);
    const filePath = join(dir, CARD_ARCHIVE_DATA_FILE);
    if (existsSync(filePath)) {
      try {
        const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
        const tplPath = join(dir, CARD_ARCHIVE_TEMPLATE_FILE);
        if (existsSync(tplPath)) raw.template = readFileSync(tplPath, 'utf8').trim();
        const parsed = cardDefinition.parse(raw);
        return { id: row.id, builtin: row.builtin, revision: row.revision, definition: parsed, enabled: !!row.enabled, archived: !!row.archived };
      } catch {
        // Fall back to index copy if disk file is corrupted.
      }
    }
    const card = project(row);
    this.writeUserCardFile(owner, row.id, card.definition);
    return card;
  }

  /**
   * Built-in cards are created on first read instead of at account creation, so
   * a reset restores their defaults and older accounts pick them up without a
   * migration that touches every row. Only the default set is installed; the
   * rest wait in the market, and an uninstalled card stays archived rather than
   * being created again.
   */
  private ensureBuiltins(owner: string) {
    const now = new Date().toISOString();
    for (const builtin of BUILTIN_CARDS) {
      if (!(DEFAULT_INSTALLED as readonly string[]).includes(builtin.key)) continue;
      const def = this.marketDefinition(builtin);
      const definition = JSON.stringify(def);
      const existing = this.store.get<{ id: string }>('SELECT id FROM card_types WHERE owner=? AND builtin=?', owner, builtin.key);
      if (existing) continue;
      const id = randomUUID();
      this.store.run('INSERT INTO card_types(id,owner,builtin,revision,definition,enabled,archived,created_at,updated_at) VALUES(?,?,?,1,?,1,0,?,?)', id, owner, builtin.key, definition, now, now);
      this.store.run('INSERT INTO card_type_versions(card_type_id,revision,definition) VALUES(?,1,?)', id, definition);
      this.writeUserCardFile(owner, id, def);
    }
  }

  /**
   * The market lists every built-in card with the user's own install state.
   * Uninstalled ones are still rows so the state survives and a reinstall keeps
   * the card id that older messages point at.
   */
  market(owner: string): { key: string; category: CardCategory; definition: CardDefinition; id: string | null; installed: boolean; enabled: boolean }[] {
    this.ensureBuiltins(owner);
    const rows = this.store.all<Row>('SELECT * FROM card_types WHERE owner=? AND builtin IS NOT NULL', owner);
    const byKey = new Map(rows.map(row => [row.builtin!, row]));
    return BUILTIN_CARDS.map(builtin => {
      const row = byKey.get(builtin.key);
      const def = this.marketDefinition(builtin);
      // The shipped card.json is what the market shows; the row only carries state.
      return { key: builtin.key, category: builtin.category, definition: def,
        id: row?.id ?? null, installed: !!row && !row.archived, enabled: !!row && !row.archived && !!row.enabled };
    });
  }

  /** Installing restores the shipped definition so a reset default cannot drift. */
  install(owner: string, key: string): CardType {
    this.ensureBuiltins(owner);
    const builtin = BUILTIN_CARDS.find(item => item.key === key);
    if (!builtin) throw new CardError('NOT_FOUND', '市场里没有这张卡片');
    const now = new Date().toISOString();
    const def = this.marketDefinition(builtin);
    const definition = JSON.stringify(def);
    const existing = this.store.get<Row>('SELECT * FROM card_types WHERE owner=? AND builtin=?', owner, key);
    if (!existing) {
      const id = randomUUID();
      this.store.run('INSERT INTO card_types(id,owner,builtin,revision,definition,enabled,archived,created_at,updated_at) VALUES(?,?,?,1,?,1,0,?,?)', id, owner, key, definition, now, now);
      this.store.run('INSERT INTO card_type_versions(card_type_id,revision,definition) VALUES(?,1,?)', id, definition);
      this.writeUserCardFile(owner, id, def);
      return this.get(owner, id);
    }
    this.store.run('UPDATE card_types SET archived=0,enabled=1,definition=?,updated_at=? WHERE id=?', definition, now, existing.id);
    this.writeUserCardFile(owner, existing.id, def);
    return this.get(owner, existing.id);
  }

  /** Uninstalling keeps the row and its published messages; only the list hides it. */
  uninstall(owner: string, key: string) {
    const existing = this.store.get<Row>('SELECT * FROM card_types WHERE owner=? AND builtin=?', owner, key);
    if (!existing) throw new CardError('NOT_FOUND', '这张卡片还没有安装');
    this.store.run('UPDATE card_types SET archived=1,updated_at=? WHERE id=?', new Date().toISOString(), existing.id);
    return this.get(owner, existing.id);
  }

  list(owner: string): CardType[] {
    this.ensureBuiltins(owner);
    return this.store.all<Row>('SELECT * FROM card_types WHERE owner=? AND archived=0 ORDER BY builtin IS NULL, rowid', owner).map(row => this.readCardRow(owner, row));
  }

  get(owner: string, id: string): CardType {
    const row = this.store.get<Row>('SELECT * FROM card_types WHERE owner=? AND id=?', owner, id);
    if (!row) throw new CardError('NOT_FOUND', '卡片不存在或无权访问');
    return this.readCardRow(owner, row);
  }

  /** Resolve a published card by identity or by the name the model wrote. */
  /**
   * Resolve a published card by identity, by the name the model wrote, or by the
   * built-in key. Models reach for the key they saw in the catalog, and turning
   * that away would only make them guess again.
   */
  find(owner: string, type: string): CardType | undefined {
    const wanted = type.trim();
    return this.list(owner).find(card => card.id === wanted || card.definition.name === wanted || card.builtin === wanted);
  }

  save(owner: string, id: string | undefined, value: unknown) {
    const definition = cardDefinition.parse(value);
    const json = JSON.stringify(definition);
    const now = new Date().toISOString();
    if (!id) {
      const cardId = randomUUID();
      this.store.transaction(() => {
        this.store.run('INSERT INTO card_types(id,owner,builtin,revision,definition,enabled,archived,created_at,updated_at) VALUES(?,?,NULL,1,?,1,0,?,?)', cardId, owner, json, now, now);
        this.store.run('INSERT INTO card_type_versions(card_type_id,revision,definition) VALUES(?,1,?)', cardId, json);
      });
      this.writeUserCardFile(owner, cardId, definition);
      return this.get(owner, cardId);
    }
    const current = this.get(owner, id);
    if (current.builtin) throw new CardError('FORBIDDEN', '内置卡片不能改定义，请新建一个自己的卡片');
    if (JSON.stringify(current.definition) === json) return current;
    this.store.transaction(() => {
      this.store.run('UPDATE card_types SET revision=revision+1,definition=?,updated_at=? WHERE id=?', json, now, id);
      this.store.run('INSERT INTO card_type_versions(card_type_id,revision,definition) VALUES(?,?,?)', id, current.revision + 1, json);
    });
    this.writeUserCardFile(owner, id, definition);
    return this.get(owner, id);
  }

  /**
   * The sample is debug data, not behaviour: it may be changed on a built-in
   * card and does not create a new version, because nothing the assistant sees
   * changes. Keeping it out of the version history avoids fake revisions.
   */
  saveSample(owner: string, id: string, definition: CardDefinition) {
    const current = this.get(owner, id);
    const parsed = cardDefinition.parse({ ...current.definition, sample: definition.sample });
    this.store.run('UPDATE card_types SET definition=?,updated_at=? WHERE id=?', JSON.stringify(parsed), new Date().toISOString(), id);
    this.writeUserCardFile(owner, id, parsed);
    return this.get(owner, id);
  }

  setEnabled(owner: string, id: string, enabled: boolean) {
    this.get(owner, id);
    this.store.run('UPDATE card_types SET enabled=?,updated_at=? WHERE id=?', Number(enabled), new Date().toISOString(), id);
    return this.get(owner, id);
  }

  remove(owner: string, id: string) {
    const card = this.get(owner, id);
    if (card.builtin) throw new CardError('FORBIDDEN', '内置卡片不能删除，只能停用');
    // Published messages keep their own definition snapshot, so removal never
    // rewrites history.
    this.store.run('DELETE FROM card_types WHERE id=?', id);
    this.removeUserCardFile(owner, id);
  }

  /** Export a user or installed card as a zip archive with system-managed meta.json. */
  exportZip(owner: string, id: string): { filename: string; data: Buffer } {
    const card = this.get(owner, id);
    const data = packCardArchive(card.definition, card.builtin ? 'market' : 'user');
    const safeName = card.definition.name.replace(/[/\\:*?"<>|]/g, '_').trim() || 'card';
    return { filename: `${safeName}.zip`, data };
  }

  /**
   * Import a card from a zip archive. A valid meta.json is required; after
   * validation only card.json is persisted under the user's card directory.
   */
  importZip(owner: string, buffer: Buffer): CardType {
    let unpacked: ReturnType<typeof unpackCardArchive>;
    try {
      unpacked = unpackCardArchive(buffer);
    } catch (error) {
      throw new CardError('BAD_REQUEST', error instanceof Error ? error.message : '导入失败：无效的卡片压缩包');
    }
    return this.save(owner, undefined, unpacked.definition);
  }

  /**
   * Validate a publication against the card as it exists right now. Returns the
   * stored snapshot plus the enabled record; callers fall back to text when the
   * card is missing, disabled or does not fit the data.
   */
  prepare(owner: string, type: string, data: unknown):
    | { ok: true; cardType: CardType; definition: CardDefinition; data: unknown }
    | { ok: false; reason: string } {
    const cardType = this.find(owner, type);
    if (!cardType) return { ok: false, reason: `卡片「${type}」不存在，请用 card_list 查看可用卡片` };
    if (!cardType.enabled) return { ok: false, reason: `卡片「${cardType.definition.name}」已停用` };
    const parsed = cardDataSchema(cardType.definition.layout).safeParse(data);
    if (!parsed.success) {
      const issues = parsed.error.issues.map(issue => `${issue.path.join('.') || '数据'} ${issue.message}`).join('；');
      // Name the shape the card actually takes, so the model can fix it in one retry.
      return { ok: false, reason: `卡片数据不符合「${cardType.definition.name}」的字段要求：${issues}。请用 card_list 返回的 dataShape 重填，不要自创字段` };
    }
    if (JSON.stringify(parsed.data).length > 8000) return { ok: false, reason: '卡片数据过大' };
    const missing = this.resolveFiles(owner, parsed.data, cardType.definition.layout);
    if (missing) return { ok: false, reason: missing };
    return { ok: true, cardType, definition: cardType.definition, data: parsed.data };
  }

  /**
   * Attachments are named by file id, never by URL or workspace path, so the
   * server checks ownership and writes the metadata into the snapshot. A card
   * in history keeps its file name even after the attachment is out of sight.
   */
  private resolveFiles(owner: string, data: any, layout: CardLayout): string | undefined {
    const items: { file?: { id: string } }[] =
      layout === 'decision' ? data.items
      : layout === 'timeline' ? data.entries
      : layout === 'brief' ? [data]
      : [];
    for (const [index, item] of items.entries()) {
      if (!item.file) continue;
      const stored = this.store.file(owner, item.file.id);
      if (!stored) return `第 ${index + 1} 条的附件不存在或不属于当前用户；请先用附件方式把文件发出来，再引用它的文件 id`;
      item.file = stored;
    }
    return undefined;
  }

  publish(messageId: string, prepared: { cardType: CardType; definition: CardDefinition; data: unknown }) {
    this.store.run('INSERT INTO message_cards(message_id,card_type_id,revision,definition,data) VALUES(?,?,?,?,?)',
      messageId, prepared.cardType.id, prepared.cardType.revision, JSON.stringify(prepared.definition), JSON.stringify(prepared.data));
  }

  messageCard(messageId: string): { card: MessageCard; definition: CardDefinition } | undefined {
    const row = this.store.get<{ revision: number; definition: string; data: string; response: string | null; card_type_id: string | null }>(
      'SELECT revision,definition,data,response,card_type_id FROM message_cards WHERE message_id=?', messageId);
    if (!row) return undefined;
    return readCard(row.definition, row.data, row.response, row.card_type_id);
  }

  /**
   * Record the answer and report the text to send; the caller writes the input
   * in the same transaction. A collect card carries the user's own values, which
   * are checked against the fields the card declared before becoming one normal
   * chat message back to the assistant.
   */
  claim(owner: string, messageId: string, actionId: string, values?: Record<string, string> | null) {
    const stored = this.messageCard(messageId);
    if (!stored) throw new CardError('NOT_FOUND', '卡片不存在或已失效');
    if (stored.card.response) throw new CardError('BAD_REQUEST', '这张卡片已经回复过了');
    if (stored.card.layout === 'collect') {
      const fieldText = collectText(stored.card.data, values);
      if (!fieldText.ok) throw new CardError('BAD_REQUEST', fieldText.reason);
      const response = { actionId: 'submit', label: '已提交填写内容', messageId, answersAt: new Date().toISOString(), values: fieldText.values };
      const changed = Number(this.store.run('UPDATE message_cards SET response=? WHERE message_id=? AND response IS NULL', JSON.stringify(response), messageId).changes);
      if (!changed) throw new CardError('BAD_REQUEST', '这张卡片已经回复过了');
      return { action: { id: 'submit', label: response.label, text: fieldText.text }, response };
    }
    if (stored.card.template && actionId === 'submit') {
      const fields = extractTemplateFormFields(stored.card.template);
      if (fields.length) {
        const fieldText = collectText({ fields: fields.map(({ key, label, required }) => ({ key, label, ...(required !== undefined ? { required } : {}) })) }, values);
        if (!fieldText.ok) throw new CardError('BAD_REQUEST', fieldText.reason);
        const response = { actionId: 'submit', label: '已提交填写内容', messageId, answersAt: new Date().toISOString(), values: fieldText.values };
        const changed = Number(this.store.run('UPDATE message_cards SET response=? WHERE message_id=? AND response IS NULL', JSON.stringify(response), messageId).changes);
        if (!changed) throw new CardError('BAD_REQUEST', '这张卡片已经回复过了');
        return { action: { id: 'submit', label: response.label, text: fieldText.text }, response };
      }
    }
    if (stored.card.layout === 'blocks' && actionId === 'submit') {
      const blocks = (stored.card.data as { blocks?: CardBlock[] })?.blocks ?? [];
      const fields = extractBlockFormFields(blocks);
      const fieldText = collectText({ fields: fields.map(({ key, label, required }) => ({ key, label, ...(required !== undefined ? { required } : {}) })) }, values);
      if (!fieldText.ok) throw new CardError('BAD_REQUEST', fieldText.reason);
      const label = (stored.card.data as { submitLabel?: string })?.submitLabel || '已提交填写内容';
      const response = { actionId: 'submit', label, messageId, answersAt: new Date().toISOString(), values: fieldText.values };
      const changed = Number(this.store.run('UPDATE message_cards SET response=? WHERE message_id=? AND response IS NULL', JSON.stringify(response), messageId).changes);
      if (!changed) throw new CardError('BAD_REQUEST', '这张卡片已经回复过了');
      return { action: { id: 'submit', label, text: fieldText.text }, response };
    }
    const action = stored.card.actions.find(item => item.id === actionId);
    if (!action) throw new CardError('BAD_REQUEST', '卡片上没有这个按钮');
    if (!action.text.trim()) throw new CardError('BAD_REQUEST', '这个按钮没有可发送的内容');
    const response = { actionId, label: action.label, messageId, answersAt: new Date().toISOString() };
    const changed = Number(this.store.run('UPDATE message_cards SET response=? WHERE message_id=? AND response IS NULL', JSON.stringify(response), messageId).changes);
    // Two clicks can race; only the one that moved the row may send an input.
    if (!changed) throw new CardError('BAD_REQUEST', '这张卡片已经回复过了');
    return { action, response };
  }
}

/**
 * Turn what the user typed into the message the assistant receives. Unknown keys
 * are dropped and required fields are enforced here, so the browser can never
 * write arbitrary text into the conversation on the card's behalf.
 */
export function collectText(data: unknown, values: Record<string, string> | null | undefined):
  | { ok: true; values: Record<string, string>; text: string }
  | { ok: false; reason: string } {
  const parsed = cardDataSchema('collect').safeParse(data) as { success: boolean; data?: { intro?: string; fields: { key: string; label: string; required?: boolean }[] } };
  if (!parsed.success || !parsed.data) return { ok: false, reason: '卡片数据已失效' };
  const answers: Record<string, string> = {};
  const lines: string[] = [];
  for (const field of parsed.data.fields) {
    const value = (values?.[field.key] ?? '').trim();
    if (!value && field.required) return { ok: false, reason: `请填写「${field.label}」` };
    if (!value) continue;
    answers[field.key] = value;
    lines.push(`${field.label}：${value}`);
  }
  if (!lines.length) return { ok: false, reason: '请至少填写一项' };
  return { ok: true, values: answers, text: lines.join('\n') };
}
