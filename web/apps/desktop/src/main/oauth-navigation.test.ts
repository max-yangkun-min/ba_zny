import { describe, expect, it } from "vitest"
import { OAuthNavigation } from "./oauth-navigation"

const server = "https://agent.bladeai.com.cn"
const callback = `${server}/api/auth/oauth/casdoor/callback`
function authorize(path: string, redirectUri = callback): string {
  return `https://oauth.bladeai.com.cn${path}?${new URLSearchParams({ client_id: "blade-os", redirect_uri: redirectUri })}`
}

describe("OAuth navigation", () => {
  it.each(["/oauth/authorize", "/login/oauth/authorize"])("keeps %s and its login pages in Electron", (path) => {
    const guard = new OAuthNavigation()
    expect(guard.allows("https://oauth.bladeai.com.cn/login", server)).toBe(false)
    expect(guard.allows(authorize(path), server)).toBe(true)
    expect(guard.allows("https://oauth.bladeai.com.cn/login", server)).toBe(true)
    expect(guard.allows("https://oauth.bladeai.com.cn/oauth/authorize", server)).toBe(true)
    expect(guard.allows("https://external.example/login", server)).toBe(false)
  })

  it.each(["https://other.example/api/auth/oauth/casdoor/callback", `${server}/unrelated`, "invalid"])(
    "rejects an invalid callback before and after admission: %s", (redirectUri) => {
      const guard = new OAuthNavigation()
      expect(guard.allows(authorize("/oauth/authorize", redirectUri), server)).toBe(false)
      expect(guard.allows(authorize("/oauth/authorize"), server)).toBe(true)
      expect(guard.allows(authorize("/oauth/authorize", redirectUri), server)).toBe(false)
    },
  )

  it("does not admit other paths, incomplete requests, or non-HTTP URLs", () => {
    const guard = new OAuthNavigation()
    expect(guard.allows(authorize("/unrelated"), server)).toBe(false)
    expect(guard.allows("https://oauth.bladeai.com.cn/oauth/authorize?client_id=blade-os", server)).toBe(false)
    expect(guard.allows(authorize("/oauth/authorize").replace("https:", "file:"), server)).toBe(false)
    expect(guard.allows("invalid", server)).toBe(false)
  })

  it("clears admitted origins when switching servers", () => {
    const guard = new OAuthNavigation()
    expect(guard.allows(authorize("/oauth/authorize"), server)).toBe(true)
    expect(guard.allows("https://oauth.bladeai.com.cn/login", "https://other.example")).toBe(false)
    expect(guard.allows(authorize("/oauth/authorize"), "https://other.example")).toBe(false)
  })

  it("keeps the full Blade → OAuth → Feishu → OAuth → Blade chain in one session", () => {
    const guard = new OAuthNavigation()
    const feishu = `https://open.feishu.cn/open-apis/authen/v1/authorize?${new URLSearchParams({
      app_id: "test", redirect_uri: "https://oauth.bladeai.com.cn/api/v1/auth/feishu/callback",
    })}`
    const passport = `https://passport.feishu.cn/accounts/page/login?${new URLSearchParams({ redirect_uri: feishu })}`
    expect(guard.allows(passport, server)).toBe(false)
    expect(guard.allows(feishu, server)).toBe(false)
    expect(guard.allows(authorize("/oauth/authorize"), server)).toBe(true)
    expect(guard.allows("https://oauth.bladeai.com.cn/api/v1/auth/feishu/authorize", server)).toBe(true)
    expect(guard.allows(feishu, server)).toBe(true)
    expect(guard.allows(passport, server)).toBe(true)
    expect(guard.allows(passport.replace("passport.feishu.cn", "accounts.feishu.cn"), server)).toBe(true)
    expect(guard.allows(passport.replace("passport.feishu.cn/accounts/page/login", "login.feishu.cn/accounts/trap"), server)).toBe(true)
    expect(guard.allows(feishu.replace("open.feishu.cn", "accounts.feishu.cn"), server)).toBe(true)
    expect(guard.allows("https://oauth.bladeai.com.cn/api/v1/auth/feishu/callback?code=test", server)).toBe(true)
    // Blade itself is admitted by the same-origin check in index.ts.
    expect(new URL(callback).origin).toBe(new URL(server).origin)
    expect(guard.allows("https://external.example/", server)).toBe(false)
    expect(guard.allows(feishu, "https://other.example")).toBe(false)
  })

  it.each([
    "https://other.example/api/v1/auth/feishu/callback",
    `${server}/api/v1/auth/feishu/callback`,
    "https://oauth.bladeai.com.cn/wrong",
    "https://user:password@oauth.bladeai.com.cn/api/v1/auth/feishu/callback",
    "invalid",
  ])("rejects the Feishu authorization with callback %s", (redirectUri) => {
    const guard = new OAuthNavigation()
    guard.allows(authorize("/oauth/authorize"), server)
    expect(guard.allows(`https://open.feishu.cn/open-apis/authen/v1/authorize?${new URLSearchParams({ redirect_uri: redirectUri })}`, server)).toBe(false)
  })

  it.each([
    "http://open.feishu.cn/open-apis/authen/v1/authorize",
    "https://open.feishu.cn:8443/open-apis/authen/v1/authorize",
    "https://open.feishu.cn/unrelated",
    "https://accounts.feishu.cn/unrelated",
    "https://open.feishu.cn.evil.example/open-apis/authen/v1/authorize",
  ])("does not expand Feishu admission to %s", (url) => {
    const guard = new OAuthNavigation()
    guard.allows(authorize("/oauth/authorize"), server)
    expect(guard.allows(`${url}?${new URLSearchParams({ redirect_uri: "https://oauth.bladeai.com.cn/api/v1/auth/feishu/callback" })}`, server)).toBe(false)
  })


  it.each([
    "https://external.example/login",
    "https://open.feishu.cn/open-apis/authen/v1/authorize?redirect_uri=https://other.example/api/v1/auth/feishu/callback",
    "https://user:password@open.feishu.cn/open-apis/authen/v1/authorize?redirect_uri=https://oauth.bladeai.com.cn/api/v1/auth/feishu/callback",
    "invalid",
  ])("rejects Feishu login with an unrelated nested return URL: %s", (redirectUri) => {
    const guard = new OAuthNavigation()
    guard.allows(authorize("/oauth/authorize"), server)
    for (const endpoint of [
      "https://passport.feishu.cn/accounts/page/login",
      "https://accounts.feishu.cn/accounts/page/login",
      "https://login.feishu.cn/accounts/trap",
    ]) {
      expect(guard.allows(`${endpoint}?${new URLSearchParams({ redirect_uri: redirectUri })}`, server)).toBe(false)
    }
  })

})
