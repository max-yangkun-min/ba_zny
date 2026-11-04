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

/** Managed execution account; its opaque ID belongs to the identity service. */
export interface Subaccount {
  id: string
  name: string
  avatar_url: string
  status: string
}

export interface ProvidersResponse {
  providers: Array<{
    name: string
    authorize_url: string
  }>
  password_enabled: boolean
}

export interface ExchangeCodeParams {
  /** 原生客户端浏览器回传使用的 S256 PKCE 校验。 */
  codeVerifier?: string
  androidApp?: "ba" | "pa"
  desktopApp?: "ba" | "pa"
  /** 桌面主进程监听的完整回环 URI，必须与授权时一致。 */
  callbackUri?: string
  /** 授权回调页 postMessage 回来的一次性 code。 */
  code: string
  /** 发起授权时用的 state，必须原样传回。 */
  state: string
  /** 发起授权的页面 origin，要和 authorize 时传的 `client_origin` 完全一致。 */
  clientOrigin: string
}

export interface ExchangeCodeResult {
  access_token: string
  token_type: string
  user: {
    id: string
    username: string
    display_name: string
    avatar_url: string | null
  }
}

export class AuthResource {
  constructor(private client: BladeClient) {}

  subaccounts(): Promise<{ items: Subaccount[] }> {
    return this.client.json("GET", "/api/auth/subaccounts")
  }

  createSubaccount(name: string, requestId: string): Promise<Subaccount> {
    return this.client.json("POST", "/api/auth/subaccounts", { name, request_id: requestId })
  }

  /** Server-side only: keep the returned execution credential out of the UI. */
  subaccountCredential(id: string): Promise<{ account: Subaccount; access_token: string }> {
    return this.client.json("POST", `/api/auth/subaccounts/${encodeURIComponent(id)}/credential`, {})
  }

  /**
   * 弹窗授权登录（浏览器专用）：弹出后端授权页，用户点击"许可授权"后
   * 自动取得 PAT 并热挂载到当前 client。等价于 client.login()。
   */
  login(options?: LoginOptions): Promise<LoginResult> {
    return this.client.login(options)
  }

  /**
   * 用一次性 code 换 PAT。给**服务端**用：浏览器把 code 交给你自己的后端，
   * 后端换到的 PAT 不进浏览器。浏览器里直接用 `login()` 就够了。
   *
   * 服务端调用时会自己补上 `Origin` 头（浏览器会自动带，服务端不会，缺了
   * 后端报 `missing_request_origin`）。
   */
  exchangeCode(params: ExchangeCodeParams): Promise<ExchangeCodeResult> {
    return this.client.jsonFromInit("/api/auth/sdk/token", {
      method: "POST",
      headers: { Origin: params.clientOrigin },
      body: JSON.stringify({
        code: params.code,
        ...(params.codeVerifier ? { code_verifier: params.codeVerifier, android_app: params.androidApp, desktop_app: params.desktopApp, callback_uri: params.callbackUri } : {}),
        state: params.state,
        client_origin: params.clientOrigin,
      }),
    })
  }

  /** 清除 login() 存储的令牌。 */
  logoutToken(): void {
    this.client.logoutToken()
  }

  getProviders(): Promise<ProvidersResponse> {
    return this.client.json("GET", "/api/auth/providers")
  }

  getMe(options: { signal?: AbortSignal } = {}): Promise<UserInfo> {
    return this.client.jsonFromInit("/api/auth/me", { signal: options.signal })
  }

  logout(): Promise<{ logout_url: string }> {
    return this.client.json("POST", "/api/auth/logout")
  }
}
