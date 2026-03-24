import { useConfigStore } from "@/stores/config-store"
import { useAuthStore } from "@agent/core"
import { Settings, Zap } from "lucide-react"
import { useEffect, useState } from "react"

export function LoginPage() {
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [isRegister, setIsRegister] = useState(false)
  const [showServerConfig, setShowServerConfig] = useState(false)
  const configBackendUrl = useConfigStore((s) => s.backendUrl)
  const configInitialized = useConfigStore((s) => s.initialized)
  const [backendUrl, setBackendUrl] = useState(configBackendUrl)
  const { login, register, loading, error } = useAuthStore()

  // Sync input when config store finishes loading (e.g. from WebDAV)
  useEffect(() => {
    if (configInitialized) {
      setBackendUrl(configBackendUrl)
    }
  }, [configInitialized, configBackendUrl])

  const applyBackendUrl = () => {
    useConfigStore.getState().setBackendUrl(backendUrl.replace(/\/$/, ""))
  }

  const applyDisabled = loading || !configInitialized

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isRegister) {
      await register(username, password)
    } else {
      await login(username, password)
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-[hsl(var(--background))]">
      <div className="w-full max-w-sm space-y-6 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-8">
        <div className="flex flex-col items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[hsl(var(--primary))]">
            <Zap size={18} className="text-[hsl(var(--primary-foreground))]" fill="currentColor" />
          </div>
          <h1 className="text-xl font-semibold text-[hsl(var(--foreground))]">
            {isRegister ? "创建账号" : "登录 Blade"}
          </h1>
        </div>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="username"
              className="text-xs font-medium text-[hsl(var(--muted-foreground))]"
            >
              用户名
            </label>
            <input
              id="username"
              type="text"
              placeholder="输入用户名"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--input))] px-3 py-2.5 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] focus:border-[hsl(var(--ring))] focus:outline-none"
              required
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="password"
              className="text-xs font-medium text-[hsl(var(--muted-foreground))]"
            >
              密码
            </label>
            <input
              id="password"
              type="password"
              placeholder="输入密码"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--input))] px-3 py-2.5 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] focus:border-[hsl(var(--ring))] focus:outline-none"
              required
            />
          </div>
          {error && (
            <p className="rounded-lg bg-[hsl(var(--destructive)/0.1)] px-3 py-2 text-sm text-[hsl(var(--destructive))]">
              {error}
            </p>
          )}
          <button
            type="submit"
            disabled={loading}
            className="rounded-lg bg-[hsl(var(--primary))] px-3 py-2.5 text-sm font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {loading ? "处理中..." : isRegister ? "注册" : "登录"}
          </button>
          <button
            type="button"
            onClick={() => setIsRegister(!isRegister)}
            className="text-sm text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
          >
            {isRegister ? "已有账号？去登录" : "没有账号？去注册"}
          </button>
        </form>

        <div className="border-t border-[hsl(var(--border))] pt-4">
          <button
            type="button"
            onClick={() => setShowServerConfig(!showServerConfig)}
            className="flex w-full items-center justify-center gap-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
          >
            <Settings size={12} />
            服务器配置
          </button>
          {showServerConfig && (
            <div className="mt-3 flex flex-col gap-2">
              <label
                htmlFor="backendUrl"
                className="text-xs font-medium text-[hsl(var(--muted-foreground))]"
              >
                后端地址
              </label>
              <div className="flex gap-2">
                <input
                  id="backendUrl"
                  type="url"
                  placeholder="例如 https://api.example.com"
                  value={backendUrl}
                  onChange={(e) => setBackendUrl(e.target.value)}
                  className="min-w-0 flex-1 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--input))] px-3 py-2 text-xs text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] focus:border-[hsl(var(--ring))] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={applyBackendUrl}
                  disabled={applyDisabled}
                  className="shrink-0 rounded-lg bg-[hsl(var(--secondary))] px-3 py-2 text-xs font-medium text-[hsl(var(--secondary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  应用
                </button>
              </div>
              <p className="text-[10px] text-[hsl(var(--muted-foreground))]">
                填写后端服务的完整地址（含协议），留空则使用当前域名
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
