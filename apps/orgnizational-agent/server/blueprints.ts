import type { DatabaseSync } from 'node:sqlite';
import { deriveConfirmations, validateBlueprint, type Blueprint } from '../shared/blueprint.js';
import { WORKBENCH_CATALOG } from '../shared/workbenches.js';
import type { BlueprintSummary } from '../shared/summary.js';
import type { Member } from './store.js';

interface Row {
  id: string;
  name: string;
  position: string;
  version: number;
  status: string;
  members: number;
  autonomy: number;
  summary: string;
  visibility: 'private' | 'team' | 'organization';
  dirty: number;
  definition: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

/**
 * 工作台蓝图的持久化。
 *
 * 一条记录就是一个工作台，`definition` 是 BLUEPRINT.md 里的完整结构；
 * 版本只在发布时递增，列表和修改都读同一行。草稿与已发布版本的分离、
 * 以及按结构驱动运行态，放到下一步。
 */
export class BlueprintRepo {
  constructor(private readonly db: DatabaseSync, private readonly onChange?: () => void, private readonly beforeDelete?: () => void) {}

  init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workbench_members(
        workbench_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        role TEXT NOT NULL,
        added_by TEXT NOT NULL,
        added_at TEXT NOT NULL,
        PRIMARY KEY(workbench_id, member_id)
      );
      CREATE INDEX IF NOT EXISTS workbench_members_member ON workbench_members(member_id);
      CREATE TABLE IF NOT EXISTS app_meta(
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blueprints(
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        position TEXT NOT NULL,
        version INTEGER NOT NULL,
        status TEXT NOT NULL,
        members INTEGER NOT NULL DEFAULT 0,
        autonomy INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL DEFAULT '',
        visibility TEXT NOT NULL DEFAULT 'organization',
        dirty INTEGER NOT NULL DEFAULT 0,
        definition TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const columns = this.db.prepare('PRAGMA table_info(blueprints)').all() as unknown as { name: string }[];
    if (!columns.some(column => column.name === 'visibility')) {
      this.db.exec("ALTER TABLE blueprints ADD COLUMN visibility TEXT NOT NULL DEFAULT 'organization'");
    }
    if (!columns.some(column => column.name === 'dirty')) {
      this.db.exec('ALTER TABLE blueprints ADD COLUMN dirty INTEGER NOT NULL DEFAULT 0');
    }
    // 成员数只能来自实际下发关系；种子里的人数是演示值，不再保留。
    this.db.exec(`
      UPDATE blueprints SET members = (
        SELECT count(*) FROM workbench_members WHERE workbench_id = blueprints.id
      );
    `);

    // 目录只种一次。用户删除某个工作台后，不能因为重启又补回来。
    const seeded = this.db.prepare("SELECT value FROM app_meta WHERE key='catalog_seeded'").get();
    if (!seeded) {
      const count = this.db.prepare('SELECT count(*) AS n FROM blueprints').get() as { n: number };
      if (count.n === 0) {
        for (const seed of WORKBENCH_CATALOG) {
          this.insert(seed.blueprint, { members: seed.members, autonomy: seed.autonomy, summary: seed.summary });
        }
      }
      this.db.prepare("INSERT INTO app_meta(key,value) VALUES('catalog_seeded','1')").run();
    }

    // 旧草稿可能只有 blueprint.assignees（AI 写入），补进实际下发关系；
    // 更早的空草稿没有 assignees，默认把创建人补成负责人。
    for (const row of this.db.prepare('SELECT id, definition FROM blueprints').all() as unknown as { id: string; definition: string }[]) {
      let blueprint: Blueprint;
      try { blueprint = JSON.parse(row.definition) as Blueprint; } catch { continue; }
      let assignees = blueprint.assignees;
      if (!Array.isArray(assignees) || !assignees.length) {
        if (blueprint.status !== 'draft') continue;
        const owner = blueprint.source?.authorId;
        if (!owner || !this.db.prepare('SELECT 1 AS ok FROM members WHERE id=?').get(owner)) continue;
        assignees = [{ memberId: owner, role: '负责人' }];
        blueprint.assignees = assignees;
        this.db.prepare('UPDATE blueprints SET definition=? WHERE id=?').run(JSON.stringify(blueprint), row.id);
      }
      const existing = new Set(this.members(row.id).map(member => member.member_id));
      for (const assignee of assignees) {
        if (!assignee.memberId || existing.has(assignee.memberId)) continue;
        this.storeMember(row.id, assignee.memberId, assignee.role || '成员', 'system');
      }
      this.db.prepare('UPDATE blueprints SET members=(SELECT count(*) FROM workbench_members WHERE workbench_id=?) WHERE id=?').run(row.id, row.id);
    }
  }

  /**
   * 首次管理员登录时接管没有本地成员的演示目录。
   * 种子数据里的 authorId 是历史演示账号，部署到别的组织后不能发布/启动。
   */
  claimSeeded(memberId: string): number {
    const member = this.db.prepare('SELECT is_admin FROM members WHERE id=?').get(memberId) as { is_admin: number } | undefined;
    if (!member?.is_admin) return 0;
    const rows = this.db.prepare('SELECT id,definition FROM blueprints WHERE created_by NOT IN (SELECT id FROM members)').all() as { id: string; definition: string }[];
    let claimed = 0;
    for (const row of rows) {
      let blueprint: Blueprint;
      try { blueprint = JSON.parse(row.definition) as Blueprint; } catch { continue; }
      blueprint.source = { ...blueprint.source, authorId: memberId };
      const assignees = Array.isArray(blueprint.assignees) ? blueprint.assignees : [];
      if (!assignees.some(item => item.memberId === memberId)) assignees.push({ memberId, role: '负责人' });
      blueprint.assignees = assignees;
      this.db.prepare('UPDATE blueprints SET definition=?,created_by=?,updated_at=? WHERE id=?').run(JSON.stringify(blueprint), memberId, new Date().toISOString(), row.id);
      this.storeMember(row.id, memberId, '负责人', 'system');
      this.db.prepare('UPDATE blueprints SET members=(SELECT count(*) FROM workbench_members WHERE workbench_id=?) WHERE id=?').run(row.id, row.id);
      claimed += 1;
    }
    if (claimed) this.notify();
    return claimed;
  }

  createDraft(input: { name: string; author: string }): BlueprintSummary {
    const id = `bp-${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    const definition: Blueprint = {
      id,
      name: input.name,
      title: input.name,
      position: input.name,
      version: 0,
      status: 'draft',
      draftChanges: false,
      visibility: 'private',
      memberCount: 1,
      assignees: [{ memberId: input.author, role: '负责人' }],
      source: { conversationId: '', authorId: input.author, description: '' },
      capability: { itemTypes: [], rules: [], skills: [], connectors: [], pages: [] },
      flow: { stages: [], chains: [] },
      createdAt: now,
    };
    this.db.prepare(`
      INSERT INTO blueprints(id,name,position,version,status,members,autonomy,summary,visibility,definition,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(id, definition.name, definition.position, 0, 'draft', 1, 0, '对话搭建中', 'private', JSON.stringify(definition), input.author, now, now);
    this.replaceMembers(id, definition.assignees!, input.author);
    const summary = this.summary(this.db.prepare('SELECT * FROM blueprints WHERE id=?').get(id) as unknown as Row);
    this.notify();
    return summary;
  }

  /** 对话过程中保存草稿；不校验完整性，发布时才校验。 */
  saveDraft(id: string, blueprint: Blueprint): BlueprintSummary {
    const row = this.db.prepare('SELECT * FROM blueprints WHERE id=?').get(id) as unknown as Row | undefined;
    if (!row) throw new Error('工作台不存在');
    const next: Blueprint = {
      ...blueprint,
      id,
      title: blueprint.title || blueprint.name,
      name: blueprint.title || blueprint.name,
      version: row.version,
      status: row.status as Blueprint['status'],
      createdAt: row.created_at,
    };
    this.assertOwnerIncluded(next);
    const skillIds = new Set(next.capability.skills.map(skill => skill.id));
    for (const stage of next.flow.stages) if (stage.skills) stage.skills = stage.skills.filter(id => skillIds.has(id));
    next.flow.confirmations = deriveConfirmations(next);
    const dirty = row.status === 'published' ? 1 : 0;
    next.draftChanges = dirty === 1;
    const now = new Date().toISOString();
    this.db.prepare('UPDATE blueprints SET name=?, position=?, definition=?, members=?, dirty=?, updated_at=? WHERE id=?')
      .run(next.name, next.position, JSON.stringify(next), next.assignees?.length ?? next.memberCount ?? 0, dirty, now, id);
    if (Array.isArray(next.assignees)) this.replaceMembers(id, next.assignees, 'assistant');
    const summary = this.summary(this.db.prepare('SELECT * FROM blueprints WHERE id=?').get(id) as unknown as Row);
    this.notify();
    return summary;
  }

  list(): BlueprintSummary[] {
    const rows = this.db.prepare('SELECT id,name,position,version,status,members,autonomy,summary,visibility,dirty,updated_at FROM blueprints ORDER BY updated_at DESC').all() as unknown as Row[];
    return rows.map(row => this.summary(row));
  }

  listFor(memberId: string): BlueprintSummary[] {
    const rows = this.db.prepare(`
      SELECT id,name,position,version,status,members,autonomy,summary,visibility,dirty,updated_at
      FROM blueprints
      WHERE visibility='organization'
        OR created_by=?
        OR (visibility='team' AND id IN (SELECT workbench_id FROM workbench_members WHERE member_id=?))
      ORDER BY updated_at DESC
    `).all(memberId, memberId) as unknown as Row[];
    return rows.map(row => this.summary(row));
  }

  isPrivate(workbenchId: string): boolean {
    const row = this.db.prepare('SELECT visibility FROM blueprints WHERE id=?').get(workbenchId) as { visibility: string } | undefined;
    return row?.visibility === 'private';
  }

  viewError(blueprint: Blueprint, member: Member | undefined): string | null {
    if (!member) return '成员不存在';
    if (blueprint.source.authorId === member.id) return null;
    if (blueprint.visibility === 'private') return '这份工作台仅负责人可见';
    if (member.is_admin) return null;
    if (blueprint.visibility === 'team' && !this.isMember(blueprint.id, member.id)) return '这份工作台仅团队成员可见';
    return null;
  }

  get(id: string): Blueprint | undefined {
    const row = this.db.prepare('SELECT definition, dirty, visibility FROM blueprints WHERE id=?').get(id) as { definition: string; dirty: number; visibility: 'private' | 'team' | 'organization' } | undefined;
    if (!row) return undefined;
    const blueprint = JSON.parse(row.definition) as Blueprint;
    blueprint.visibility = row.visibility;
    blueprint.draftChanges = Boolean(row.dirty);
    blueprint.flow.confirmations = deriveConfirmations(blueprint);
    return blueprint;
  }

  /** 发布当前记录；传 definition 时按新结构发布，版本号递增。 */
  publish(id: string, definition?: Blueprint, actor = 'system'): BlueprintSummary {
    const row = this.db.prepare('SELECT * FROM blueprints WHERE id=?').get(id) as Row | undefined;
    if (!row) throw new Error('工作台不存在');
    const current = definition ?? JSON.parse(row.definition) as Blueprint;
    const next: Blueprint = {
      ...current,
      id,
      title: current.title || current.name || row.name,
      name: current.title || current.name || row.name,
      position: current.position || row.position,
      version: row.version + 1,
      status: 'published',
      draftChanges: false,
    };
    next.flow.confirmations = deriveConfirmations(next);
    this.ensureValid(next);
    this.assertOwnerIncluded(next);
    const now = new Date().toISOString();
    if (Array.isArray(next.assignees)) this.replaceMembers(id, next.assignees, actor);
    const members = this.members(id).length;
    this.db.prepare(`UPDATE blueprints SET name=?, position=?, version=?, status='published', visibility=?, members=?, definition=?, dirty=0, updated_at=? WHERE id=?`)
      .run(next.name, next.position, next.version, row.visibility ?? 'organization', members, JSON.stringify(next), now, id);
    this.notify();
    return this.summary({ ...row, name: next.name, position: next.position, version: next.version, status: 'published', dirty: 0, definition: JSON.stringify(next), updated_at: now } as Row);
  }

  create(input: { name: string; definition: Blueprint; members?: number; summary?: string; actor: string }): BlueprintSummary {
    const id = `bp-${crypto.randomUUID()}`;
    const next: Blueprint = {
      ...input.definition,
      id,
      name: input.name,
      title: input.name,
      position: input.name,
      version: 1,
      status: 'published',
      draftChanges: false,
      visibility: 'organization',
      assignees: input.definition.assignees?.length ? input.definition.assignees : [{ memberId: input.actor, role: '负责人' }],
      memberCount: input.definition.assignees?.length || 1,
      createdAt: new Date().toISOString(),
    };
    next.flow.confirmations = deriveConfirmations(next);
    this.ensureValid(next);
    this.assertOwnerIncluded(next);
    this.insert(next, { members: input.members ?? 0, autonomy: 60, summary: input.summary ?? '按岗位工作逻辑生成' }, input.actor);
    if (Array.isArray(next.assignees)) this.replaceMembers(id, next.assignees, input.actor);
    this.notify();
    return this.summary(this.db.prepare('SELECT * FROM blueprints WHERE id=?').get(id) as unknown as Row);
  }

  replaceMembers(workbenchId: string, assignees: { memberId: string; role: string }[], actor: string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM workbench_members WHERE workbench_id=?').run(workbenchId);
      const statement = this.db.prepare('INSERT OR REPLACE INTO workbench_members(workbench_id,member_id,role,added_by,added_at) VALUES(?,?,?,?,?)');
      const now = new Date().toISOString();
      for (const assignee of assignees) statement.run(workbenchId, assignee.memberId, assignee.role || '成员', actor, now);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  members(workbenchId: string) {
    return this.db.prepare('SELECT member_id, role, added_by, added_at FROM workbench_members WHERE workbench_id=? ORDER BY added_at').all(workbenchId) as unknown as {
      member_id: string; role: string; added_by: string; added_at: string;
    }[];
  }

  owned(memberId: string): BlueprintSummary[] {
    const rows = this.db.prepare(`
      SELECT id,name,position,version,status,members,autonomy,summary,visibility,dirty,updated_at
      FROM blueprints WHERE created_by=? ORDER BY updated_at DESC
    `).all(memberId) as unknown as Row[];
    return rows.map(row => this.summary(row));
  }

  mine(memberId: string): (BlueprintSummary & { role: string })[] {
    const rows = this.db.prepare(`
      SELECT b.id,b.name,b.position,b.version,b.status,b.members,b.autonomy,b.summary,b.visibility,b.dirty,b.updated_at,wm.role
      FROM workbench_members wm JOIN blueprints b ON b.id=wm.workbench_id
      WHERE wm.member_id=? AND b.status='published'
      UNION ALL
      SELECT id,name,position,version,status,members,autonomy,summary,visibility,dirty,updated_at,'创建者' AS role
      FROM blueprints WHERE created_by=? AND visibility='private'
      ORDER BY updated_at DESC
    `).all(memberId, memberId) as unknown as (Row & { role: string })[];
    return rows.map(row => ({ ...this.summary(row), role: row.role }));
  }

  shared(memberId: string): BlueprintSummary[] {
    const rows = this.db.prepare(`
      SELECT id,name,position,version,status,members,autonomy,summary,visibility,dirty,updated_at
      FROM blueprints
      WHERE status='published' AND visibility='organization' AND created_by!=?
        AND id NOT IN (SELECT workbench_id FROM workbench_members WHERE member_id=?)
      ORDER BY updated_at DESC
    `).all(memberId, memberId) as unknown as Row[];
    return rows.map(row => this.summary(row));
  }

  setVisibility(workbenchId: string, visibility: 'private' | 'team' | 'organization'): BlueprintSummary {
    const row = this.db.prepare('SELECT * FROM blueprints WHERE id=?').get(workbenchId) as unknown as Row | undefined;
    if (!row) throw new Error('工作台不存在');
    const definition = JSON.parse(row.definition) as Blueprint;
    definition.visibility = visibility;
    this.db.prepare('UPDATE blueprints SET visibility=?, definition=?, updated_at=? WHERE id=?').run(visibility, JSON.stringify(definition), new Date().toISOString(), workbenchId);
    this.notify();
    return this.summary(this.db.prepare('SELECT * FROM blueprints WHERE id=?').get(workbenchId) as unknown as Row);
  }

  rename(workbenchId: string, title: string): BlueprintSummary {
    const blueprint = this.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    blueprint.title = title.trim();
    blueprint.name = title.trim();
    const now = new Date().toISOString();
    const current = this.db.prepare('SELECT status FROM blueprints WHERE id=?').get(workbenchId) as { status: string } | undefined;
    const dirty = current?.status === 'published' ? 1 : 0;
    blueprint.draftChanges = dirty === 1;
    this.db.prepare('UPDATE blueprints SET name=?, definition=?, dirty=?, updated_at=? WHERE id=?')
      .run(title.trim(), JSON.stringify(blueprint), dirty, now, workbenchId);
    this.notify();
    return this.summary(this.db.prepare('SELECT * FROM blueprints WHERE id=?').get(workbenchId) as unknown as Row);
  }

  updateCapability(workbenchId: string, patch: { skills?: Blueprint['capability']['skills']; rules?: Blueprint['capability']['rules']; connectors?: Blueprint['capability']['connectors']; knowledge?: NonNullable<Blueprint['capability']['knowledge']> }) {
    const blueprint = this.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    if (patch.skills) {
      blueprint.capability.skills = patch.skills;
      const ids = new Set(patch.skills.map(skill => skill.id));
      for (const stage of blueprint.flow.stages) {
        if (stage.skills) stage.skills = stage.skills.filter(id => ids.has(id));
      }
    }
    if (patch.rules) blueprint.capability.rules = patch.rules;
    if (patch.connectors) blueprint.capability.connectors = patch.connectors;
    if (patch.knowledge) blueprint.capability.knowledge = patch.knowledge;
    return this.saveDraft(workbenchId, blueprint);
  }

  remove(workbenchId: string): boolean {
    const row = this.db.prepare('SELECT id FROM blueprints WHERE id=?').get(workbenchId);
    if (!row) return false;
    this.beforeDelete?.();
    const related: [string, string][] = [
      ['builder_messages', 'workbench_id'],
      ['builder_sessions', 'workbench_id'],
      ['external_confirmations', 'workbench_id'],
      ['workbench_members', 'workbench_id'],
      ['workbench_api_tokens', 'workbench_id'],
      ['workbench_confirmation_tokens', 'workbench_id'],
      ['workbench_confirmation_index_tokens', 'workbench_id'],
      ['workbench_item_confirmation_tokens', 'workbench_id'],
    ];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [table, column] of related) {
        const exists = this.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(table);
        if (exists) this.db.prepare(`DELETE FROM ${table} WHERE ${column}=?`).run(workbenchId);
      }
      this.db.prepare('DELETE FROM blueprints WHERE id=?').run(workbenchId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.notify();
    return true;
  }

  setSkillLevel(workbenchId: string, skillId: string, level: 'workbench') {
    if (level !== 'workbench') throw new Error('只支持设为工作台级');
    const blueprint = this.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    for (const stage of blueprint.flow.stages) {
      if (stage.skills) stage.skills = stage.skills.filter(id => id !== skillId);
    }
    return this.saveDraft(workbenchId, blueprint);
  }

  setStepSkills(workbenchId: string, stageId: string, skills: Blueprint['capability']['skills']) {
    const blueprint = this.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    const stage = blueprint.flow.stages.find(item => item.id === stageId);
    if (!stage) throw new Error('阶段不存在');
    const byId = new Map(blueprint.capability.skills.map(skill => [skill.id, skill]));
    for (const skill of skills) byId.set(skill.id, skill);
    blueprint.capability.skills = [...byId.values()];
    stage.skills = [...new Set(skills.map(skill => skill.id))];
    return this.saveDraft(workbenchId, blueprint);
  }

  addMember(workbenchId: string, memberId: string, role: string, actor: string) {
    this.storeMember(workbenchId, memberId, role, actor);
    this.syncAssignees(workbenchId);
    this.notify();
    return this.members(workbenchId);
  }

  removeMember(workbenchId: string, memberId: string) {
    const blueprint = this.get(workbenchId);
    if (blueprint?.source.authorId === memberId) throw new Error('创建人不能移出工作台');
    this.db.prepare('DELETE FROM workbench_members WHERE workbench_id=? AND member_id=?').run(workbenchId, memberId);
    this.syncAssignees(workbenchId);
    this.notify();
    return this.members(workbenchId);
  }

  private storeMember(workbenchId: string, memberId: string, role: string, actor: string) {
    this.db.prepare(`
      INSERT INTO workbench_members(workbench_id,member_id,role,added_by,added_at) VALUES(?,?,?,?,?)
      ON CONFLICT(workbench_id,member_id) DO UPDATE SET role=excluded.role, added_by=excluded.added_by, added_at=excluded.added_at
    `).run(workbenchId, memberId, role || '成员', actor, new Date().toISOString());
  }

  private syncAssignees(workbenchId: string) {
    const blueprint = this.get(workbenchId);
    if (!blueprint) return;
    const rows = this.members(workbenchId);
    blueprint.assignees = rows.map(row => ({ memberId: row.member_id, role: row.role }));
    blueprint.memberCount = rows.length;
    const now = new Date().toISOString();
    this.db.prepare('UPDATE blueprints SET definition=?, members=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(blueprint), rows.length, now, workbenchId);
  }

  isMember(workbenchId: string, memberId: string) {
    return Boolean(this.db.prepare('SELECT 1 AS ok FROM workbench_members WHERE workbench_id=? AND member_id=?').get(workbenchId, memberId));
  }

  private notify() { try { this.onChange?.(); } catch {} }

  private assertOwnerIncluded(blueprint: Blueprint) {
    const owner = blueprint.source?.authorId;
    if (!owner || !Array.isArray(blueprint.assignees)) return;
    const local = this.db.prepare('SELECT 1 AS ok FROM members WHERE id=?').get(owner);
    if (local && !blueprint.assignees.some(item => item.memberId === owner)) {
      throw new Error('创建人必须保留在这份工作台里，不能移出自己');
    }
  }

  private ensureValid(blueprint: Blueprint) {
    const problems = validateBlueprint(blueprint);
    if (problems.length) throw new Error(`蓝图校验未通过：${problems.join('；')}`);
  }

  private insert(blueprint: Blueprint, options: { members: number; autonomy: number; summary: string }, actor = blueprint.source.authorId || 'system') {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO blueprints(id,name,position,version,status,members,autonomy,summary,visibility,definition,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      blueprint.id,
      blueprint.name,
      blueprint.position,
      blueprint.version,
      blueprint.status,
      options.members,
      options.autonomy,
      options.summary,
      blueprint.visibility ?? 'organization',
      JSON.stringify(blueprint),
      actor,
      now,
      now,
    );
  }

  private summary(row: Row): BlueprintSummary {
    return {
      id: row.id,
      name: row.name,
      position: row.position,
      version: row.version,
      members: row.members,
      status: row.status === 'draft' ? '草稿' : '已发布',
      visibility: row.visibility ?? 'organization',
      draftChanges: Boolean(row.dirty),
      autonomy: row.autonomy,
      updatedAt: row.updated_at,
      summary: row.summary,
    };
  }
}
