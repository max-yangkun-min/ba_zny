// BA 平台访问令牌（PAT）的本地存取。
//
// 鉴权优先级：localStorage（用户在界面里填的）> 构建期 .env 注入的 VITE_BLADE_AGENT_TOKEN。
// 部署到 BA 平台时两者都可留空，后端会自动注入 cookie 鉴权。

const STORAGE_KEY = "blade_agent_token"

const ENV_TOKEN = (import.meta.env.VITE_BLADE_AGENT_TOKEN ?? "").trim()

export function getStoredToken(): string {
  try {
    return (localStorage.getItem(STORAGE_KEY) ?? "").trim()
  } catch {
    return ""
  }
}

export function setStoredToken(token: string): void {
  try {
    const value = token.trim()
    if (value) {
      localStorage.setItem(STORAGE_KEY, value)
    } else {
      localStorage.removeItem(STORAGE_KEY)
    }
  } catch {
    // localStorage 不可用时静默忽略（如隐私模式）
  }
}

// 实际生效的 token：本地存储优先，回退到构建期环境变量。
export function getEffectiveToken(): string {
  return getStoredToken() || ENV_TOKEN
}
