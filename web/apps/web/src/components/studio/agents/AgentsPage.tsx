import type { AgentResource } from "@agent/core"

const MOCK_AGENTS: AgentResource[] = [
  {
    id: "agent-mcp-general",
    name: "MCP 智能体",
    description: "对接 MCP 接口的通用智能体，支持工具编排和状态回传。",
    tags: ["mcp", "工具编排", "自动化"],
    type: "agent",
    subtype: "mcp",
    config: {
      server_url: "http://127.0.0.1:8900/agent/mcp",
      api_version: "v1",
      token_required: true,
      features: ["workflow", "monitor", "report"],
    },
  },
  {
    id: "agent-http-sales",
    name: "HTTP 智能体",
    description: "基于 HTTP 网关暴露的业务智能体，用于客服与销售协同。",
    tags: ["http", "客服", "工作流"],
    type: "agent",
    subtype: "http",
    config: {
      endpoint: "https://agent.example.com/api/v1/run",
      auth: "Bearer $AGENT_API_TOKEN",
      timeout_ms: 15000,
      retry: 3,
    },
  },
]

function typeTag(type: string) {
  return {
    label: type.toUpperCase(),
    wrapper:
      "border-[hsl(var(--studio-primary))]/35 bg-[hsl(var(--studio-accent))] text-[hsl(var(--studio-primary))]",
  }
}

function connectionStatus() {
  return {
    label: "健康",
    dot: "bg-emerald-400",
    wrapper: "border-emerald-400/35 bg-emerald-500/15 text-emerald-200",
  }
}

function endpoint(config: AgentResource["config"]): string {
  if (typeof config !== "object" || config === null) return "未配置"
  const endpoint = (config as { server_url?: string; endpoint?: string }).server_url
    ?? (config as { endpoint?: string }).endpoint
  return endpoint ?? "未配置"
}

export function AgentsPage() {
  const status = connectionStatus()

  return (
    <div className="min-h-[calc(100vh-3.5rem)] bg-[hsl(var(--background))] p-6 text-[hsl(var(--foreground))]">
      <div className="rounded-xl border border-white/10 bg-[hsl(var(--card))] p-4">
        <header className="mb-4 flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-white">智能体管理</h2>
          <button
            type="button"
            className="h-9 rounded-md bg-[hsl(var(--studio-primary))] px-3 text-sm font-medium text-[hsl(var(--studio-primary-fg))] transition-colors hover:bg-[hsl(265_70%_50%)]"
          >
            + 新建智能体
          </button>
        </header>

        <div className="grid gap-4 md:grid-cols-3">
          {MOCK_AGENTS.map((agent) => {
            const type = typeTag(agent.subtype)
            const endpointAddress = endpoint(agent.config)

            return (
              <article
                key={agent.id}
                className="flex min-h-[200px] flex-col rounded-lg border border-white/12 bg-[hsl(var(--background))] p-4"
              >
                <div className="mb-3 flex items-start justify-between gap-2">
                  <div className="space-y-1">
                    <h3 className="text-sm font-semibold text-white">{agent.name}</h3>
                    <p className="text-xs text-white/65">{agent.description}</p>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${status.wrapper}`}
                  >
                    <span className={`size-2 rounded-full ${status.dot}`} />
                    {status.label}
                  </span>
                </div>

                <span
                  className={`mb-2 inline-flex items-center rounded-full border px-2.5 py-1 text-[11px] ${type.wrapper}`}
                >
                  {type.label}
                </span>

                <div className="text-xs text-white/75">端点地址</div>
                <p className="break-all text-xs text-white/85">{endpointAddress}</p>
              </article>
            )
          })}
        </div>
      </div>
    </div>
  )
}
