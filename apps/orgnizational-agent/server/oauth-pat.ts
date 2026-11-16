import type { Config } from './config.js';
import type { Store } from './store.js';

/** 这个应用自己创建的 Key 名字，便于用户在 BA 的 API Key 列表里认出来。 */
export const OA_KEY_NAME = '组织智能体团队接入';

interface ApiKeyRow {
  id?: string;
  name?: string;
  plaintext?: string;
  readonly?: boolean;
}

/**
 * 团队接口要的是 blade-oauth 的 PAT；OA 登录只拿到 BA 封装的 purpose 凭据，
 * OAuth 解不开，所以直接拿去调会 401。
 *
 * BA 的 API Key 接口能把它换成 OAuth 认的 `sk-blade-v3-` PAT（BA 解开封装后
 * 用自己的服务身份代调 OAuth）。这里只取一份缓存到 members.oauth_token：
 * 先复用用户已有的系统默认 Key，没有再建一个带本应用名字的 Key。
 *
 * 这把 PAT 和 BA 凭据同等级，属于用户本人；只存在服务端加密列里，不下发浏览器。
 */
export class OAuthPatProvider {
  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async token(memberId: string, refresh = false): Promise<string> {
    const saved = refresh ? '' : this.store.oauthToken(memberId);
    if (saved) return saved;
    const token = await this.exchange(memberId, refresh ? this.store.oauthToken(memberId) : '');
    this.store.setOauthToken(memberId, token);
    return token;
  }

  private async exchange(memberId: string, avoid: string): Promise<string> {
    const baToken = this.store.token(memberId);
    const keys = await this.call<ApiKeyRow[]>(memberId, baToken, 'GET', '/api/user/api-keys/');
    const candidates = keys.filter(key => key.plaintext?.startsWith('sk-blade-v3-') && key.plaintext !== avoid);
    const preferred = candidates.find(key => key.name === OA_KEY_NAME)
      ?? candidates.find(key => key.readonly)
      ?? candidates[0];
    if (preferred?.plaintext) return preferred.plaintext;
    const created = await this.call<{ key?: ApiKeyRow; plaintext?: string }>(memberId, baToken, 'POST', '/api/user/api-keys/', { name: OA_KEY_NAME });
    if (!created.plaintext?.startsWith('sk-blade-v3-')) throw new Error('团队服务凭据没有取到，请稍后重试');
    return created.plaintext;
  }

  private async call<T>(memberId: string, token: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const base = this.config.baUrl.replace(/\/$/, '');
    const response = await this.fetchImpl(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 401) {
      // 连 BA 都不认这张凭据：这是登录过期，不是团队服务的问题。
      this.store.setOauthToken(memberId, '');
      throw new Error('登录已过期，请重新登录');
    }
    if (!response.ok) throw new Error(`团队凭据暂时取不到（${response.status}）`);
    return await response.json() as T;
  }
}
