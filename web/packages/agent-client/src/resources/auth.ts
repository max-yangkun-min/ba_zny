import type { BladeClient } from "../blade-client"
import type { LoginOptions, LoginResult } from "../auth-login"

export interface UserInfo {
  id: string
  username: string
  display_name?: string | null
  avatar_url: string | null
  token: string
  auth_type: "casdoor"
  is_admin?: boolean
}

export interface ProvidersResponse {
  providers: Array<{
    name: string
    authorize_url: string
  }>
  password_enabled: boolean
}

export class AuthResource {
  constructor(private client: BladeClient) {}

  /**
   * 弹窗授权登录（浏览器专用）：弹出后端授权页，用户点击"许可授权"后
   * 自动取得 PAT 并热挂载到当前 client。等价于 client.login()。
   */
  login(options?: LoginOptions): Promise<LoginResult> {
    return this.client.login(options)
  }

  /** 清除 login() 存储的令牌。 */
  logoutToken(): void {
    this.client.logoutToken()
  }

  getProviders(): Promise<ProvidersResponse> {
    return this.client.json("GET", "/api/auth/providers")
  }

  getMe(): Promise<UserInfo> {
    return this.client.json("GET", "/api/auth/me")
  }

  logout(): Promise<{ logout_url: string }> {
    return this.client.json("POST", "/api/auth/logout")
  }
}
