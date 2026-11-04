import { BladeApiError, BladeClient } from '@blade-hq/agent-client';
import type { Config } from './config.js';
import type { Store } from './store.js';

interface OrgRow {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  synced_at: string;
}

interface BaPerson {
  id: string;
  username?: string;
  display_name?: string | null;
  avatar_url?: string | null;
}

export interface OrgPerson {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  linked: boolean;
  roles: string[];
  workbenches: { id: string; name: string; role: string }[];
}

export interface OrgSnapshot {
  people: OrgPerson[];
  syncedAt: string | null;
  stale: boolean;
  error: string | null;
}

/**
 * 同组织人员目录。
 *
 * 唯一数据源是 BA 的 `/api/agent-board/assignable-users`（内部用调用者令牌查
 * `OrgClient.my_members`）。这里只缓存 id/姓名/头像，不保存别人的任何令牌；
 * 是否为“已加入本系统”由 members 表是否存在决定。
 */
export class OrgDirectory {
  constructor(private readonly store: Store, private readonly config: Config, private readonly overrideFetch?: (memberId: string) => Promise<BaPerson[]>) {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS org_people_cache(
        owner_member_id TEXT NOT NULL,
        id TEXT NOT NULL,
        username TEXT NOT NULL,
        display_name TEXT NOT NULL,
        avatar_url TEXT,
        synced_at TEXT NOT NULL,
        PRIMARY KEY(owner_member_id, id));
    `);
  }

  async list(memberId: string, refresh = false): Promise<OrgSnapshot> {
    const cached = this.cache(memberId);
    const fresh = cached.syncedAt && Date.now() - new Date(cached.syncedAt).getTime() < 5 * 60 * 1000;
    if (cached.people.length && fresh && !refresh) return this.enrich(memberId, cached.people, cached.syncedAt, false, null);
    try {
      const people = await this.fetch(memberId);
      if (!people.length) {
        if (cached.people.length) return this.enrich(memberId, cached.people, cached.syncedAt, true, '当前账号没有归属组织，先显示上次同步的成员');
        return { people: [], syncedAt: null, stale: false, error: '当前账号没有归属组织，或组织里还没有其他成员' };
      }
      const syncedAt = new Date().toISOString();
      this.store.transaction(() => {
        this.store.run('DELETE FROM org_people_cache WHERE owner_member_id=?', memberId);
        for (const person of people) {
          this.store.run(`
            INSERT INTO org_people_cache(owner_member_id,id,username,display_name,avatar_url,synced_at) VALUES(?,?,?,?,?,?)
            ON CONFLICT(owner_member_id,id) DO UPDATE SET username=excluded.username, display_name=excluded.display_name, avatar_url=excluded.avatar_url, synced_at=excluded.synced_at
          `, memberId, person.id, person.username ?? person.id, person.display_name ?? person.username ?? person.id, person.avatar_url ?? null, syncedAt);
        }
      });
      return this.enrich(memberId, people, syncedAt, false, null);
    } catch (error) {
      const message = this.message(error);
      if (cached.people.length) return this.enrich(memberId, cached.people, cached.syncedAt, true, message);
      return { people: [], syncedAt: null, stale: true, error: message };
    }
  }

  /** 发布前校验：必须是当前组织花名册里的人，不能只信客户端传来的 id。 */
  async validate(memberId: string, memberIds: string[]): Promise<OrgPerson[]> {
    if (!memberIds.length) throw new Error('请至少选择一位组织成员');
    const snapshot = await this.list(memberId, true);
    if (snapshot.error && !snapshot.people.length) throw new Error(snapshot.error);
    const byId = new Map(snapshot.people.map(person => [person.id, person]));
    const unknown = memberIds.filter(id => !byId.has(id));
    if (unknown.length) throw new Error('发布对象里有不在当前组织的人，请刷新成员列表后重选');
    return memberIds.map(id => byId.get(id)!);
  }

  private async fetch(memberId: string): Promise<BaPerson[]> {
    if (this.overrideFetch) return this.overrideFetch(memberId);
    const token = this.store.token(memberId);
    if (!token) throw new Error('登录已失效，请重新登录');
    const client = new BladeClient({ baseUrl: this.config.baUrl, token, tokenStorage: 'memory' });
    const data = await client.jsonFromInit<unknown>('/api/agent-board/assignable-users');
    if (!Array.isArray(data)) throw new Error('组织成员接口返回格式不正确');
    return data.filter((item): item is BaPerson => Boolean(item && typeof item === 'object' && typeof (item as BaPerson).id === 'string'))
      .map(item => ({ ...item, username: item.username || item.id, display_name: item.display_name ?? item.username ?? item.id }));
  }

  private cache(memberId: string) {
    const rows = this.store.all<OrgRow>('SELECT * FROM org_people_cache WHERE owner_member_id=? ORDER BY display_name', memberId);
    return { people: rows, syncedAt: rows[0]?.synced_at ?? null };
  }

  private enrich(memberId: string, rows: (OrgRow | BaPerson & { synced_at?: string })[], syncedAt: string | null, stale: boolean, error: string | null): OrgSnapshot {
    const linked = new Set(this.store.members().map(member => member.id));
    const roles = this.store.all<{ member_id: string; role: string; workbench_id: string; name: string }>(`
      SELECT wm.member_id, wm.role, wm.workbench_id, b.name
      FROM workbench_members wm JOIN blueprints b ON b.id=wm.workbench_id
      WHERE b.visibility='organization' OR b.created_by=?
      ORDER BY b.updated_at DESC
    `, memberId);
    const byMember = new Map<string, { id: string; name: string; role: string }[]>();
    for (const role of roles) {
      const list = byMember.get(role.member_id) ?? [];
      list.push({ id: role.workbench_id, name: role.name, role: role.role });
      byMember.set(role.member_id, list);
    }
    return {
      people: rows.map(row => ({
        id: row.id,
        username: row.username || row.id,
        displayName: row.display_name || row.username || row.id,
        avatarUrl: row.avatar_url ?? null,
        linked: linked.has(row.id),
        roles: [...new Set((byMember.get(row.id) ?? []).map(item => item.role))],
        workbenches: byMember.get(row.id) ?? [],
      })),
      syncedAt,
      stale,
      error,
    };
  }

  private message(error: unknown) {
    if (error instanceof BladeApiError) {
      if (error.status === 401 || error.status === 403) return '登录已过期，请重新登录';
      if (error.status === 502 || error.status === 503 || error.status === 504) return `组织服务暂时不可用（${error.status}）`;
      return `读取组织成员失败（${error.status}）`;
    }
    return error instanceof Error ? error.message : '读取组织成员失败';
  }
}
