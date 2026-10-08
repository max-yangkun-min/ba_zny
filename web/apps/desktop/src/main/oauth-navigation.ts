// These are the authorize paths used by blade-auth-client's two providers.
const authorizePaths = new Set(["/oauth/authorize", "/login/oauth/authorize"])

export class OAuthNavigation {
  private serverOrigin = ""
  private allowedOrigins = new Set<string>()

  allows(url: string, serverUrl: string): boolean {
    try {
      const serverOrigin = new URL(serverUrl).origin
      if (this.serverOrigin !== serverOrigin) {
        this.serverOrigin = serverOrigin
        this.allowedOrigins.clear()
      }
      const parsed = new URL(url)
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
        return false
      }
      // Feishu returns to the already admitted OAuth service, not directly to Blade.
      if (["open.feishu.cn", "accounts.feishu.cn"].includes(parsed.hostname)
        && parsed.pathname === "/open-apis/authen/v1/authorize") {
        return this.allowsFeishuAuthorize(parsed)
      }
      if ([
        "https://passport.feishu.cn/accounts/page/login",
        "https://accounts.feishu.cn/accounts/page/login",
        "https://login.feishu.cn/accounts/trap",
      ].includes(parsed.origin + parsed.pathname)) {
        const redirectUri = parsed.searchParams.get("redirect_uri")
        return Boolean(redirectUri && this.allowsFeishuAuthorize(new URL(redirectUri)))
      }
      if (!authorizePaths.has(parsed.pathname)) {
        return this.allowedOrigins.has(parsed.origin)
      }
      const redirectUri = parsed.searchParams.get("redirect_uri")
      if (!parsed.searchParams.get("client_id") || !redirectUri) {
        return this.allowedOrigins.has(parsed.origin)
      }
      const callback = new URL(redirectUri)
      if (callback.origin !== serverOrigin || callback.pathname !== "/api/auth/oauth/casdoor/callback"
        || callback.username || callback.password) {
        return false
      }
      this.allowedOrigins.add(parsed.origin)
      return true
    } catch {
      return false
    }
  }

  private allowsFeishuAuthorize(parsed: URL): boolean {
    if (!["https://open.feishu.cn", "https://accounts.feishu.cn"].includes(parsed.origin)
      || parsed.pathname !== "/open-apis/authen/v1/authorize"
      || parsed.username || parsed.password) return false
    const redirectUri = parsed.searchParams.get("redirect_uri")
    if (!redirectUri) return false
    const callback = new URL(redirectUri)
    return this.allowedOrigins.has(callback.origin)
      && callback.pathname === "/api/v1/auth/feishu/callback"
      && !callback.username && !callback.password
  }
}
