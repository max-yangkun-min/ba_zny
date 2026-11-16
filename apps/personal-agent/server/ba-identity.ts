import { createHash } from 'node:crypto';
import type { Config } from './config.js';

const CACHE_TTL_MS = 30_000;
const CACHE_LIMIT = 500;

/**
 * 让 PA 确认调用方持有一张有效的 BA 凭据、以及它属于哪个用户。
 *
 * 用户在工作台勾选「由我的 PA 管理」后，组织智能体直接带自己那张 BA 凭据来
 * 调 PA；PA 不存那枚凭据，只拿它问 BA `/api/auth/me`，按结果把操作记到对应用户
 * 名下。同一枚凭据 30 秒内不重复问 BA，撤销量级内的延迟可以接受。
 */
export interface BaUserIdentity { id: string; name: string }

export class BaIdentity {
  private readonly cache = new Map<string, { identity: BaUserIdentity; expiresAt: number }>();

  constructor(private readonly config: Config, private readonly fetchImpl: typeof fetch = fetch) {}

  async identity(authorization: string | undefined): Promise<BaUserIdentity | null> {
    const token = (authorization ?? '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return null;
    const cacheKey = createHash('sha256').update(token).digest('hex');
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.identity;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.config.baUrl.replace(/\/$/, '')}/api/auth/me`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      return null;
    }
    if (!response.ok) return null;
    const body = await response.json().catch(() => null) as { id?: unknown; display_name?: unknown; username?: unknown } | null;
    const id = typeof body?.id === 'string' && body.id ? body.id : null;
    if (!id) return null;
    const name = (typeof body?.display_name === 'string' && body.display_name.trim())
      || (typeof body?.username === 'string' && body.username.trim()) || id;
    const identity = { id, name };
    if (this.cache.size >= CACHE_LIMIT) this.cache.clear();
    this.cache.set(cacheKey, { identity, expiresAt: Date.now() + CACHE_TTL_MS });
    return identity;
  }
}
