import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Store } from './store.js';
import type { ModConfig, ComponentDefinition } from '../shared/mod.js';

const digest = (token: string) => createHash('sha256').update(token).digest('hex');
type Organization = { id: string; name: string; role: 'admin'|'member' };
type Bundle = { config: ModConfig; components: { id: string; version: number; definition: ComponentDefinition }[]; shared: { id: string; writable: boolean }[] };
export class ModOrganizations {
  constructor(private store: Store) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_organizations(id TEXT PRIMARY KEY,name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mod_organization_members(organization TEXT NOT NULL REFERENCES mod_organizations(id),user_id TEXT NOT NULL REFERENCES users(id),role TEXT NOT NULL CHECK(role IN ('admin','member')),PRIMARY KEY(organization,user_id));
      CREATE TABLE IF NOT EXISTS mod_organization_invites(id TEXT PRIMARY KEY,organization TEXT NOT NULL REFERENCES mod_organizations(id),inviter TEXT NOT NULL REFERENCES users(id),token_hash TEXT NOT NULL UNIQUE,expires INTEGER NOT NULL,used_by TEXT REFERENCES users(id),revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS mod_org_data_grants(dataset TEXT NOT NULL REFERENCES mod_datasets(id),organization TEXT NOT NULL REFERENCES mod_organizations(id),writable INTEGER NOT NULL,PRIMARY KEY(dataset,organization));
      CREATE TABLE IF NOT EXISTS mod_publications(id TEXT PRIMARY KEY,organization TEXT NOT NULL REFERENCES mod_organizations(id),publisher TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,bundle TEXT NOT NULL,created_at TEXT NOT NULL);
    `);
  }
  private atomic<T>(work: () => T): T { return this.store.inTransaction ? work() : this.store.transaction(work); }
  member(owner: string, organization: string, admin = false): Organization {
    const row = this.store.get<Organization>('SELECT o.id,o.name,m.role FROM mod_organizations o JOIN mod_organization_members m ON m.organization=o.id WHERE o.id=? AND m.user_id=?', organization, owner);
    if (!row || admin && row.role !== 'admin') throw new Error('无权管理或访问该组织');
    return row;
  }
  list(owner: string) { return this.store.all<Organization>('SELECT o.id,o.name,m.role FROM mod_organizations o JOIN mod_organization_members m ON m.organization=o.id WHERE m.user_id=? ORDER BY o.rowid', owner); }
  private notify(organization: string, extra?: string) {
    const users = this.store.all<{ user_id: string }>('SELECT user_id FROM mod_organization_members WHERE organization=?', organization).map(row => row.user_id);
    for (const user of new Set([...users, ...(extra ? [extra] : [])])) this.store.event(user, 'organizations');
  }
  create(owner: string, name: string) {
    if (!name.trim() || name.length > 100) throw new Error('请输入组织名称');
    const id = randomUUID(); this.atomic(() => {
      this.store.run('INSERT INTO mod_organizations VALUES(?,?)', id, name.trim());
      this.store.run('INSERT INTO mod_organization_members VALUES(?,?,?)', id, owner, 'admin'); this.notify(id);
    }); return this.member(owner, id);
  }
  members(owner: string, organization: string) {
    this.member(owner, organization);
    return this.store.all<{ user_id: string; role: string; profile: string }>('SELECT m.user_id,m.role,u.profile FROM mod_organization_members m JOIN users u ON u.id=m.user_id WHERE m.organization=? ORDER BY m.rowid', organization).map(row => ({ id: row.user_id, role: row.role, name: (JSON.parse(row.profile) as { name: string }).name }));
  }
  invite(owner: string, organization: string) {
    this.member(owner, organization, true); const token = randomBytes(32).toString('base64url'); const id = randomUUID();
    this.store.run('INSERT INTO mod_organization_invites(id,organization,inviter,token_hash,expires) VALUES(?,?,?,?,?)', id, organization, owner, digest(token), Date.now()+3*86400000);
    return { id, token, expiresInDays: 3 };
  }
  accept(owner: string, token: string) {
    return this.atomic(() => {
      const invite = this.store.get<{ organization: string; inviter: string; expires: number; used_by: string | null; revoked: number }>('SELECT * FROM mod_organization_invites WHERE token_hash=?', digest(token));
      if (!invite || invite.revoked || invite.expires < Date.now() || invite.used_by && invite.used_by !== owner) throw new Error('邀请无效、已使用或已过期');
      if (invite.used_by) return this.member(owner, invite.organization);
      this.member(invite.inviter, invite.organization, true);
      this.store.run('INSERT OR IGNORE INTO mod_organization_members VALUES(?,?,?)', invite.organization, owner, 'member');
      this.store.run('UPDATE mod_organization_invites SET used_by=? WHERE token_hash=?', owner, digest(token)); this.notify(invite.organization);
      return this.member(owner, invite.organization);
    });
  }
  revokeInvite(owner: string, organization: string, id: string) {
    this.member(owner, organization, true); this.store.run('UPDATE mod_organization_invites SET revoked=1 WHERE id=? AND organization=?', id, organization);
  }
  membership(owner: string, organization: string, userId: string, role: 'admin'|'member'|null) {
    const member = this.member(owner, organization);
    if (owner !== userId || role !== null) this.member(owner, organization, true);
    const target = this.store.get<{ role: string }>('SELECT role FROM mod_organization_members WHERE organization=? AND user_id=?', organization, userId);
    if (!target) throw new Error('成员不存在');
    return this.atomic(() => {
      if (target.role === 'admin' && role !== 'admin' && this.store.get<{ n:number }>("SELECT count(*) n FROM mod_organization_members WHERE organization=? AND role='admin'", organization)!.n <= 1) throw new Error('请先指定另一位管理员再退出或调整权限');
      if (role === null) this.store.run('DELETE FROM mod_organization_members WHERE organization=? AND user_id=?', organization, userId);
      else this.store.run('UPDATE mod_organization_members SET role=? WHERE organization=? AND user_id=?', role, organization, userId);
      if (role !== 'admin') this.store.run('UPDATE mod_organization_invites SET revoked=1 WHERE organization=? AND inviter=?', organization, userId);
      this.notify(member.id, userId);
    });
  }
  publish(owner: string, organization: string, modId: string, shared: { id: string; writable: boolean }[]) {
    this.member(owner, organization, true); const mod = this.store.mods.get(owner, modId);
    const resources = new Set(mod.config.instances.flatMap(i => i.dataSource ? [i.dataSource] : []));
    for (const source of shared) if (!resources.has(source.id) || this.store.modData.access(owner, source.id).owner !== owner) throw new Error('只能共享此 Mod 引用且属于自己的数据源');
    const components: Bundle['components'] = [];
    for (const instance of mod.config.instances) {
      if (['notes','map','game'].includes(instance.component) || components.some(c => c.id === instance.component && c.version === instance.version)) continue;
      const { id, version, ...definition } = this.store.mods.component(owner, instance.component, instance.version); components.push({ id, version, definition });
    }
    const id = randomUUID();
    this.atomic(() => {
      for (const source of shared) this.store.run('INSERT INTO mod_org_data_grants VALUES(?,?,?) ON CONFLICT(dataset,organization) DO UPDATE SET writable=excluded.writable', source.id, organization, Number(source.writable));
      this.store.run('INSERT INTO mod_publications VALUES(?,?,?,?,?,?)', id, organization, owner, mod.config.name, JSON.stringify({ config: mod.config, components, shared } satisfies Bundle), new Date().toISOString());
      this.notify(organization);
    }); return { id, name: mod.config.name };
  }
  publications(owner: string, organization: string) {
    this.member(owner, organization);
    return this.store.all<{ id:string;name:string;created_at:string }>('SELECT id,name,created_at FROM mod_publications WHERE organization=? ORDER BY rowid DESC', organization);
  }
  install(owner: string, publicationId: string) {
    const row = this.store.get<{ organization: string; bundle: string }>('SELECT organization,bundle FROM mod_publications WHERE id=?', publicationId);
    if (!row) throw new Error('发布版本不存在');
    this.member(owner, row.organization); const bundle: Bundle = JSON.parse(row.bundle);
    return this.atomic(() => {
      const versions=new Map<string,string>();
      for(const c of bundle.components)versions.set(`${c.id}:${c.version}`,this.store.mods.saveComponent(owner,c.definition).id);
      const config={...bundle.config,instances:bundle.config.instances.map(instance=>({...instance,...(versions.has(`${instance.component}:${instance.version}`)?{component:versions.get(`${instance.component}:${instance.version}`)!,version:1}:{})}))};
      return this.store.mods.clone(owner,config,bundle.shared.map(s=>s.id));
    });
  }
  datasets(owner: string, organization: string) {
    this.member(owner, organization);
    return this.store.all<{ id:string;name:string;owner:string;writable:number }>('SELECT d.id,d.name,d.owner,g.writable FROM mod_org_data_grants g JOIN mod_datasets d ON d.id=g.dataset WHERE g.organization=? ORDER BY d.rowid', organization);
  }
  share(owner: string, organization: string, dataset: string, writable: boolean | null) {
    const source = this.store.get<{ owner:string }>('SELECT owner FROM mod_datasets WHERE id=?', dataset);
    if (writable !== null || source?.owner !== owner) this.member(owner, organization, true);
    if (writable !== null && source?.owner !== owner) throw new Error('只有数据所有者可以扩大共享授权');
    if (writable === null) this.store.run('DELETE FROM mod_org_data_grants WHERE dataset=? AND organization=?', dataset, organization);
    else this.store.run('INSERT INTO mod_org_data_grants VALUES(?,?,?) ON CONFLICT(dataset,organization) DO UPDATE SET writable=excluded.writable', dataset, organization, Number(writable));
    this.notify(organization);
  }
}
