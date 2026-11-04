import { BladeClient } from '@blade-hq/agent-client';
import type { Config } from './config.js';
import type { Store } from './store.js';
import { hubKnowledgeUrl } from './hub.js';

interface BaKnowledgeBase {
  id: number;
  name: string;
  description?: string | null;
  doc_count?: number | null;
  ready_count?: number | null;
  visibility?: string | null;
  owner_name?: string | null;
  installed?: boolean;
  engine?: string | null;
}

export interface KnowledgeRow {
  id: string;
  name: string;
  description: string;
  documents: number;
  ready: number;
  visibility: string;
  owner: string | null;
  installed: boolean;
  engine: string;
  hubUrl: string;
}

export interface KnowledgeDocument {
  id: number;
  title: string;
  status: string;
}

export interface KnowledgeList {
  knowledgeBases: KnowledgeRow[];
  fetchedAt: string;
  warning: string | null;
}

/** 工作台可连接的知识库直接来自 BA 知识库注册表。 */
export class KnowledgeDirectory {
  private readonly cache = new Map<string, { at: number; data: KnowledgeList }>();

  constructor(private readonly store: Store, private readonly config: Config) {}

  async list(memberId: string, refresh = false): Promise<KnowledgeList> {
    const cached = this.cache.get(memberId);
    if (!refresh && cached && Date.now() - cached.at < 60_000) return cached.data;
    const token = this.store.token(memberId);
    if (!token) throw new Error('登录已失效，请重新登录');
    const client = new BladeClient({ baseUrl: this.config.baUrl, token, tokenStorage: 'memory' });
    const raw = await client.jsonFromInit<BaKnowledgeBase[] | { items?: BaKnowledgeBase[] }>('/api/registry/kb?scope=default');
    const items = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
    const data: KnowledgeList = {
      knowledgeBases: items
        .filter(item => Number.isFinite(Number(item.id)))
        .map(item => ({
          id: String(item.id),
          name: item.name,
          description: item.description ?? '',
          documents: item.doc_count ?? 0,
          ready: item.ready_count ?? 0,
          visibility: item.visibility ?? 'private',
          owner: item.owner_name ?? null,
          installed: Boolean(item.installed),
          engine: item.engine ?? 'local',
          hubUrl: hubKnowledgeUrl(this.config.baUrl, String(item.id)),
        })),
      fetchedAt: new Date().toISOString(),
      warning: null,
    };
    this.cache.set(memberId, { at: Date.now(), data });
    return data;
  }

  async get(memberId: string, id: string): Promise<KnowledgeRow | null> {
    const token = this.store.token(memberId);
    if (!token) throw new Error('登录已失效，请重新登录');
    const client = new BladeClient({ baseUrl: this.config.baUrl, token, tokenStorage: 'memory' });
    const item = await client.jsonFromInit<BaKnowledgeBase>(`/api/registry/kb/${encodeURIComponent(id)}`);
    if (!item?.id) return null;
    return {
      id: String(item.id),
      name: item.name,
      description: item.description ?? '',
      documents: item.doc_count ?? 0,
      ready: item.ready_count ?? 0,
      visibility: item.visibility ?? 'private',
      owner: item.owner_name ?? null,
      installed: Boolean(item.installed),
      engine: item.engine ?? 'local',
      hubUrl: hubKnowledgeUrl(this.config.baUrl, String(item.id)),
    };
  }

  async documents(memberId: string, id: string): Promise<KnowledgeDocument[]> {
    const token = this.store.token(memberId);
    if (!token) throw new Error('登录已失效，请重新登录');
    const client = new BladeClient({ baseUrl: this.config.baUrl, token, tokenStorage: 'memory' });
    const raw = await client.jsonFromInit<unknown>(`/api/registry/kb/${encodeURIComponent(id)}/documents`);
    const items = Array.isArray(raw) ? raw : Array.isArray((raw as { items?: unknown[] })?.items) ? (raw as { items: unknown[] }).items : [];
    return items
      .filter((item): item is { id: number; title?: string; status?: string } => Boolean(item) && Number.isFinite(Number((item as { id?: unknown }).id)))
      .map(item => ({ id: Number(item.id), title: item.title ?? `文档 ${item.id}`, status: item.status ?? '' }));
  }
}
