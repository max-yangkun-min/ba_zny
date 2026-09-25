import { apiFetch, apiFetchText } from "@/agent"
import { useConfirmDialog } from "@blade-hq/ui/composites/confirm-dialog"
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query"
import { ChevronDown, FileText, Loader2, Trash2 } from "lucide-react"
import { useMemo, useState } from "react"
import { toast } from "sonner"
import { queryKeys } from "@/lib/query-keys"
import { parseSkillFrontmatter } from "./solution-utils"

export type SkillEntry = {
  id: string
  name: string
  description: string
  rawMarkdown: string | null
  isLoading: boolean
  error: boolean
}

type LsEntry = { name: string; is_dir: boolean }

/** `solution_name/skills/` 下的技能目录名（去掉解析中的 `__pending__`）。 */
export async function listSolutionSkillDirs(sessionId: string): Promise<string[]> {
  const entries = await apiFetch<LsEntry[]>(
    `/api/sessions/${encodeURIComponent(sessionId)}/ls/solution_name/skills`,
  )
  return entries.filter((e) => e.is_dir && e.name !== "__pending__").map((e) => e.name)
}

/** 技能目录变化后要刷新的列表：各 Tab 的目录列表与左侧技能元信息。 */
export function invalidateSolutionSkillLists(queryClient: QueryClient, sessionId: string) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.solutionEditor.skillDirs(sessionId) })
  void queryClient.invalidateQueries({ queryKey: queryKeys.solutionEditor.skillsMeta(sessionId) })
}

// 共用 hook：拉 solution_name/skills/ 下所有 skill 的目录 + 每个 SKILL.md 内容，
// 返回统一的 SkillEntry 列表。三个 Tab（全部 / 工作区 / 本地上传）都复用。
export function useSolutionSkills(
  sessionId: string,
  scope: string,
  filterIds?: (ids: string[]) => string[],
): {
  entries: SkillEntry[]
  dirsLoading: boolean
  filesLoading: boolean
  allDirs: string[]
} {
  const { data: skillDirs, isLoading: dirsLoading } = useQuery({
    queryKey: queryKeys.solutionEditor.skillDirs(sessionId, scope),
    queryFn: async () => {
      const dirs = (await listSolutionSkillDirs(sessionId)).sort()
      return filterIds ? filterIds(dirs) : dirs
    },
    enabled: !!sessionId,
  })

  const skillIds = skillDirs ?? []

  const { data: skillFiles, isLoading: filesLoading } = useQuery({
    queryKey: queryKeys.solutionEditor.skillFiles(sessionId, scope, skillIds),
    queryFn: async () => {
      const results = await Promise.all(
        skillIds.map(async (id) => {
          try {
            const text = await apiFetchText(
              `/api/sessions/${encodeURIComponent(sessionId)}/files/solution_name/skills/${encodeURIComponent(id)}/SKILL.md`,
            )
            return { id, text }
          } catch {
            return { id, text: null }
          }
        }),
      )
      return results
    },
    enabled: !!sessionId && skillIds.length > 0,
  })

  const entries: SkillEntry[] = useMemo(
    () =>
      skillIds.map((id) => {
        const file = skillFiles?.find((f) => f.id === id)
        if (dirsLoading || filesLoading) {
          return {
            id,
            name: id,
            description: "",
            rawMarkdown: null,
            isLoading: true,
            error: false,
          }
        }
        if (!file?.text) {
          return {
            id,
            name: id,
            description: "无法读取 SKILL.md",
            rawMarkdown: null,
            isLoading: false,
            error: true,
          }
        }
        const fm = parseSkillFrontmatter(file.text)
        return {
          id,
          name: fm.name || id,
          description: fm.description,
          rawMarkdown: file.text,
          isLoading: false,
          error: false,
        }
      }),
    [skillIds, skillFiles, dirsLoading, filesLoading],
  )

  return { entries, dirsLoading, filesLoading, allDirs: skillIds }
}

/** 展开/收起的技能 id 集合。 */
export function useExpandedIds() {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set())
  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  return { expandedIds, toggleExpanded }
}

/**
 * 删除 `solution_name/skills/<id>/`：先二次确认，成功后刷新技能列表、关系图谱与 BladeHub 已安装列表。
 * 返回的 `dialog` 要渲染在调用方组件树里。
 */
export function useDeleteSolutionSkill(sessionId: string, onDeleted?: (skillId: string) => void) {
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const queryClient = useQueryClient()
  const { confirm, dialog } = useConfirmDialog()

  const handleDelete = async (skillId: string) => {
    const ok = await confirm({
      title: `确定删除技能「${skillId}」？`,
      description: `会删除 solution_name/skills/${skillId}/ 整个目录，且不可恢复。`,
      confirmText: "删除",
      destructive: true,
    })
    if (!ok) return
    setDeletingId(skillId)
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/solution-delete-skill`, {
        method: "POST",
        body: JSON.stringify({ dir_name: skillId }),
      })
      onDeleted?.(skillId)
      invalidateSolutionSkillLists(queryClient, sessionId)
      // 同步关系图谱和 BladeHub
      void queryClient.invalidateQueries({
        queryKey: queryKeys.solutionEditor.relationshipGraph(sessionId),
      })
      void queryClient.invalidateQueries({ queryKey: queryKeys.skills.bladehubInstalled })
    } catch (error) {
      console.error("Failed to delete skill:", error)
      toast.error(`删除失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setDeletingId(null)
    }
  }

  return { deletingId, handleDelete, dialog }
}

export function SkillCard({
  entry,
  expanded,
  onToggle,
  onDelete,
  deleting,
}: {
  entry: SkillEntry
  expanded: boolean
  onToggle: () => void
  onDelete?: () => void
  deleting?: boolean
}) {
  if (entry.isLoading) {
    return (
      <div className="flex items-start gap-3 rounded-lg border border-border bg-card p-4">
        <Loader2 className="mt-1 animate-spin text-muted-foreground" size={14} />
        <div className="min-w-0 flex-1">
          <div className="h-3 w-32 animate-pulse rounded bg-muted" />
          <div className="mt-2 h-2 w-48 animate-pulse rounded bg-muted" />
        </div>
      </div>
    )
  }

  const preview =
    entry.description.length > 140 ? `${entry.description.slice(0, 140)}…` : entry.description

  return (
    <div
      className={`group rounded-lg border transition-colors ${
        expanded
          ? "border-purple-500/40 bg-purple-500/5"
          : "border-border bg-card hover:border-purple-500/30"
      }`}
    >
      <div className="flex items-start gap-3 p-4">
        <button
          type="button"
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-start gap-3 text-left"
        >
          <div
            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
              expanded ? "bg-purple-500/25 text-purple-300" : "bg-purple-500/15 text-purple-400"
            }`}
          >
            <FileText size={15} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-medium text-foreground">{entry.name}</span>
              {entry.error && (
                <span className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-500">
                  缺少 SKILL.md
                </span>
              )}
            </div>
            {preview && (
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{preview}</p>
            )}
          </div>
        </button>
        <div className="flex shrink-0 items-center gap-1">
          {onDelete && !entry.error && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                onDelete()
              }}
              disabled={deleting}
              className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground opacity-0 [@media(hover:none)]:opacity-100 transition-opacity hover:bg-red-500/15 hover:text-red-400 group-hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:opacity-100"
              title="删除技能"
              aria-label={`删除技能 ${entry.name}`}
            >
              {deleting ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
            </button>
          )}
          {!entry.error && (
            <button
              type="button"
              onClick={onToggle}
              className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              title={expanded ? "收起" : "展开"}
              aria-label={expanded ? "收起" : "展开"}
            >
              <ChevronDown
                size={14}
                className={`transition-transform ${expanded ? "rotate-180" : ""}`}
              />
            </button>
          )}
        </div>
      </div>
      {expanded && entry.rawMarkdown && (
        <div className="border-t border-border px-4 pb-4 pt-3">
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 font-mono text-xs leading-6 text-foreground">
            {entry.rawMarkdown}
          </pre>
        </div>
      )}
    </div>
  )
}
