
export class Navigation {
  constructor(readonly paUrl: string) {}

  allows(value: string) {
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
      return url.origin === this.paUrl;
    } catch { return false; }
  }
}
