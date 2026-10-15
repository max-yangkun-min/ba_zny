import type { BladeRuntime } from './blade.js';
import type { Store } from './store.js';

/** Display data is refreshed without rewriting the separately managed login token. */
export class ProfileService {
  constructor(private store: Store, private blade: BladeRuntime) {}
  async refresh(owner: string) {
    try {
      const identity = await this.blade.client(owner).auth.getMe({ signal: AbortSignal.timeout(2000) });
      if (identity.id !== owner) throw new Error('用户身份不匹配');
      const previous = this.store.profile(owner);
      this.store.updateProfile({ id: owner, name: identity.display_name?.trim() || previous.name,
        avatar: identity.avatar_url === undefined ? previous.avatar : identity.avatar_url });
      return { ...this.store.profile(owner), isAdmin: identity.is_admin === true };
    } catch {
      return { ...this.store.profile(owner), isAdmin: false };
    }
  }
}
