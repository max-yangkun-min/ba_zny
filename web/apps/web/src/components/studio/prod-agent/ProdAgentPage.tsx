import {
  type MulticaAgent,
  type MulticaRuntime,
  prodSolutionApi,
} from "@blade-hq/agent-kit/react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { X } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { useLocation, useRoute } from "wouter"
import { StudioSharedSidebar } from "../StudioSharedSidebar"

function prettyJson(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

export function ProdAgentPage() {
  const [matched, params] = useRoute("/studio/prod_agents/:agentId")
  const routeAgentId = matched ? params?.agentId ?? "" : ""
  const [, setLocation] = useLocation()

  const queryClient = useQueryClient()
  const [name, setName] = useState("代码审查助手")
  const [runtimeId, setRuntimeId] = useState("")
  const [instructions, setInstructions] = useState("你是代码审查智能体，优先关注 bug 和测试缺失")
  const [visibility, setVisibility] = useState("workspace")
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [includeArchived, setIncludeArchived] = useState(false)

  const runtimeQuery = useQuery({
    queryKey: ["prod-agents", "runtimes"],
    queryFn: () => prodSolutionApi.listAgentRuntimes(),
  })
  const agentListQuery = useQuery({
    queryKey: ["prod-agents", "list", includeArchived],
    queryFn: () => prodSolutionApi.listAgents(includeArchived),
  })
  const agentDetailQuery = useQuery({
    enabled: routeAgentId.trim().length > 0,
    queryKey: ["prod-agents", "detail", routeAgentId],
    queryFn: () => prodSolutionApi.getAgent(routeAgentId),
  })

  const bladeaiRuntimes = useMemo(() => {
    const all = runtimeQuery.data ?? []
    return all.filter((item) => String(item.name ?? "").toLowerCase().includes("bladeai"))
  }, [runtimeQuery.data])
  const bladeaiRuntimeIdSet = useMemo(() => new Set(bladeaiRuntimes.map((item) => item.id)), [bladeaiRuntimes])
  const needRuntimeSelect = bladeaiRuntimes.length > 1
  const bladeaiAgents = useMemo(() => {
    const all = agentListQuery.data ?? []
    return all.filter((item) => {
      const runtimeId = typeof item.runtime_id === "string" ? item.runtime_id : ""
      return bladeaiRuntimeIdSet.has(runtimeId)
    })
  }, [agentListQuery.data, bladeaiRuntimeIdSet])

  useEffect(() => {
    if (!runtimeId && bladeaiRuntimes.length > 0) {
      setRuntimeId(bladeaiRuntimes[0].id)
    }
  }, [runtimeId, bladeaiRuntimes])

  const createMutation = useMutation({
    mutationFn: () =>
      prodSolutionApi.createAgent({
        name: name.trim(),
        runtime_id: runtimeId.trim(),
        instructions: instructions.trim() || undefined,
        visibility: visibility.trim() || "workspace",
      }),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ["prod-agents", "list"] })
      if (typeof created.id === "string") {
        setShowCreateDialog(false)
        setLocation(`/studio/prod_agents/${created.id}`)
      }
    },
  })

  return (
    <div className="studio flex h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <StudioSharedSidebar
        activeKey="agent"
        onGoSolution={() => setLocation("/studio/prod_solution/")}
        onGoAgent={() => setLocation("/studio/prod_agents")}
      />
      <section className="flex-1 overflow-hidden p-5">
        <div className="h-full grid grid-cols-1 gap-4 lg:grid-cols-[minmax(220px,280px)_minmax(600px,1fr)]">
          <div className="min-h-0 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
            <div className="mb-3 flex items-center justify-between">
              <div className="text-sm font-medium">智能体列表</div>
              <button
                type="button"
                className="rounded bg-[hsl(var(--primary))] px-3 py-1.5 text-xs text-[hsl(var(--primary-foreground))]"
                onClick={() => setShowCreateDialog(true)}
              >
                创建智能体
              </button>
            </div>
            <label className="mb-2 flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
              <input type="checkbox" checked={includeArchived} onChange={(e) => setIncludeArchived(e.target.checked)} />
              包含归档
            </label>
            {agentListQuery.isLoading ? (
              <div className="text-xs text-[hsl(var(--muted-foreground))]">加载中...</div>
            ) : agentListQuery.isError ? (
              <div className="text-xs text-red-500">{agentListQuery.error.message}</div>
            ) : bladeaiAgents.length === 0 ? (
              <div className="text-xs text-[hsl(var(--muted-foreground))]">暂无 bladeai 运行时智能体</div>
            ) : (
              <div className="max-h-full overflow-y-auto space-y-2 pr-1">
                {bladeaiAgents.map((item: MulticaAgent) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`w-full rounded border px-2 py-2 text-left text-xs hover:bg-[hsl(var(--muted)/0.4)] ${
                      routeAgentId === item.id ? "border-[hsl(var(--primary))]" : ""
                    }`}
                    onClick={() => setLocation(`/studio/prod_agents/${item.id}`)}
                  >
                    <div className="font-medium">{String(item.name ?? item.id)}</div>
                    <div className="truncate text-[hsl(var(--muted-foreground))]">{item.id}</div>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="min-h-0 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
            <div className="mb-2 text-sm font-medium">智能体详情</div>
            {agentDetailQuery.isLoading ? (
              <div className="text-xs text-[hsl(var(--muted-foreground))]">加载中...</div>
            ) : agentDetailQuery.isError ? (
              <div className="text-xs text-red-500">{agentDetailQuery.error.message}</div>
            ) : agentDetailQuery.data ? (
              <pre className="max-h-full overflow-auto rounded bg-[hsl(var(--muted)/0.35)] p-3 text-xs">
                {prettyJson((agentDetailQuery.data as Record<string, unknown>).custom_env ?? {})}
              </pre>
            ) : (
              <div className="text-xs text-[hsl(var(--muted-foreground))]">请选择一个智能体查看 custom_env。</div>
            )}
          </div>
        </div>
      </section>

      {showCreateDialog ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4">
          <div className="w-full max-w-lg rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-medium">创建智能体</h2>
              <button
                type="button"
                className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                onClick={() => setShowCreateDialog(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="mt-4 space-y-3">
              <div>
                <span className="mb-1 block text-sm">名称</span>
                <input className="w-full rounded border px-3 py-2 text-sm" value={name} onChange={(e) => setName(e.target.value)} />
              </div>
              {needRuntimeSelect ? (
                <div>
                  <span className="mb-1 block text-sm">运行时（仅 bladeai）</span>
                  <select className="w-full rounded border px-3 py-2 text-sm" value={runtimeId} onChange={(e) => setRuntimeId(e.target.value)}>
                    {bladeaiRuntimes.map((item: MulticaRuntime) => (
                      <option key={item.id} value={item.id}>{String(item.name ?? item.id)} ({item.id})</option>
                    ))}
                  </select>
                </div>
              ) : (
                <div className="rounded border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.2)] px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
                  运行时：{runtimeId || "未发现 bladeai runtime，请先检查 runtime 配置"}
                </div>
              )}
              <div>
                <span className="mb-1 block text-sm">指令</span>
                <textarea className="w-full rounded border px-3 py-2 text-sm" rows={3} value={instructions} onChange={(e) => setInstructions(e.target.value)} />
              </div>
              <div>
                <span className="mb-1 block text-sm">可见性</span>
                <select className="w-full rounded border px-3 py-2 text-sm" value={visibility} onChange={(e) => setVisibility(e.target.value)}>
                  <option value="workspace">workspace</option>
                  <option value="private">private</option>
                  <option value="public">public</option>
                </select>
              </div>
              {createMutation.isError ? (
                <div className="text-xs text-red-500">{createMutation.error.message}</div>
              ) : null}
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" className="rounded border px-4 py-2 text-sm" onClick={() => setShowCreateDialog(false)}>
                取消
              </button>
              <button
                type="button"
                className="rounded bg-[hsl(var(--primary))] px-4 py-2 text-sm text-[hsl(var(--primary-foreground))] disabled:opacity-50"
                disabled={createMutation.isPending || !name.trim() || !runtimeId.trim()}
                onClick={() => createMutation.mutate()}
              >
                {createMutation.isPending ? "创建中..." : "确认创建"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
