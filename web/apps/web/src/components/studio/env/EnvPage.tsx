import type { EnvVariable } from "@agent/core"

const MOCK_ENV_VARIABLES: EnvVariable[] = [
  {
    key: "OPENAI_API_KEY",
    value: "sk-openai-********************************",
    is_secret: true,
  },
  {
    key: "DATABASE_HOST",
    value: "192.168.1.100",
    is_secret: false,
  },
  {
    key: "DIFY_BASE_URL",
    value: "https://dify.example.com/api",
    is_secret: false,
  },
]

function maskValue(value: string, secret?: boolean) {
  if (!secret) return value
  return "***"
}

export function EnvPage() {
  return (
    <div className="min-h-[calc(100vh-3.5rem)] bg-[hsl(var(--background))] p-6 text-[hsl(var(--foreground))]">
      <div className="rounded-xl border border-white/10 bg-[hsl(var(--card))]">
        <header className="flex items-center justify-between gap-3 border-b border-white/10 p-4">
          <h2 className="text-sm font-semibold text-white">环境变量</h2>
          <button
            type="button"
            className="h-9 rounded-md bg-[hsl(var(--studio-primary))] px-3 text-sm font-medium text-[hsl(var(--studio-primary-fg))] transition-colors hover:bg-[hsl(265_70%_50%)]"
          >
            + 新增变量
          </button>
        </header>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-white/10 text-white/60">
                <th className="px-4 py-3 font-medium">变量名</th>
                <th className="px-4 py-3 font-medium">值</th>
                <th className="px-4 py-3 font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {MOCK_ENV_VARIABLES.map((item) => (
                <tr
                  key={item.key}
                  className="border-b border-white/10 last:border-b-0"
                >
                  <td className="px-4 py-3 text-white">{item.key}</td>
                  <td className="px-4 py-3 text-white break-all">
                    <span className="rounded-md bg-white/5 px-2 py-1">
                      {maskValue(item.value, item.is_secret)}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        className="rounded-md border border-white/20 px-2.5 py-1 text-xs text-white/75 transition-colors hover:bg-white/5"
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        className="rounded-md border border-rose-400/35 px-2.5 py-1 text-xs text-rose-300 transition-colors hover:bg-rose-500/10"
                      >
                        删除
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
