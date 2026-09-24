import {
  apiFetch,
  useAgents,
  useDataSources,
  useToolProviders,
} from "@/agent"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { FlaskConical, Hammer } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { WorkspaceFilesPanel } from "../workspace/WorkspaceFilesPanel"
import { type WorkbenchTab, useSolutionGenerateStore } from "@/stores/workbench-store"
import { SolutionAddResourceDialog } from "./SolutionAddResourceDialog"
import { SolutionHeader } from "./SolutionHeader"
import {
  buildResourceConfigPayload,
  type ResourceCategoryConfig,
  type ResourceItem,
} from "./solution-utils"
import { queryKeys } from "@/lib/query-keys"
import { solutionInfoQueryOptions } from "./solution-info-query"
import { useSkillInfo } from "../skill-editor/skill-info-query"
import { ToggleGroup as ToggleGroupPrimitive } from "radix-ui"
import { toast } from "sonner"

type SolutionLeftPanelProps = {
  sessionId: string
}

export function SolutionLeftPanel({ sessionId }: SolutionLeftPanelProps) {
  const [selectedResource, setSelectedResource] = useState<{
    item: ResourceItem
    category: ResourceCategoryConfig
  } | null>(null)
  const [addingResource, setAddingResource] = useState(false)
  const queryClient = useQueryClient()

  // skill-info 里的 SKILL 测试会话；solution-info 里的 Solution 测试会话（solution_generate 场景）
  const { data: skillInfo } = useSkillInfo(sessionId)
  const { data: solutionInfo } = useQuery(solutionInfoQueryOptions(sessionId))

  const skillTestSessionId = skillInfo?.skill_test_session_id ?? null
  const solutionTestSessionId = solutionInfo?.solution_test_session_id ?? null
  // 优先用 solution test session（solution_generate 场景），否则用 skill test session
  const testSessionId = solutionTestSessionId || skillTestSessionId
  const activeWorkspaceTab = useSolutionGenerateStore((s) => s.activeWorkspaceTab)
  const setActiveWorkspaceTab = useSolutionGenerateStore((s) => s.setActiveWorkspaceTab)
  const setSolutionTestSessionId = useSolutionGenerateStore((s) => s.setTestSessionId)
  // 把 solutionTestSessionId 写入全局 store，供 SolutionGeneratePage 读取以切换聊天会话
  useEffect(() => {
    if (solutionInfo === undefined) return
    setSolutionTestSessionId(solutionTestSessionId)
  }, [solutionInfo, solutionTestSessionId, setSolutionTestSessionId])
  const workspaceTabSessionRef = useRef<string | null>(null)
  // 切换 skill session 时，把工作区 tab 重置为 "definition"，避免上一会话遗留的
  // "test" 选择直接套到新会话上、默认进入测试工作区。
  useEffect(() => {
    if (workspaceTabSessionRef.current === sessionId) return
    workspaceTabSessionRef.current = sessionId
    setActiveWorkspaceTab("definition")
  }, [sessionId, setActiveWorkspaceTab])
  const effectiveWorkspaceTab: WorkbenchTab =
    testSessionId && activeWorkspaceTab === "test" ? "test" : "definition"
  const workspaceSessionId =
    effectiveWorkspaceTab === "test" && testSessionId ? testSessionId : sessionId

  const { data: toolProviders = [] } = useToolProviders()
  const { data: dataSources = [] } = useDataSources()
  const { data: agents = [] } = useAgents()
  const hasAvailableResources =
    toolProviders.length > 0 || dataSources.length > 0 || agents.length > 0

  const isSolutionSession = !!solutionInfo?.solution_test_session_id

  const handleAddResource = async () => {
    if (!selectedResource) return

    if (isSolutionSession) {
      toast.info("Solution 工作区暂不支持添加资源，请先进入技能编辑页面操作。")
      setSelectedResource(null)
      return
    }

    setAddingResource(true)
    try {
      const { item, category } = selectedResource
      const resourceData = {
        id: item.id,
        name: item.name,
        description: item.description || "",
        tags: item.tags || [],
        type: category.apiType,
        subtype: (item.subtype as string) || category.apiType,
        driver: (item.driver as string) || "",
        config: buildResourceConfigPayload(item),
        official_skill_id: (item.official_skill_id as string) || undefined,
      }

      await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/skill-add-resource`, {
        method: "POST",
        body: JSON.stringify(resourceData),
      })

      queryClient.invalidateQueries({ queryKey: queryKeys.sessions.skillInfo(sessionId) })
      setSelectedResource(null)
    } catch (error) {
      console.error("Failed to add resource:", error)
      toast.error(error instanceof Error ? error.message : "添加技能失败")
    } finally {
      setAddingResource(false)
    }
  }

  return (
    <div className="flex h-full flex-col bg-card">
      <SolutionHeader sessionId={sessionId} />
      <div className="flex min-h-0 flex-1 flex-col">
        {testSessionId ? (
          <ToggleGroupPrimitive.Root
            type="single"
            value={effectiveWorkspaceTab}
            onValueChange={(value) => {
              // 单选：再点当前项会传空串，保持原样
              if (value) setActiveWorkspaceTab(value as WorkbenchTab)
            }}
            aria-label="工作区"
            className="flex shrink-0 items-center gap-1 border-b border-border px-3 py-2"
          >
            <ToggleGroupPrimitive.Item
              value="definition"
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                effectiveWorkspaceTab === "definition"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              <Hammer size={12} />
              Solution定义
            </ToggleGroupPrimitive.Item>
            <ToggleGroupPrimitive.Item
              value="test"
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                effectiveWorkspaceTab === "test"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              <FlaskConical size={12} />
              {solutionTestSessionId ? "Solution 测试" : "SKILL 测试"}
            </ToggleGroupPrimitive.Item>
          </ToggleGroupPrimitive.Root>
        ) : null}
        <WorkspaceFilesPanel
          key={workspaceSessionId}
          sessionId={workspaceSessionId}
          enableEditor
          className={`min-h-0 flex-1 px-3 py-3 ${hasAvailableResources ? "border-b" : ""}`}
          treeContainerClassName="min-h-0 flex-1 overflow-y-auto"
        />

        {hasAvailableResources ? null : null}
      </div>

      {/* Add Resource Confirm Dialog */}
      {selectedResource && (
        <SolutionAddResourceDialog
          item={selectedResource.item}
          category={selectedResource.category}
          onClose={() => setSelectedResource(null)}
          onConfirm={handleAddResource}
          adding={addingResource}
        />
      )}
    </div>
  )
}
