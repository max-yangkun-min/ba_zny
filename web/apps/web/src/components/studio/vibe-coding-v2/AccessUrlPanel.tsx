import { sessionsApi } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { Copy, ExternalLink, Loader2 } from "lucide-react"
import { toast } from "sonner"

interface AccessUrlPanelProps {
  sessionId: string
}

function accessUrl(hostPort: number): string {
  const hostname = window.location.hostname || "localhost"
  return `http://${hostname}:${hostPort}`
}

export function AccessUrlPanel({ sessionId }: AccessUrlPanelProps) {
  const { data: session, isLoading } = useQuery({
    queryKey: ["vibe-coding-v2-access-urls", sessionId],
    queryFn: ({ signal }) => sessionsApi.getSession(sessionId, { signal }),
    refetchInterval: 8000,
  })
  const ports = session?.ports ?? []

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
        <Loader2 size={16} className="mr-2 animate-spin" />
        加载访问地址中...
      </div>
    )
  }

  return (
    <div className="h-full overflow-y-auto bg-[hsl(var(--background))] p-4">
      <div className="mx-auto max-w-2xl">
        <div className="mb-4">
          <h2 className="text-sm font-semibold text-[hsl(var(--foreground))]">应用访问地址</h2>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            服务启动后，用下面的地址在浏览器中打开应用。
          </p>
        </div>
        {ports.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[hsl(var(--border))] p-5 text-sm text-[hsl(var(--muted-foreground))]">
            当前会话还没有分配应用端口。
          </div>
        ) : (
          <div className="space-y-2">
            {ports.map((port) => {
              const url = accessUrl(port.host_port)
              return (
                <div
                  key={`${port.container_port}:${port.host_port}`}
                  className="flex items-center justify-between gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-3"
                >
                  <div className="min-w-0">
                    <div className="text-xs text-[hsl(var(--muted-foreground))]">
                      容器端口 {port.container_port}
                    </div>
                    <a
                      href={url}
                      target="_blank"
                      rel="noreferrer"
                      className="mt-1 block truncate text-sm font-medium text-[hsl(var(--primary))] hover:underline"
                    >
                      {url}
                    </a>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      className="rounded-md p-2 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                      title="复制地址"
                      onClick={async () => {
                        await navigator.clipboard.writeText(url)
                        toast.success("已复制访问地址")
                      }}
                    >
                      <Copy size={15} />
                    </button>
                    <a
                      href={url}
                      target="_blank"
                      rel="noreferrer"
                      className="rounded-md p-2 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                      title="打开地址"
                    >
                      <ExternalLink size={15} />
                    </a>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
