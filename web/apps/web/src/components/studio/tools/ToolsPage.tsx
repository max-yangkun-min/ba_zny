import type { ToolResource } from "@agent/core"

type MockTool = ToolResource & {
  sourceType: "MCP" | "Dify"
  serviceType: "MCP" | "HTTP"
  serviceName: string
  serviceAddress: string
  discoveredTools: {
    name: string
    description: string
  }[]
  healthChecks: {
    state: "healthy" | "unhealthy"
  }[]
}

const MOCK_TOOLS: MockTool[] = [
  {
    id: "tool-mcp-ballistics",
    name: "MCP弹道计算模型",
    description: "面向决策支持的弹道求解工具，提供可定制参数输出。",
    tags: ["mcp", "模拟", "物理模型"],
    type: "tools",
    subtype: "mcp",
    sourceType: "MCP",
    serviceType: "MCP",
    serviceName: "Ballistic MCP Hub",
    serviceAddress: "http://127.0.0.1:8818/mcp/ballistic",
    config: {
      command: "/usr/local/bin/ballistic-server",
      args: ["--model", "v3.2", "--mode", "api"],
      server_url: "http://127.0.0.1:8818/mcp/ballistic",
    },
    discoveredTools: [
      {
        name: "calculate_trajectory",
        description: "输入武器类型与距离后计算弹道轨迹。",
      },
      {
        name: "solve_ballistic",
        description: "基于风向风速计算弹道偏移量，支持单位制转换。",
      },
    ],
    healthChecks: [
      {
        state: "healthy",
      },
      {
        state: "healthy",
      },
    ],
  },
  {
    id: "tool-http-dify-assistant",
    name: "HTTP Dify 营销助手",
    description: "HTTP 对接 Dify 营销助手，支持活动内容生成与投放建议。",
    tags: ["http", "dify", "营销"],
    type: "tools",
    subtype: "http",
    sourceType: "Dify",
    serviceType: "HTTP",
    serviceName: "Dify Marketing Gateway",
    serviceAddress: "https://api.dify.market.example/v1/tools",
    config: {
      openapi_json_path: "/assets/openapi/dify-marketing.json",
      base_url: "https://api.dify.market.example/v1",
      auth_header: "Bearer $DIFY_API_TOKEN",
    },
    discoveredTools: [
      {
        name: "campaign_draft",
        description: "自动生成营销活动初稿。",
      },
      {
        name: "audience_segmentation",
        description: "根据 CRM 标签和日志计算用户分群建议。",
      },
      {
        name: "copy_review",
        description: "对广告文案进行风格与合规性复核。",
      },
    ],
    healthChecks: [
      {
        state: "unhealthy",
      },
      {
        state: "healthy",
      },
    ],
  },
]

function sourceTypeTag(type: "MCP" | "HTTP") {
  return {
    label: type,
    wrapper:
      "border-[hsl(var(--studio-primary))]/35 bg-[hsl(var(--studio-accent))] text-[hsl(var(--studio-primary))]",
  }
}

function healthBadge(state: "healthy" | "unhealthy") {
  if (state === "healthy") {
    return {
      label: "健康",
      dot: "bg-emerald-400",
      wrapper: "border-emerald-400/35 bg-emerald-500/15 text-emerald-200",
    }
  }

  return {
    label: "告警",
    dot: "bg-amber-400",
    wrapper: "border-amber-400/30 bg-amber-500/15 text-amber-200",
  }
}

export function ToolsPage() {
  return (
    <div className="min-h-[calc(100vh-3.5rem)] bg-[hsl(var(--background))] p-6 text-[hsl(var(--foreground))]">
      <div className="rounded-xl border border-white/10 bg-[hsl(var(--card))] p-4">
        <header className="mb-4 flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-white">工具源管理</h2>
          <button
            type="button"
            className="h-9 rounded-md bg-[hsl(var(--studio-primary))] px-3 text-sm font-medium text-[hsl(var(--studio-primary-fg))] transition-colors hover:bg-[hsl(265_70%_50%)]"
          >
            + 新建工具源
          </button>
        </header>

        <div className="grid gap-4 md:grid-cols-3">
          {MOCK_TOOLS.map((tool) => {
            const typeTag = sourceTypeTag(tool.serviceType)
            const latestHealth = tool.healthChecks.at(-1)?.state ?? "unhealthy"
            const health = healthBadge(latestHealth)

            return (
              <article
                key={tool.id}
                className="flex min-h-[200px] flex-col rounded-lg border border-white/12 bg-[hsl(var(--background))] p-4"
              >
                <div className="mb-3 flex items-start justify-between gap-2">
                  <div className="space-y-1">
                    <h3 className="text-sm font-semibold text-white">{tool.name}</h3>
                    <p className="text-xs text-white/65">{tool.description}</p>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${health.wrapper}`}
                  >
                    <span className={`size-2 rounded-full ${health.dot}`} />
                    {health.label}
                  </span>
                </div>

                <span
                  className={`mb-2 inline-flex items-center rounded-full border px-2.5 py-1 text-[11px] ${typeTag.wrapper}`}
                >
                  {typeTag.label}
                </span>

                <div className="mb-2 text-xs text-white/80">服务地址</div>
                <p className="mb-4 break-all text-xs text-white/75">{tool.serviceAddress}</p>

                <p className="mb-1 text-xs text-white/80">已发现工具数量</p>
                <p className="mb-4 text-sm font-semibold text-white">{tool.discoveredTools.length}</p>
              </article>
            )
          })}
        </div>
      </div>
    </div>
  )
}
