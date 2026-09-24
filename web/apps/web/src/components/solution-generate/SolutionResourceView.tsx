import { Tabs as TabsPrimitive } from "radix-ui"
import { Cloud, FileText, Hammer, Loader2, Upload } from "lucide-react"
import { type SkillManagerTab, useSkillLibraryStore } from "./skill-library-store"
import { SolutionBladeHubTab } from "./SolutionBladeHubTab"
import { SolutionUploadSkillTab } from "./SolutionUploadSkillTab"
import {
  SkillCard,
  useDeleteSolutionSkill,
  useExpandedIds,
  useSolutionSkills,
} from "./solution-skill-list"

type ResourceViewProps = {
  sessionId: string
}

// ===== Tab definitions =====

const SKILL_TABS: { id: SkillManagerTab; label: string; icon: typeof FileText }[] = [
  { id: "all", label: "全部技能", icon: FileText },
  { id: "workspace", label: "工作区制作", icon: Hammer },
  { id: "upload", label: "本地上传", icon: Upload },
  { id: "bladehub", label: "BladeHub", icon: Cloud },
]

// ===== Main component =====

// Tab 用 Radix Tabs 原语（shadcn Tabs 的底层）：拿到方向键切换与 tab/tabpanel 语义，
// 外观沿用这里的胶囊样式，不套 @blade-hq/ui 的 TabsTrigger 默认外观。
export function SolutionResourceView({ sessionId }: ResourceViewProps) {
  const skillManagerTab = useSkillLibraryStore((s) => s.skillManagerTab)
  const setSkillManagerTab = useSkillLibraryStore((s) => s.setSkillManagerTab)

  return (
    <TabsPrimitive.Root
      value={skillManagerTab}
      onValueChange={(value) => setSkillManagerTab(value as SkillManagerTab)}
      className="flex h-full min-h-0 flex-col bg-background"
    >
      {/* Header */}
      <div className="shrink-0 border-b border-border px-4 py-3">
        <h2 className="text-sm font-semibold text-foreground">技能管理</h2>
      </div>

      {/* 4 Tabs */}
      <TabsPrimitive.List className="flex shrink-0 gap-1 border-b border-border px-4 py-2">
        {SKILL_TABS.map((tab) => {
          const Icon = tab.icon
          const isActive = skillManagerTab === tab.id
          return (
            <TabsPrimitive.Trigger
              key={tab.id}
              value={tab.id}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                isActive
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              <Icon size={12} className="inline mr-1" />
              {tab.label}
            </TabsPrimitive.Trigger>
          )
        })}
      </TabsPrimitive.List>

      {/* Content */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <TabsPrimitive.Content value="all" className="outline-none">
          <AllSkillsTab sessionId={sessionId} />
        </TabsPrimitive.Content>
        <TabsPrimitive.Content value="workspace" className="outline-none">
          <WorkspaceSkillsTab sessionId={sessionId} />
        </TabsPrimitive.Content>
        <TabsPrimitive.Content value="upload" className="outline-none">
          <SolutionUploadSkillTab sessionId={sessionId} />
        </TabsPrimitive.Content>
        <TabsPrimitive.Content value="bladehub" className="outline-none">
          <SolutionBladeHubTab sessionId={sessionId} />
        </TabsPrimitive.Content>
      </div>
    </TabsPrimitive.Root>
  )
}

// ===== Tab 1: 全部注册的技能 =====

function AllSkillsTab({ sessionId }: { sessionId: string }) {
  const { expandedIds, toggleExpanded } = useExpandedIds()
  const { deletingId, handleDelete, dialog } = useDeleteSolutionSkill(sessionId)
  const { entries, dirsLoading } = useSolutionSkills(sessionId, "all-skills")

  if (dirsLoading) {
    return <div className="flex items-center justify-center p-8"><Loader2 className="h-4 w-4 animate-spin text-muted-foreground" /></div>
  }

  if (entries.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 p-8 text-center">
        <FileText size={24} className="text-[hsl(var(--muted-foreground))/40]" />
        <p className="text-sm text-muted-foreground">暂无注册的技能</p>
        <p className="text-xs text-[hsl(var(--muted-foreground))/60]">
          切换到其他 Tab 添加技能
        </p>
      </div>
    )
  }

  return (
    <div className="space-y-2 p-3">
      {dialog}
      {entries.map((entry) => (
        <SkillCard
          key={entry.id}
          entry={entry}
          expanded={expandedIds.has(entry.id)}
          onToggle={() => toggleExpanded(entry.id)}
          onDelete={() => handleDelete(entry.id)}
          deleting={deletingId === entry.id}
        />
      ))}
    </div>
  )
}

// ===== Tab 2: 工作区制作 =====

function WorkspaceSkillsTab({ sessionId }: { sessionId: string }) {
  const { expandedIds, toggleExpanded } = useExpandedIds()
  const { deletingId, handleDelete, dialog } = useDeleteSolutionSkill(sessionId)
  const { entries, dirsLoading } = useSolutionSkills(sessionId, "workspace")

  if (dirsLoading) {
    return <div className="flex items-center justify-center p-8"><Loader2 className="h-4 w-4 animate-spin text-muted-foreground" /></div>
  }

  return (
    <div className="p-3 space-y-2">
      {dialog}
      <div className="rounded-lg border border-blue-500/20 bg-blue-500/5 p-3 text-xs text-muted-foreground">
        <Hammer size={14} className="inline mr-1 text-blue-400" />
        在右侧对话中告诉助手你的需求，AI 会在 <code className="text-blue-400">solution_name/skills/</code> 下创建技能。
        如需解析上传的文件，请切换到"本地上传"Tab。
      </div>

      {entries.length > 0 && (
        <>
          <h3 className="text-xs font-medium text-foreground">
            已创建的技能 ({entries.length})
          </h3>
          {entries.map((entry) => (
            <SkillCard
              key={entry.id}
              entry={entry}
              expanded={expandedIds.has(entry.id)}
              onToggle={() => toggleExpanded(entry.id)}
              onDelete={() => handleDelete(entry.id)}
              deleting={deletingId === entry.id}
            />
          ))}
        </>
      )}
    </div>
  )
}
