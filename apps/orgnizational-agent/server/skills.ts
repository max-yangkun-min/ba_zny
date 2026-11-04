import { BladeApiError, BladeClient } from '@blade-hq/agent-client';
import type { Config } from './config.js';
import type { Store } from './store.js';
import { hubSkillUrl } from './hub.js';

interface BaSkill {
  skill_id?: string;
  display_name?: string | null;
  description?: string | null;
  builtin?: boolean;
  local?: boolean;
  has_flow?: boolean;
}

interface BaStoreSkill {
  id?: string;
  name?: string;
  display_name?: string | null;
  description?: string | null;
  is_installed?: boolean;
  org_display_name?: string | null;
  has_tools?: boolean;
}

interface BaStoreCatalog {
  skills?: BaStoreSkill[];
  total?: number;
  ok?: boolean;
}

export interface SkillRow {
  id: string;
  name: string;
  description: string;
  source: 'Hub' | '内置' | '本地';
  org: string | null;
  installed: boolean;
  hasTools: boolean;
  /** Hub 技能详情页；内置/本地技能为空。 */
  hubUrl: string | null;
}

export interface SkillSnapshot {
  skills: SkillRow[];
  total: number;
  hub: number;
  builtin: number;
  installed: number;
  fetchedAt: string;
  warning: string | null;
}

/**
 * 全量技能库 = BA 内置/本地技能 + BA Hub 外部技能。
 *
 * 内置技能不再“独占”页面，但会明确标注来源；Hub 技能排在前面。
 * 已安装状态来自 /api/skills/installed 与 /api/registry/installed/skills。
 */
export class SkillsDirectory {
  private readonly cache = new Map<string, { at: number; data: SkillSnapshot }>();

  constructor(private readonly store: Store, private readonly config: Config) {}

  async list(memberId: string, refresh = false): Promise<SkillSnapshot> {
    const cached = this.cache.get(memberId);
    if (!refresh && cached && Date.now() - cached.at < 60_000) return cached.data;

    const token = this.store.token(memberId);
    if (!token) throw new Error('登录已失效，请重新登录');
    const client = new BladeClient({ baseUrl: this.config.baUrl, token, tokenStorage: 'memory' });

    const [baseResult, catalogResult, installedResult, registryResult] = await Promise.allSettled([
      client.jsonFromInit<unknown>('/api/skills'),
      client.jsonFromInit<BaStoreCatalog | BaStoreSkill[]>('/api/skill-store/catalog'),
      client.jsonFromInit<unknown>('/api/skills/installed'),
      client.jsonFromInit<unknown>('/api/registry/installed/skills'),
    ]);
    const rejected = [baseResult, catalogResult, installedResult, registryResult].find(result => result.status === 'rejected');
    if (![baseResult, catalogResult, installedResult, registryResult].some(result => result.status === 'fulfilled')) {
      throw new Error(this.message(rejected?.status === 'rejected' ? rejected.reason : undefined));
    }

    const base = baseResult.status === 'fulfilled' && Array.isArray(baseResult.value) ? baseResult.value as BaSkill[] : [];
    const catalog = catalogResult.status === 'fulfilled' ? catalogResult.value : { skills: [] };
    const storeSkills = Array.isArray(catalog) ? catalog : Array.isArray(catalog.skills) ? catalog.skills : [];
    const installedSkills = installedResult.status === 'fulfilled' && Array.isArray(installedResult.value) ? installedResult.value as BaStoreSkill[] : [];
    const registrySkills = registryResult.status === 'fulfilled'
      ? (Array.isArray(registryResult.value) ? registryResult.value as BaStoreSkill[] : Array.isArray((registryResult.value as BaStoreCatalog)?.skills) ? (registryResult.value as BaStoreCatalog).skills! : [])
      : [];

    const rows = new Map<string, SkillRow>();
    for (const skill of base) {
      const id = skill.skill_id;
      if (!id) continue;
      rows.set(id, {
        id,
        name: skill.display_name || id,
        description: skill.description || '',
        source: skill.builtin ? '内置' : '本地',
        org: null,
        installed: false,
        hasTools: Boolean(skill.has_flow),
        hubUrl: null,
      });
    }
    const putHub = (skill: BaStoreSkill, installed: boolean) => {
      const id = skill.id || skill.name;
      if (!id) return;
      const current = rows.get(id);
      rows.set(id, {
        id,
        name: current?.name || skill.display_name || skill.name || id,
        description: current?.description || skill.description || '',
        source: 'Hub',
        org: current?.org ?? skill.org_display_name ?? null,
        installed: installed || Boolean(skill.is_installed),
        hasTools: current?.hasTools ?? Boolean(skill.has_tools),
        hubUrl: hubSkillUrl(this.config.baUrl, id),
      });
    };
    for (const skill of storeSkills) putHub(skill, false);
    for (const skill of [...installedSkills, ...registrySkills]) putHub(skill, true);

    const skills = [...rows.values()].sort((a, b) => {
      if (a.source !== b.source) return a.source === 'Hub' ? -1 : b.source === 'Hub' ? 1 : a.source.localeCompare(b.source, 'zh-CN');
      if (a.installed !== b.installed) return Number(b.installed) - Number(a.installed);
      return a.name.localeCompare(b.name, 'zh-CN');
    });
    const warning = catalogResult.status === 'rejected'
      ? this.message(catalogResult.reason)
      : baseResult.status === 'rejected' ? this.message(baseResult.reason) : null;
    const snapshot: SkillSnapshot = {
      skills,
      total: skills.length,
      hub: skills.filter(skill => skill.source === 'Hub').length,
      builtin: skills.filter(skill => skill.source !== 'Hub').length,
      installed: skills.filter(skill => skill.installed).length,
      fetchedAt: new Date().toISOString(),
      warning,
    };
    this.cache.set(memberId, { at: Date.now(), data: snapshot });
    return snapshot;
  }

  async get(memberId: string, id: string) {
    const snapshot = await this.list(memberId);
    return snapshot.skills.find(skill => skill.id === id) ?? null;
  }

  private message(error: unknown) {
    if (error instanceof BladeApiError) {
      if (error.status === 401 || error.status === 403) return '登录已过期，请重新登录';
      if (error.status === 502 || error.status === 503 || error.status === 504) return `BA 网关暂时不可用（${error.status}）`;
      return `读取技能库失败（${error.status}）`;
    }
    return error instanceof Error ? error.message : '读取技能库失败';
  }
}
