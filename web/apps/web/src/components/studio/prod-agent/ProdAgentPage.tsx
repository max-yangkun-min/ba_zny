import { type ProdAgentRecord, prodSolutionApi } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { useQuery } from "@tanstack/react-query"
import { useEffect, useMemo, useState } from "react"
import { useLocation, useRoute } from "wouter"
import { StudioSharedSidebar } from "../StudioSharedSidebar"
import { SkillsPage } from "../skills/SkillsPage"
import { AgentDetailPanel, type AgentDetailTab, isGeneralAssistant } from "./AgentDetailPanel"
import { AgentEditorDialog } from "./AgentEditorDialog"
import { ProdAgentDesignPage } from "./ProdAgentDesignPage"
import { useAgentForm } from "./use-agent-form"

export function ProdAgentPage() {
  const [matched, params] = useRoute("/studio/prod_agents/:agentId")
  const routeAgentId = matched ? params?.agentId ?? "" : ""
  const isVirtualPanelRoute =
    routeAgentId === "skills" || routeAgentId === "design" || routeAgentId === "users" || routeAgentId === "workspaces"
  const [, setLocation] = useLocation()

  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [editingRecordId, setEditingRecordId] = useState<string | null>(null)
  const [activePanel, setActivePanel] = useState<"agent" | "user" | "skill" | "design">("agent")
  const [activeDetailTab, setActiveDetailTab] = useState<AgentDetailTab>("info")

  const catalogQuery = useQuery({
    queryKey: queryKeys.prodAgents.catalogSolutions,
    queryFn: () => prodSolutionApi.listProdAgentCatalogSolutions(),
  })
  const runtimeQuery = useQuery({
    queryKey: queryKeys.prodAgents.runtimes,
    queryFn: () => prodSolutionApi.listAgentRuntimes(),
  })
  const agentListQuery = useQuery({
    queryKey: queryKeys.prodAgents.list,
    queryFn: () => prodSolutionApi.listProdAgents(),
  })
  const agentDetailQuery = useQuery({
    enabled: routeAgentId.trim().length > 0 && !isVirtualPanelRoute,
    queryKey: queryKeys.prodAgents.detail(routeAgentId),
    queryFn: () => prodSolutionApi.getProdAgent(routeAgentId),
  })

  const catalogSolutions = useMemo(() => catalogQuery.data ?? [], [catalogQuery.data])
  const form = useAgentForm(catalogSolutions)

  const bladeaiAgents = useMemo<ProdAgentRecord[]>(() => {
    const all = agentListQuery.data ?? []
    return all.filter((item) => (item.runtime_provider ?? "").toLowerCase().includes("bladeai"))
  }, [agentListQuery.data])
  const selectedAgent = useMemo(
    () => agentDetailQuery.data ?? bladeaiAgents.find((item) => item.id === routeAgentId) ?? null,
    [agentDetailQuery.data, bladeaiAgents, routeAgentId],
  )
  useEffect(() => {
    if (selectedAgent && isGeneralAssistant(selectedAgent) && activeDetailTab === "definition") {
      setActiveDetailTab("info")
    }
  }, [activeDetailTab, selectedAgent])
  useEffect(() => {
    if (routeAgentId === "skills") {
      setActivePanel("skill")
      return
    }
    if (routeAgentId === "users") {
      setActivePanel("user")
      return
    }
    if (routeAgentId === "design") {
      setActivePanel("design")
      return
    }
    setActivePanel("agent")
  }, [routeAgentId])

  function openEditDialog(record: ProdAgentRecord) {
    form.loadRecord(record)
    setEditingRecordId(record.id)
    setShowCreateDialog(true)
  }

  return (
    <div className="studio flex h-screen bg-background text-foreground">
      <StudioSharedSidebar
        activeKey={activePanel}
        onGoSolution={() => setLocation("/studio/prod_solution/")}
        onGoAgent={() => {
          setActivePanel("agent")
          setLocation("/studio/prod_agents")
        }}
        onGoSkill={() => {
          setActivePanel("skill")
          setLocation("/studio/prod_agents/skills")
        }}
        onGoUser={() => {
          setActivePanel("user")
          setLocation("/studio/prod_users")
        }}
        onGoDesign={() => {
          setActivePanel("design")
          setLocation("/studio/prod_agents/design")
        }}
      />
      <section className="flex-1 overflow-hidden shadow-xl">
        {activePanel === "skill" ? (
          <div className="h-full">
            <div className="min-h-0 overflow-auto border-l border-border bg-card">
              <SkillsPage />
            </div>
          </div>
        ) : activePanel === "design" ? (
          <ProdAgentDesignPage />
        ) : (
          <div className="h-full grid grid-cols-1 gap-0 lg:grid-cols-[minmax(200px,240px)_minmax(600px,1fr)]">
            <div className="min-h-0 bg-card p-4">
              <div className="mb-3 flex items-center justify-between">
                <div className="text-sm font-medium">智能体列表</div>
                <button
                  type="button"
                  className="rounded bg-primary px-3 py-1.5 text-xs text-primary-foreground"
                  onClick={() => {
                    setEditingRecordId(null)
                    setShowCreateDialog(true)
                  }}
                >
                  创建智能体
                </button>
              </div>
              {agentListQuery.isLoading ? (
                <div className="text-xs text-muted-foreground">加载中...</div>
              ) : agentListQuery.isError ? (
                <div className="text-xs text-red-500">{agentListQuery.error.message}</div>
              ) : bladeaiAgents.length === 0 ? (
                <div className="text-xs text-muted-foreground">暂无 bladeai 运行时智能体</div>
              ) : (
                <div className="max-h-full overflow-y-auto space-y-1.5 pr-1">
                  {bladeaiAgents.map((item) => (
                    <div
                      key={item.id}
                      className={`group w-full rounded border px-2 py-1 text-xs ${
                        routeAgentId === item.id ? "border-primary" : ""
                      }`}
                    >
                      <button
                        type="button"
                        className="w-full rounded-sm text-left hover:bg-muted/20"
                        onClick={() => {
                          setActiveDetailTab("info")
                          setLocation(`/studio/prod_agents/${item.id}`)
                        }}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="truncate font-medium leading-5">{item.name}</div>
                        </div>
                        <div className="truncate text-[11px] leading-4 text-muted-foreground">{item.id}</div>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
            {selectedAgent ? (
              <AgentDetailPanel
                selectedAgent={selectedAgent}
                activeDetailTab={activeDetailTab}
                onDetailTabChange={setActiveDetailTab}
                onEdit={openEditDialog}
                onDeleted={() => {
                  if (routeAgentId) {
                    setLocation("/studio/prod_agents")
                  }
                }}
              />
            ) : (
              <div className="min-h-0 border-l border-border bg-card" />
            )}
          </div>
        )}
      </section>

      <AgentEditorDialog
        open={showCreateDialog}
        onOpenChange={setShowCreateDialog}
        form={form}
        editingRecordId={editingRecordId}
        catalogSolutions={catalogSolutions}
        runtimes={runtimeQuery.data ?? []}
        onCreated={() => {
          setShowCreateDialog(false)
          setLocation("/studio/prod_agents")
        }}
        onUpdated={() => {
          setShowCreateDialog(false)
          setEditingRecordId(null)
        }}
      />
    </div>
  )
}
