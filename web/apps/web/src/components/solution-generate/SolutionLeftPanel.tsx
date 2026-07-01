import {
  apiFetch,
  useAgents,
  useDataSources,
  useKnowledgeBases,
  useToolProviders,
} from "@blade-hq/agent-kit/react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { FlaskConical, Hammer } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { WorkspaceFilesPanel } from "../workspace/WorkspaceFilesPanel"
import { useSolutionGenerateStore } from "../../stores/solution-generate-store"
import { SolutionAddResourceDialog } from "./SolutionAddResourceDialog"
import { SolutionHeader } from "./SolutionHeader"
import {
  buildResourceConfigPayload,
  type ResourceCategoryConfig,
  type ResourceItem,
  type SkillInfoResources,
} from "./solution-utils"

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

  // Fetch skill-info to check which resources are already added
  const { data: skillInfo } = useQuery({
    queryKey: ["sessions", sessionId, "skill-info"],
    queryFn: async () => {
      const response = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/skill-info`)
      return response as {
        resources?: SkillInfoResources
        skill_test_session_id?: string | null
      } | null
    },
  })

  // Fetch solution-info to get solution test session id (for the solution_generate flow)
  const { data: solutionInfo } = useQuery({
    queryKey: ["sessions", sessionId, "solution-info"],
    queryFn: async () => {
      const response = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/solution-info`)
      return response as {
        solution_test_session_id?: string | null
      } | null
    },
  })

  const skillTestSessionId = skillInfo?.skill_test_session_id ?? null
  const solutionTestSessionId = solutionInfo?.solution_test_session_id ?? null
  // 优先用 solution test session（solution_generate 场景），否则用 skill test session
  const testSessionId = solutionTestSessionId || skillTestSessionId
  const activeWorkspaceTab = useSolutionGenerateStore((s) => s.activeWorkspaceTab)
  const setActiveWorkspaceTab = useSolutionGenerateStore((s) => s.setActiveWorkspaceTab)
  const setSolutionTestSessionId = useSolutionGenerateStore((s) => s.setSolutionTestSessionId)
  // 把 solutionTestSessionId 写入全局 store，供 SolutionGeneratePage 读取以切换聊天会话
  useEffect(() => {
    if (solutionInfo === undefined) return
    if (solutionTestSessionId) {
      setSolutionTestSessionId(solutionTestSessionId)
    }
  }, [solutionInfo, solutionTestSessionId, setSolutionTestSessionId])
  const workspaceTabSessionRef = useRef<string | null>(null)
  // 切换 skill session 时，把工作区 tab 重置为 "solution"，避免上一会话遗留的
  // "test" 选择直接套到新会话上、默认进入测试工作区。
  useEffect(() => {
    if (workspaceTabSessionRef.current === sessionId) return
    workspaceTabSessionRef.current = sessionId
    setActiveWorkspaceTab("solution")
  }, [sessionId, setActiveWorkspaceTab])
  const effectiveWorkspaceTab: "solution" | "test" =
    testSessionId && activeWorkspaceTab === "test" ? "test" : "solution"
  const workspaceSessionId =
    effectiveWorkspaceTab === "test" && testSessionId ? testSessionId : sessionId

  const { data: toolProviders = [] } = useToolProviders()
  const { data: dataSources = [] } = useDataSources()
  const { data: knowledgeBases = [] } = useKnowledgeBases()
  const { data: agents = [] } = useAgents()
  const hasAvailableResources =
    toolProviders.length > 0 || dataSources.length > 0 || knowledgeBases.length > 0 || agents.length > 0

  const isSolutionSession = !!solutionInfo?.solution_test_session_id

  const handleAddResource = async () => {
    if (!selectedResource) return

    if (isSolutionSession) {
      alert("Solution 工作区暂不支持添加资源，请先进入技能编辑页面操作。")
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

      queryClient.invalidateQueries({ queryKey: ["sessions", sessionId, "skill-info"] })
      setSelectedResource(null)
    } catch (error) {
      console.error("Failed to add resource:", error)
      alert(error instanceof Error ? error.message : "添加技能失败")
    } finally {
      setAddingResource(false)
    }
  }

  return (
    <div className="flex h-full flex-col bg-[hsl(var(--card))]">
      <SolutionHeader sessionId={sessionId} />
      <div className="flex min-h-0 flex-1 flex-col">
        {testSessionId ? (
          <div className="flex shrink-0 items-center gap-1 border-b border-[hsl(var(--border))] px-3 py-2">
            <button
              type="button"
              onClick={() => setActiveWorkspaceTab("solution")}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                effectiveWorkspaceTab === "solution"
                  ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              <Hammer size={12} />
              Solution定义
            </button>
            <button
              type="button"
              onClick={() => setActiveWorkspaceTab("test")}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                effectiveWorkspaceTab === "test"
                  ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              <FlaskConical size={12} />
              {solutionTestSessionId ? "Solution 测试" : "SKILL 测试"}
            </button>
          </div>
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
