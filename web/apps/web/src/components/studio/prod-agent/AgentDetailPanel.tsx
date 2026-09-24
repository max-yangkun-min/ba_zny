import { type ProdAgentRecord, prodSolutionApi } from "@/agent"
import { useSkillIdFilter } from "@/agent/hooks/use-skills"
import { queryKeys } from "@/lib/query-keys"
import { useConfirmDialog } from "@blade-hq/ui/composites/confirm-dialog"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Play, RefreshCw, Trash2 } from "lucide-react"
import { useMemo } from "react"
import { SegmentedTabs } from "../SegmentedTabs"

export type AgentDetailTab = "info" | "definition" | "run"

export function isGeneralAssistant(item: ProdAgentRecord | null): boolean {
  return (
    item?.id === "bladeai-general-assistant" ||
    (item as { is_general_assistant?: boolean } | null)?.is_general_assistant === true
  )
}

/** 智能体详情：信息 / 定义 / 运行三个页签。 */
export function AgentDetailPanel({
  selectedAgent,
  activeDetailTab,
  onDetailTabChange,
  onEdit,
  onDeleted,
}: {
  selectedAgent: ProdAgentRecord
  activeDetailTab: AgentDetailTab
  onDetailTabChange: (tab: AgentDetailTab) => void
  onEdit: (record: ProdAgentRecord) => void
  onDeleted: () => void
}) {
  const queryClient = useQueryClient()
  const { confirm, dialog: confirmDialog } = useConfirmDialog()
  const filterSkillIds = useSkillIdFilter()
  const visibleAgentSkills = filterSkillIds(selectedAgent.skills ?? [])
  const detailTabs = useMemo<ReadonlyArray<{ value: AgentDetailTab; label: string }>>(
    () =>
      isGeneralAssistant(selectedAgent)
        ? [
            { value: "info", label: "信息" },
            { value: "run", label: "运行" },
          ]
        : [
            { value: "info", label: "信息" },
            { value: "definition", label: "定义" },
            { value: "run", label: "运行" },
          ],
    [selectedAgent],
  )

  const workspaceReferenceQuery = useQuery({
    queryKey: queryKeys.prodAgents.workspaceReferences(selectedAgent.id),
    queryFn: () => prodSolutionApi.getProdAgentWorkspaceReferences(selectedAgent.id),
  })
  const refreshWorkspaceReferenceMutation = useMutation({
    mutationFn: () =>
      prodSolutionApi.getProdAgentWorkspaceReferences(selectedAgent.id, { refresh: true }),
    onSuccess: (payload) => {
      queryClient.setQueryData(queryKeys.prodAgents.workspaceReferences(selectedAgent.id), payload)
    },
  })
  const startSessionMutation = useMutation({
    mutationFn: (recordId: string) => prodSolutionApi.startProdAgentSession(recordId),
    onSuccess: (result) => {
      const target = `/sol/${encodeURIComponent(result.route_solution_id)}/sess/${encodeURIComponent(result.session_id)}`
      window.open(target, "_blank")
    },
  })
  const deleteMutation = useMutation({
    mutationFn: (recordId: string) => prodSolutionApi.deleteProdAgent(recordId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.prodAgents.list })
      onDeleted()
    },
  })

  return (
    <div className="min-h-0 border-l border-border bg-card p-4">
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="text-sm font-medium">智能体详情</div>
        </div>
      </div>
      <SegmentedTabs
        aria-label="智能体详情"
        className="mb-3"
        value={activeDetailTab}
        onValueChange={onDetailTabChange}
        items={detailTabs}
      />
      {activeDetailTab === "info" ? (
        <div className="max-h-full space-y-3 overflow-auto rounded bg-muted/20 p-3">
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <div>
              <div className="mb-1 text-xs text-muted-foreground">名称</div>
              <div className="rounded-md border border-border bg-background px-3 py-2 text-sm">
                {selectedAgent.name}
              </div>
            </div>
            <div>
              <div className="mb-1 text-xs text-muted-foreground">
                {isGeneralAssistant(selectedAgent) ? "类型" : "参与工作"}
              </div>
              <div className="rounded-md border border-border bg-background px-3 py-2 text-sm">
                {isGeneralAssistant(selectedAgent) ? "内置通用助手" : "业务智能体"}
              </div>
            </div>
          </div>
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <div className="text-xs text-muted-foreground">参与工作</div>
              <button
                type="button"
                className="inline-flex h-7 items-center gap-1 rounded border border-border px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-60"
                disabled={refreshWorkspaceReferenceMutation.isPending}
                onClick={() => refreshWorkspaceReferenceMutation.mutate()}
                title="刷新参与工作"
              >
                <RefreshCw className={`h-3 w-3 ${refreshWorkspaceReferenceMutation.isPending ? "animate-spin" : ""}`} />
                刷新
              </button>
            </div>
            <div className="rounded-md border border-border bg-background p-2">
              {workspaceReferenceQuery.isLoading ? (
                <div className="text-xs text-muted-foreground">检查工作区使用情况中...</div>
              ) : workspaceReferenceQuery.isError || refreshWorkspaceReferenceMutation.isError ? (
                <div className="text-xs text-red-500">参与工作检查失败</div>
              ) : (workspaceReferenceQuery.data?.items ?? []).length ? (
                <div className="grid grid-cols-2 gap-1.5">
                  {(workspaceReferenceQuery.data?.items ?? []).map((workspace) => (
                    <div
                      key={workspace.id}
                      className="min-w-0 rounded border border-border bg-card px-2 py-1.5"
                    >
                      <div className="truncate text-xs font-medium">{workspace.name}</div>
                      {workspace.slug ? (
                        <div className="truncate text-[11px] text-muted-foreground">
                          {workspace.slug}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-xs text-muted-foreground">暂无参与工作</div>
              )}
            </div>
          </div>
          {isGeneralAssistant(selectedAgent) ? (
            <div className="text-xs text-muted-foreground">
              内置通用助手可直接运行，也可以在工作区中作为默认助手添加。
            </div>
          ) : null}
        </div>
      ) : null}
      {activeDetailTab === "definition" && !isGeneralAssistant(selectedAgent) ? (
        <>
          <div className="mb-2 flex items-center justify-end gap-2">
            <button
              type="button"
              className="rounded-md border border-border px-2 py-1 text-xs"
              onClick={() => onEdit(selectedAgent)}
            >
              编辑
            </button>
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-destructive"
              disabled={deleteMutation.isPending}
              onClick={async () => {
                const confirmed = await confirm({
                  title: `确认删除智能体“${selectedAgent.name}”？将同时归档实例。`,
                  confirmText: "删除",
                  destructive: true,
                })
                if (!confirmed) return
                deleteMutation.mutate(selectedAgent.id)
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
              删除
            </button>
          </div>
      <div className="max-h-full space-y-3 overflow-auto rounded bg-muted/20 p-3">
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
            <div>
              <div className="mb-1 text-xs text-muted-foreground">名称</div>
              <div className="rounded-md border border-border bg-background px-3 py-2 text-sm">{selectedAgent.name}</div>
            </div>
            <div>
              <div className="mb-1 text-xs text-muted-foreground">Solution</div>
              <div className="rounded-md border border-border bg-background px-3 py-2 text-sm break-all">{selectedAgent.solution_id}</div>
            </div>
            <div>
              <div className="mb-1 text-xs text-muted-foreground">BizRole</div>
              <div className="rounded-md border border-border bg-background px-3 py-2 text-sm break-all">{selectedAgent.biz_role_id}</div>
            </div>
            <div>
              <div className="mb-1 text-xs text-muted-foreground">运行时提供方（provider）</div>
              <div className="rounded-md border border-border bg-background px-3 py-2 text-sm">{selectedAgent.runtime_provider}</div>
            </div>
            <div>
              <div className="mb-1 text-xs text-muted-foreground">初始模式（initial_mode）</div>
              <div className="rounded-md border border-border bg-background px-3 py-2 text-sm">{selectedAgent.initial_mode ?? ""}</div>
            </div>
            <div>
              <div className="mb-1 text-xs text-muted-foreground">布局类型（layout_type）</div>
              <div className="rounded-md border border-border bg-background px-3 py-2 text-sm">{selectedAgent.layout_type}</div>
            </div>
          </div>
          <div>
            <div className="mb-1 text-sm font-medium">智能体模板</div>
            <div className="max-h-[38vh] overflow-auto rounded-md border border-border bg-background px-3 py-2 font-mono text-xs leading-5">
              <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                {selectedAgent.agent_template || "暂无模板"}
              </div>
            </div>
          </div>
          <div>
            <div className="mb-2 flex items-center justify-between">
              <div className="text-sm font-medium">技能</div>
              <div className="text-xs text-muted-foreground">
                {selectedAgent.skills_data_raw && Object.keys(selectedAgent.skills_data_raw).length > 0 ? "内嵌" : "外部引用"}
              </div>
            </div>
            {selectedAgent.skills_data_raw && Object.keys(selectedAgent.skills_data_raw).length > 0 ? (
              <div className="space-y-2">
                {Object.entries(selectedAgent.skills_data_raw).map(([key, value]) => (
                  <div key={key} className="rounded-md border border-border bg-background p-2">
                    <div className="text-xs font-medium">{key}</div>
                    <div className="mt-1 whitespace-pre-wrap break-words text-xs text-muted-foreground [overflow-wrap:anywhere]">{value}</div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="flex min-h-10 flex-wrap gap-2 rounded-md border border-border bg-background p-2">
                {visibleAgentSkills.length > 0 ? visibleAgentSkills.map((skillId) => (
                  <span key={skillId} className="inline-flex items-center rounded-full border border-border bg-accent px-2 py-1 text-xs">
                    {skillId}
                  </span>
                )) : <span className="text-xs text-muted-foreground">暂无技能</span>}
              </div>
            )}
          </div>
          <div>
            <div className="mb-1 text-sm font-medium">初始化脚本</div>
            <div className="max-h-[24vh] overflow-auto rounded-md border border-border bg-background px-3 py-2 font-mono text-xs leading-5">
              <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                {selectedAgent.init_script || "暂无初始化脚本"}
              </div>
            </div>
          </div>
          <div>
            <div className="mb-1 text-sm font-medium">预览地址</div>
            <div className="space-y-2">
              {selectedAgent.preview_urls.length > 0 ? selectedAgent.preview_urls.map((item) => (
                <div key={`${item.name}__${item.url}`} className="rounded-md border border-border bg-background p-2 text-xs">
                  <div className="font-medium">{item.name}</div>
                  <div className="mt-1 truncate text-muted-foreground">{item.url}</div>
                </div>
              )) : <div className="text-xs text-muted-foreground">暂无预览地址</div>}
            </div>
          </div>
        </div>
        </>
      ) : null}
      {activeDetailTab === "run" ? (
        <div className="max-h-full overflow-auto rounded bg-muted/20 p-3">
          <div className="rounded-md border border-border bg-background p-4">
            <div className="mb-3 text-sm font-medium">{selectedAgent.name}</div>
            <button
              type="button"
              className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
              onClick={() => startSessionMutation.mutate(selectedAgent.id)}
              disabled={startSessionMutation.isPending}
            >
              <Play className="h-4 w-4" />
              {startSessionMutation.isPending ? "启动中..." : "运行"}
            </button>
            {startSessionMutation.isError ? (
              <div className="mt-3 text-xs text-red-500">{startSessionMutation.error.message}</div>
            ) : null}
          </div>
        </div>
      ) : null}
      {confirmDialog}
    </div>
  )
}
