import { BladeClient } from '@blade-hq/agent-client';
import type { Config } from './config.js';
import type { Store } from './store.js';

export interface ConnectorRow {
  id: string;
  name: string;
  description: string;
  source: string;
  status: 'connected' | 'pending';
  how: string;
  authorizeUrl: string | null;
}

export interface ConnectorList {
  connectors: ConnectorRow[];
  fetchedAt: string;
  warning: string | null;
}

/** 公司系统连接来自 BA Connectors API（/api/connectors）。 */
export class ConnectorsDirectory {
  private readonly cache = new Map<string, { at: number; data: ConnectorList }>();

  constructor(private readonly store: Store, private readonly config: Config) {}

  async authorize(memberId: string, name: string): Promise<{ url: string | null }> {
    const token = this.store.token(memberId);
    if (!token) throw new Error('登录已失效，请重新登录');
    const client = new BladeClient({ baseUrl: this.config.baUrl, token, tokenStorage: 'memory' });
    const result = await client.connectors.authorize(name, 'authorize');
    return { url: result.authorization_url ?? null };
  }

  async list(memberId: string, refresh = false): Promise<ConnectorList> {
    const cached = this.cache.get(memberId);
    if (!refresh && cached && Date.now() - cached.at < 30_000) return cached.data;
    const token = this.store.token(memberId);
    if (!token) throw new Error('登录已失效，请重新登录');
    const client = new BladeClient({ baseUrl: this.config.baUrl, token, tokenStorage: 'memory' });
    const response = await client.connectors.list();
    const data: ConnectorList = {
      connectors: (response.connectors ?? []).map(item => ({
        id: item.name,
        name: item.display_name || item.name,
        description: item.description || '',
        source: item.source === 'builtin' ? 'BA 内置' : '个人连接',
        status: item.connection?.status === 'connected' ? 'connected' : 'pending',
        how: item.source === 'builtin' ? '公司已开通' : '已添加到 BA',
        authorizeUrl: item.authorization?.url ?? null,
      })),
      fetchedAt: new Date().toISOString(),
      warning: null,
    };
    this.cache.set(memberId, { at: Date.now(), data });
    return data;
  }
}
