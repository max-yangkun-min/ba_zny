import { OAuthNavigation } from '@agent/desktop/oauth-navigation';

export class Navigation {
  private oauth = new OAuthNavigation();
  constructor(readonly paUrl: string, readonly baUrl: string) {}

  allows(value: string) {
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
      return url.origin === this.paUrl || url.origin === this.baUrl || this.oauth.allows(value, this.baUrl);
    } catch { return false; }
  }
}
