import { type ResourceBase, skillDisplayName } from "@blade-hq/agent-kit/react"
import { apiFetch, apiFetchText } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { BookOpen, FileText, Loader2, RefreshCw, Share2 } from "lucide-react"
import type { ComponentType } from "react"
import { Suspense, lazy, useMemo } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { useSolutionGenerateStore } from "../../stores/solution-generate-store"
import type { VisualizationSubTab } from "../../stores/solution-generate-store"

// Loose lazy helper: returns a component that accepts its own declared props.
// We cast the default export to `ComponentType<any>` so the call site can pass
// the right props without TypeScript widening every loadable to `unknown`.
type AnyComponent = ComponentType<Record<string, unknown>>

function lazyNamed<T extends object>(
  loader: () => Promise<T>,
  name: keyof T & string,
) {
  return lazy(async () => {
    const mod = await loader()
    const Component = mod[name] as unknown as AnyComponent
    return { default: Component }
  })
}

const SolutionVisualization = lazyNamed(() => import("./SolutionVisualization"), "SolutionVisualization")
const SkillVisualization = lazyNamed(() => import("./SolutionSkillFlowView"), "SolutionSkillFlowView")
const FlowView = lazyNamed(() => import("./SolutionFlowView"), "SolutionFlowView")

type VisualizationViewProps = {
  sessionId: string
  onSelectResource: (resource: ResourceBase) => void
}

const SUB_TABS: { id: VisualizationSubTab; label: string; icon: typeof FileText; hint: string }[] = [
  { id: "structure", label: "整体结构", icon: FileText, hint: "查看 Solution 的元信息、目录和提示词" },
  { id: "content", label: "技能清单", icon: BookOpen, hint: "查看每个技能的作用与详情" },
  { id: "graph", label: "关系图谱", icon: Share2, hint: "查看 Solution 与技能、资源的关系" },
]

export function SolutionVisualizationPanel({ sessionId, onSelectResource }: VisualizationViewProps) {
  const visualizationSubTab = useSolutionGenerateStore((s) => s.visualizationSubTab)
  const setVisualizationSubTab = useSolutionGenerateStore((s) => s.setVisualizationSubTab)
  const queryClient = useQueryClient()

  const activeSubTab = SUB_TABS.find((t) => t.id === visualizationSubTab) ?? SUB_TABS[0]

  const handleRefresh = () => {
    if (!sessionId) return
    void queryClient.invalidateQueries({ queryKey: ["solution-content", sessionId] })
    void queryClient.invalidateQueries({ queryKey: ["solution-visualization", sessionId] })
    void queryClient.invalidateQueries({ queryKey: ["solution-skills-dirs", sessionId] })
    void queryClient.invalidateQueries({ queryKey: ["solution-skills-files", sessionId] })
    void queryClient.invalidateQueries({ queryKey: ["solution-tree", sessionId] })
    void queryClient.invalidateQueries({ queryKey: ["skill-info", sessionId] })
    void queryClient.invalidateQueries({ queryKey: ["sessions", sessionId, "skill-info"] })
  }

  const { data: solutionContent, isLoading } = useQuery({
    queryKey: ["solution-content", sessionId],
    queryFn: async () => {
      try {
        return await apiFetchText(
          `/api/sessions/${encodeURIComponent(sessionId)}/files/solution_name/solution.yaml`,
        )
      } catch {
        return null
      }
    },
    enabled: !!sessionId,
  })

  const { data: skillInfo } = useQuery({
    queryKey: ["sessions", sessionId, "skill-info"],
    queryFn: async () => {
      const response = await apiFetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/skill-info`,
      )
      return response as {
        skill_id?: string | null
        display_name?: string | null
        resources?: Record<string, unknown>
      } | null
    },
    enabled: !!sessionId,
  })

  const displayName = useMemo(
    () =>
      skillDisplayName({
        skill_id: skillInfo?.skill_id,
        display_name: skillInfo?.display_name,
      }) || "Solution",
    [skillInfo],
  )

  return (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      {/* Sub-tab bar */}
      <div className="flex shrink-0 items-center gap-3 border-b border-[hsl(var(--border))] px-4 py-2">
        <div className="flex items-center gap-1">
          {SUB_TABS.map((subTab) => {
            const Icon = subTab.icon
            const isActive = visualizationSubTab === subTab.id
            return (
              <button
                key={subTab.id}
                type="button"
                onClick={() => setVisualizationSubTab(subTab.id)}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  isActive
                    ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                    : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                }`}
              >
                <Icon size={13} />
                {subTab.label}
              </button>
            )
          })}
        </div>
        <div className="hidden min-w-0 flex-1 truncate text-[11px] text-[hsl(var(--muted-foreground))] sm:block">
          {activeSubTab.hint}
        </div>
        <span className="hidden text-xs text-[hsl(var(--muted-foreground))] md:inline">{displayName}</span>
        <button
          type="button"
          onClick={handleRefresh}
          title="刷新可视化"
          aria-label="刷新可视化"
          className="ml-auto inline-flex h-7 w-7 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
        >
          <RefreshCw size={13} />
        </button>
      </div>

      {/* Content */}
      <div className="min-h-0 flex-1">
        {isLoading ? (
          <div className="flex h-full items-center justify-center">
            <Loader2 className="animate-spin text-[hsl(var(--muted-foreground))]" size={20} />
          </div>
        ) : !solutionContent ? (
          <div className="flex h-full items-center justify-center text-xs text-[hsl(var(--muted-foreground))]">
            尚未创建 solution.yaml，请先在左侧面板或对话中初始化 Solution。
          </div>
        ) : (
          <>
            {visualizationSubTab === "structure" && (
              <Suspense fallback={<PanelLoading label="加载结构视图中..." />}>
                <SolutionVisualization sessionId={sessionId} />
              </Suspense>
            )}
            {visualizationSubTab === "content" && (
              <Suspense fallback={<PanelLoading label="加载内容视图中..." />}>
                <SkillVisualization sessionId={sessionId} onSelectResource={onSelectResource} />
              </Suspense>
            )}
            {visualizationSubTab === "graph" && (
              <Suspense fallback={<PanelLoading label="加载关系图中..." />}>
                <FlowView sessionId={sessionId} onSelectResource={onSelectResource} />
              </Suspense>
            )}
          </>
        )}
      </div>
    </div>
  )
}

function PanelLoading({ label }: { label: string }) {
  return (
    <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
      <p>{label}</p>
    </div>
  )
}
