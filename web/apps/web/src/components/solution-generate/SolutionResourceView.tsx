import {
  apiFetch,
  apiFetchText,
  getSocket,
  skillsApi,
  uploadFiles,
} from "@/agent"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  Check,
  ChevronDown,
  Cloud,
  FileText,
  Hammer,
  Loader2,
  Search,
  Trash2,
  Upload,
} from "lucide-react"
import { useMemo, useRef, useState } from "react"
import { usePlatformServiceUrl } from "@/lib/platform-endpoints"
import { useSolutionGenerateStore, type SkillManagerTab } from "../../stores/solution-generate-store"
import { parseSkillFrontmatter } from "./solution-utils"

type ResourceViewProps = {
  sessionId: string
}

// 稳定空数组：Zustand selector 必须返回相同引用，避免每次渲染触发 selector 重算
const EMPTY_ARR: readonly string[] = Object.freeze([])

// ===== Tab definitions =====

const SKILL_TABS: { id: SkillManagerTab; label: string; icon: typeof FileText }[] = [
  { id: "all", label: "全部技能", icon: FileText },
  { id: "workspace", label: "工作区制作", icon: Hammer },
  { id: "upload", label: "本地上传", icon: Upload },
  { id: "bladehub", label: "BladeHub", icon: Cloud },
]

// ===== Main component =====

export function SolutionResourceView({ sessionId }: ResourceViewProps) {
  const skillManagerTab = useSolutionGenerateStore((s) => s.skillManagerTab)
  const setSkillManagerTab = useSolutionGenerateStore((s) => s.setSkillManagerTab)

  return (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      {/* Header */}
      <div className="shrink-0 border-b border-[hsl(var(--border))] px-4 py-3">
        <h2 className="text-sm font-semibold text-[hsl(var(--foreground))]">技能管理</h2>
      </div>

      {/* 4 Tabs */}
      <div className="flex shrink-0 gap-1 border-b border-[hsl(var(--border))] px-4 py-2">
        {SKILL_TABS.map((tab) => {
          const Icon = tab.icon
          const isActive = skillManagerTab === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSkillManagerTab(tab.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                isActive
                  ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              <Icon size={12} className="inline mr-1" />
              {tab.label}
            </button>
          )
        })}
      </div>

      {/* Content */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {skillManagerTab === "all" && <AllSkillsTab sessionId={sessionId} />}
        {skillManagerTab === "workspace" && <WorkspaceSkillsTab sessionId={sessionId} />}
        {skillManagerTab === "upload" && <UploadSkillTab sessionId={sessionId} />}
        {skillManagerTab === "bladehub" && <BladeHubTab sessionId={sessionId} />}
      </div>
    </div>
  )
}

// ===== Tab 1: 全部注册的技能 =====

type SkillEntry = {
  id: string
  name: string
  description: string
  rawMarkdown: string | null
  isLoading: boolean
  error: boolean
}

// 共用 hook：拉 solution_name/skills/ 下所有 skill 的目录 + 每个 SKILL.md 内容，
// 返回统一的 SkillEntry 列表。三个 Tab（全部 / 工作区 / 本地上传）都复用。
function useSolutionSkills(
  sessionId: string,
  queryKeySuffix: string,
  filterIds?: (ids: string[]) => string[],
): {
  entries: SkillEntry[]
  dirsLoading: boolean
  filesLoading: boolean
  allDirs: string[]
} {
  const { data: skillDirs, isLoading: dirsLoading } = useQuery({
    queryKey: ["solution-skills-dirs", sessionId, queryKeySuffix],
    queryFn: async () => {
      const entries = await apiFetch<Array<{ name: string; is_dir: boolean }>>(
        `/api/sessions/${encodeURIComponent(sessionId)}/ls/solution_name/skills`,
      )
      const dirs = entries
        .filter((e) => e.is_dir && e.name !== "__pending__")
        .map((e) => e.name)
        .sort()
      return filterIds ? filterIds(dirs) : dirs
    },
    enabled: !!sessionId,
  })

  const skillIds = skillDirs ?? []

  const { data: skillFiles, isLoading: filesLoading } = useQuery({
    queryKey: ["solution-skills-files", sessionId, queryKeySuffix, skillIds],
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

function AllSkillsTab({ sessionId }: { sessionId: string }) {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set())
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const queryClient = useQueryClient()

  const { entries, dirsLoading } = useSolutionSkills(sessionId, "all-skills")

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const handleDelete = async (skillId: string) => {
    const ok = window.confirm(
      `确定删除技能「${skillId}」？\n\n` +
        `会删除 solution_name/skills/${skillId}/ 整个目录，且不可恢复。`,
    )
    if (!ok) return
    setDeletingId(skillId)
    try {
      await apiFetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/solution-delete-skill`,
        {
          method: "POST",
          body: JSON.stringify({ dir_name: skillId }),
        },
      )
      queryClient.invalidateQueries({ queryKey: ["solution-skills-dirs", sessionId, "all-skills"] })
      queryClient.invalidateQueries({ queryKey: ["solution-skills-dirs", sessionId] })
      queryClient.invalidateQueries({ queryKey: ["solution-skills-meta", sessionId] })
      // 同步关系图谱和 BladeHub
      queryClient.invalidateQueries({ queryKey: ["solution-relationship-graph", sessionId] })
      queryClient.invalidateQueries({ queryKey: ["bladehub-installed-skills"] })
    } catch (error) {
      console.error("Failed to delete skill:", error)
      window.alert(`删除失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setDeletingId(null)
    }
  }

  if (dirsLoading) {
    return <div className="flex items-center justify-center p-8"><Loader2 className="h-4 w-4 animate-spin text-[hsl(var(--muted-foreground))]" /></div>
  }

  if (entries.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 p-8 text-center">
        <FileText size={24} className="text-[hsl(var(--muted-foreground))/40]" />
        <p className="text-sm text-[hsl(var(--muted-foreground))]">暂无注册的技能</p>
        <p className="text-xs text-[hsl(var(--muted-foreground))/60]">
          切换到其他 Tab 添加技能
        </p>
      </div>
    )
  }

  return (
    <div className="space-y-2 p-3">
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

function SkillCard({ entry, expanded, onToggle, onDelete, deleting }: {
  entry: SkillEntry
  expanded: boolean
  onToggle: () => void
  onDelete?: () => void
  deleting?: boolean
}) {
  if (entry.isLoading) {
    return (
      <div className="flex items-start gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
        <Loader2 className="mt-1 animate-spin text-[hsl(var(--muted-foreground))]" size={14} />
        <div className="min-w-0 flex-1">
          <div className="h-3 w-32 animate-pulse rounded bg-[hsl(var(--muted))]" />
          <div className="mt-2 h-2 w-48 animate-pulse rounded bg-[hsl(var(--muted))]" />
        </div>
      </div>
    )
  }

  const preview = entry.description.length > 140
    ? `${entry.description.slice(0, 140)}…`
    : entry.description

  return (
    <div
      className={`group rounded-lg border transition-colors ${
        expanded
          ? "border-purple-500/40 bg-purple-500/5"
          : "border-[hsl(var(--border))] bg-[hsl(var(--card))] hover:border-purple-500/30"
      }`}
    >
      <div className="flex items-start gap-3 p-4">
        <button
          type="button"
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-start gap-3 text-left"
        >
          <div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
            expanded ? "bg-purple-500/25 text-purple-300" : "bg-purple-500/15 text-purple-400"
          }`}>
            <FileText size={15} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-medium text-[hsl(var(--foreground))]">{entry.name}</span>
              {entry.error && (
                <span className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-500">
                  缺少 SKILL.md
                </span>
              )}
            </div>
            {preview && (
              <p className="mt-1 text-xs leading-relaxed text-[hsl(var(--muted-foreground))]">{preview}</p>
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
              className="flex h-6 w-6 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] opacity-0 transition-opacity hover:bg-red-500/15 hover:text-red-400 group-hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:opacity-100"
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
              className="flex h-6 w-6 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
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
        <div className="border-t border-[hsl(var(--border))] px-4 pb-4 pt-3">
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-md bg-[hsl(var(--muted))] p-3 font-mono text-xs leading-6 text-[hsl(var(--foreground))]">
            {entry.rawMarkdown}
          </pre>
        </div>
      )}
    </div>
  )
}

// ===== Tab 2: 工作区制作 =====

function WorkspaceSkillsTab({ sessionId }: { sessionId: string }) {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set())
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const queryClient = useQueryClient()

  const { entries, dirsLoading } = useSolutionSkills(sessionId, "workspace")

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const handleDelete = async (skillId: string) => {
    const ok = window.confirm(
      `确定删除技能「${skillId}」？\n\n` +
        `会删除 solution_name/skills/${skillId}/ 整个目录，且不可恢复。`,
    )
    if (!ok) return
    setDeletingId(skillId)
    try {
      await apiFetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/solution-delete-skill`,
        {
          method: "POST",
          body: JSON.stringify({ dir_name: skillId }),
        },
      )
      queryClient.invalidateQueries({ queryKey: ["solution-skills-dirs", sessionId] })
      queryClient.invalidateQueries({ queryKey: ["solution-skills-meta", sessionId] })
      queryClient.invalidateQueries({ queryKey: ["solution-relationship-graph", sessionId] })
      queryClient.invalidateQueries({ queryKey: ["bladehub-installed-skills"] })
    } catch (error) {
      console.error("Failed to delete skill:", error)
      window.alert(`删除失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setDeletingId(null)
    }
  }

  if (dirsLoading) {
    return <div className="flex items-center justify-center p-8"><Loader2 className="h-4 w-4 animate-spin text-[hsl(var(--muted-foreground))]" /></div>
  }

  return (
    <div className="p-3 space-y-2">
      <div className="rounded-lg border border-blue-500/20 bg-blue-500/5 p-3 text-xs text-[hsl(var(--muted-foreground))]">
        <Hammer size={14} className="inline mr-1 text-blue-400" />
        在右侧对话中告诉助手你的需求，AI 会在 <code className="text-blue-400">solution_name/skills/</code> 下创建技能。
        如需解析上传的文件，请切换到"本地上传"Tab。
      </div>

      {entries.length > 0 && (
        <>
          <h3 className="text-xs font-medium text-[hsl(var(--foreground))]">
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

// ===== Tab 3: 本地上传 =====

function UploadSkillTab({ sessionId }: { sessionId: string }) {
  const [uploading, setUploading] = useState(false)
  const [parsing, setParsing] = useState(false)
  const [uploadedFiles, setUploadedFiles] = useState<string[]>([])
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set())
  const fileInputRef = useRef<HTMLInputElement>(null)
  const queryClient = useQueryClient()

  // 持久化的「本会话本地上传过的 skill id」清单
  const locallyUploaded = useSolutionGenerateStore(
    (s) => s.locallyUploadedSkillsBySession[sessionId] ?? EMPTY_ARR,
  )
  const markSkillsUploadedLocally = useSolutionGenerateStore(
    (s) => s.markSkillsUploadedLocally,
  )
  const unmarkSkillUploadedLocally = useSolutionGenerateStore(
    (s) => s.unmarkSkillUploadedLocally,
  )

  // 用 store 里的本地上传 id 当过滤器传给 hook —— 只展示本次会话本地上传的 skill
  const { entries, dirsLoading } = useSolutionSkills(
    sessionId,
    "upload-tab",
    locallyUploaded.length > 0
      ? (ids) => {
          // 取「本地上传标记的 id」跟「磁盘上仍存在的 skill」的交集
          // 上传的 id 即使在磁盘上被删了也不该显示
          const idSet = new Set(ids)
          return locallyUploaded.filter((id) => idSet.has(id))
        }
      : () => [], // 还没上传过任何 skill：返回空数组避免不必要的 SKILL.md 拉取
  )

  const handleDelete = async (skillId: string) => {
    const ok = window.confirm(
      `确定删除技能「${skillId}」？\n\n` +
        `会删除 solution_name/skills/${skillId}/ 整个目录，且不可恢复。`,
    )
    if (!ok) return
    setDeletingId(skillId)
    try {
      await apiFetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/solution-delete-skill`,
        {
          method: "POST",
          body: JSON.stringify({ dir_name: skillId }),
        },
      )
      // 同时从本地上传清单里移除
      unmarkSkillUploadedLocally(sessionId, skillId)
      queryClient.invalidateQueries({ queryKey: ["solution-skills-dirs", sessionId, "upload-tab"] })
      queryClient.invalidateQueries({ queryKey: ["solution-skills-dirs", sessionId] })
      queryClient.invalidateQueries({ queryKey: ["solution-skills-meta", sessionId] })
      queryClient.invalidateQueries({ queryKey: ["solution-relationship-graph", sessionId] })
      queryClient.invalidateQueries({ queryKey: ["bladehub-installed-skills"] })
    } catch (error) {
      console.error("Failed to delete skill:", error)
      window.alert(`删除失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setDeletingId(null)
    }
  }

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files
    if (!files || files.length === 0) return

    setUploading(true)
    try {
      const result = await uploadFiles(
        sessionId,
        ".",
        files,
      )
      if (result.failed.length > 0) {
        console.warn("部分文件上传失败:", result.failed)
      }
      setUploadedFiles(result.uploaded || [])
    } catch (error) {
      console.error("Upload failed:", error)
      alert("上传失败，请重试")
    } finally {
      setUploading(false)
    }
  }

  const handleParse = async () => {
    if (uploadedFiles.length === 0) return

    // 先快照一份「解析前已有的 skill 列表」，解析完成后用 diff 找出新增的、本地上传的 skill
    let preParseSnapshot: string[] = []
    try {
      const entries = await apiFetch<Array<{ name: string; is_dir: boolean }>>(
        `/api/sessions/${encodeURIComponent(sessionId)}/ls/solution_name/skills`,
      )
      preParseSnapshot = entries.filter((e) => e.is_dir && e.name !== "__pending__").map((e) => e.name)
    } catch {
      // 忽略：第一次上传时拉目录失败不要阻塞解析
    }

    setParsing(true)
    try {
      // Send message to agent via socket to parse uploaded files
      const fileList = uploadedFiles.join("、")
      getSocket().send(
        sessionId,
        `请帮我解析上传到工作区的文件（${fileList}），使用 skill_parser 技能将它们解析成标准格式的技能，注册到 solution_name/skills/ 下。`,
      )

      // Poll for completion — check every 3s if skills appeared
      const checkInterval = setInterval(async () => {
        try {
          const entries = await apiFetch<Array<{ name: string; is_dir: boolean }>>(
            `/api/sessions/${encodeURIComponent(sessionId)}/ls/solution_name/skills`,
          )
          const skillDirs = entries.filter((e) => e.is_dir).map((e) => e.name)
          // 必须跟 preParseSnapshot 严格 diff:如果 solution 解析前就已经
          // 有 skill 目录,首次 poll 拿到的 dirs 也会包含非 __pending__ 项,
          // 旧逻辑会立即判完成、但 parser 可能还没真正处理完本次上传。
          const preSet = new Set(preParseSnapshot)
          const newDirs = skillDirs.filter(
            (d) => d !== "__pending__" && !preSet.has(d),
          )
          if (newDirs.length > 0) {
            clearInterval(checkInterval)
            const newLocal = newDirs
            if (newLocal.length > 0) {
              markSkillsUploadedLocally(sessionId, newLocal)
            }
            queryClient.invalidateQueries({ queryKey: ["solution-skills-dirs", sessionId] })
            queryClient.invalidateQueries({ queryKey: ["solution-skills-meta", sessionId] })
            setUploadedFiles([])
            setParsing(false)
          }
        } catch {
          clearInterval(checkInterval)
          setParsing(false)
        }
      }, 3000)

      // Timeout after 2 minutes
      setTimeout(() => {
        clearInterval(checkInterval)
        // 超时也做一次 diff（保险）
        void (async () => {
          try {
            const entries = await apiFetch<Array<{ name: string; is_dir: boolean }>>(
              `/api/sessions/${encodeURIComponent(sessionId)}/ls/solution_name/skills`,
            )
            const dirs = entries.filter((e) => e.is_dir && e.name !== "__pending__").map((e) => e.name)
            const preSet = new Set(preParseSnapshot)
            const newLocal = dirs.filter((d) => !preSet.has(d))
            if (newLocal.length > 0) {
              markSkillsUploadedLocally(sessionId, newLocal)
            }
          } catch {
            // 忽略
          } finally {
            // 超时也要清掉解析状态:之前只在 poll 命中时 setParsing(false),
            // 2 分钟没新 skill 出来时 UI 会卡在 "解析中..." 直到刷新页面。
            setParsing(false)
          }
        })()
        queryClient.invalidateQueries({ queryKey: ["solution-skills-dirs", sessionId] })
        queryClient.invalidateQueries({ queryKey: ["solution-skills-meta", sessionId] })
      }, 120000)
    } catch (error) {
      console.error("Parse failed:", error)
      setParsing(false)
    }
  }

  const handleReset = () => {
    setUploadedFiles([])
    if (fileInputRef.current) fileInputRef.current.value = ""
  }

  return (
    <div className="p-3">
      {/* Upload area */}
      <label
        className="block cursor-pointer rounded-lg border-2 border-dashed border-[hsl(var(--border))] p-6 text-center transition-colors hover:border-purple-500/40 hover:bg-purple-500/5"
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".md,.zip,.json,.py,.txt,.yaml,.yml"
          className="hidden"
          onChange={handleUpload}
        />
        <Upload size={24} className="mx-auto mb-2 text-[hsl(var(--muted-foreground))/50]" />
        <p className="text-sm text-[hsl(var(--muted-foreground))]">
          点击上传文件或压缩包
        </p>
        <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))/70]">
          支持 .md / .zip / .json / .py / .yaml 等格式,多选
        </p>
      </label>

      {/* Upload progress */}
      {uploading && (
        <div className="mt-3 flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
          <Loader2 className="h-3 w-3 animate-spin" />
          上传中...
        </div>
      )}

      {/* Uploaded files list */}
      {uploadedFiles.length > 0 && !uploading && (
        <div className="mt-3 space-y-3">
          <div className="text-xs font-medium text-[hsl(var(--foreground))]">
            已上传 {uploadedFiles.length} 个文件
          </div>
          <div className="max-h-32 overflow-y-auto space-y-1">
            {uploadedFiles.map((f, i) => (
              <div key={i} className="flex items-center gap-1.5 text-xs text-[hsl(var(--muted-foreground))]">
                <Check size={12} className="shrink-0 text-emerald-400" />
                <span className="truncate">{f}</span>
              </div>
            ))}
          </div>

          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleParse}
              disabled={parsing}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-md bg-purple-500 px-3 py-2 text-sm text-white transition-colors hover:bg-purple-600 disabled:opacity-50"
            >
              {parsing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <FileText size={14} />
              )}
              {parsing ? "解析中..." : "解析并注册"}
            </button>
            <button
              type="button"
              onClick={handleReset}
              disabled={parsing}
              className="rounded-md border border-[hsl(var(--border))] px-3 py-2 text-sm text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
            >
              重新选择
            </button>
          </div>

          <p className="text-xs text-[hsl(var(--muted-foreground))/60] leading-relaxed">
            点击"解析并注册"后，AI 将读取上传的文件，提取业务场景并生成标准 SKILL.md 写入 solution_name/skills/
          </p>
        </div>
      )}

      {/* 已解析的技能列表：解析完成后显示，可以从这里删除不需要的 skill */}
      {entries.length > 0 && (
        <div className="mt-5 space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-medium text-[hsl(var(--foreground))]">
              本次本地上传的技能 ({entries.length})
            </h3>
            <span className="text-[10px] text-[hsl(var(--muted-foreground))/60]">
              点击展开查看 SKILL.md
            </span>
          </div>
          {entries.map((entry) => (
            <SkillCard
              key={entry.id}
              entry={entry}
              expanded={expandedIds.has(entry.id)}
              onToggle={() => {
                setExpandedIds((prev) => {
                  const next = new Set(prev)
                  if (next.has(entry.id)) next.delete(entry.id)
                  else next.add(entry.id)
                  return next
                })
              }}
              onDelete={() => handleDelete(entry.id)}
              deleting={deletingId === entry.id}
            />
          ))}
        </div>
      )}

      {/* 本次会话还没本地上传过任何 skill，给个空态提示 */}
      {locallyUploaded.length === 0 && !parsing && !dirsLoading && (
        <div className="mt-5 rounded-lg border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--muted))]/30 p-4 text-center text-xs text-[hsl(var(--muted-foreground))]">
          本次会话还没本地上传过技能。上传并解析后，识别出来的 skill 会出现在这里。
        </div>
      )}
    </div>
  )
}

// ===== Tab 4: BladeHub =====

type BladeHubSkill = {
  id: string
  name: string
  description: string
  org: string
}

function BladeHubTab({ sessionId }: { sessionId: string }) {
  const hubUrl = usePlatformServiceUrl("hub")
  const [searchQuery, setSearchQuery] = useState("")
  const [importing, setImporting] = useState<string | null>(null)
  // 切到其他 tab 时 BladeHubTab 会卸载，importedSkills 必须放在 store 里才能跨 tab 保留
  const importedSkills = useSolutionGenerateStore(
    (s) => s.importedSkillsBySession[sessionId],
  )
  const markSkillImported = useSolutionGenerateStore((s) => s.markSkillImported)
  const unmarkSkillImported = useSolutionGenerateStore((s) => s.unmarkSkillImported)
  const [cancelling, setCancelling] = useState<string | null>(null)
  const queryClient = useQueryClient()

  // 打开 Tab 就加载用户**已安装**的 skill（跟主页 SkillStatusBar 的数据源一致）。
  // 不展示 hub 上所有 skill——用户没 star/install 的不能直接拿来用。
  // 用 SDK 的 skillsApi.listInstalledRegistrySkills 跟其他地方保持一致；
  // 后端透传 skill_registry 的 /api/me/skills（已 star 列表）。
  const { data: allSkills, isLoading, error, refetch } = useQuery({
    queryKey: ["bladehub-installed-skills"],
    queryFn: skillsApi.listInstalledRegistrySkills,
    staleTime: 30_000,
  })

  // 转成展示用的轻量结构
  const displaySkills = useMemo<BladeHubSkill[]>(() => {
    return (allSkills || []).map((s) => {
      const id = s.id || s.name || ""
      return {
        id,
        // 必须用 display_name（中文名），跟 BladeHub (skill_registry) 列表一致；
        // 退到 name（拼音 slug）只在老版本 bh 不返回 display_name 时生效。
        name: s.display_name || s.name || id,
        description: s.description || "",
        org: s.org_display_name || (id.includes("/") ? id.split("/")[0] : "local"),
      }
    })
  }, [allSkills])

  // 搜索框当作客户端过滤
  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return displaySkills
    return displaySkills.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q) ||
        s.org.toLowerCase().includes(q),
    )
  }, [displaySkills, searchQuery])

  const handleImport = async (skill: BladeHubSkill) => {
    // 二次确认：避免误点导致覆盖 solution_name/skills/ 下同名目录
    const ok = window.confirm(
      `确定把「${skill.name}」从 BladeHub 导入到当前 Solution 的 solution_name/skills/ 吗？\n\n源：${skill.id}（${skill.org}）\n目标文件夹：${skill.name}\n\n若目标目录已存在将被覆盖。`,
    )
    if (!ok) return
    setImporting(skill.id)
    try {
      const resp = await apiFetch<{
        success?: boolean
        skill_id?: string
        display_name?: string
        dir_name?: string
        target_path?: string
        description?: string
      }>(`/api/sessions/${encodeURIComponent(sessionId)}/solution-import-skill`, {
        method: "POST",
        body: JSON.stringify({ skill_id: skill.id }),
      })
      if (resp?.dir_name) {
        markSkillImported(sessionId, skill.id, resp.dir_name)
        console.info(`Imported skill to ${resp.target_path} (dir_name=${resp.dir_name})`)
      }
      queryClient.invalidateQueries({ queryKey: ["solution-skills-dirs", sessionId] })
      queryClient.invalidateQueries({ queryKey: ["solution-skills-meta", sessionId] })
    } catch (err) {
      console.error("Import failed:", err)
      const message = err instanceof Error ? err.message : String(err)
      alert(`导入失败：${message}`)
    } finally {
      setImporting(null)
    }
  }

  const handleCancelImport = async (skill: BladeHubSkill) => {
    const dirName = importedSkills?.[skill.id]
    if (!dirName) return
    const ok = window.confirm(
      `确定撤销导入？\n\n会把 solution_name/skills/${dirName}/ 整个目录删掉。\n（对应 BladeHub 上的 star 状态不会被影响）`,
    )
    if (!ok) return
    setCancelling(skill.id)
    try {
      const resp = await apiFetch<{ success?: boolean; deleted?: boolean }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/solution-cancel-import`,
        {
          method: "POST",
          body: JSON.stringify({ dir_name: dirName }),
        },
      )
      if (resp?.deleted) {
        unmarkSkillImported(sessionId, skill.id)
      }
      queryClient.invalidateQueries({ queryKey: ["solution-skills-dirs", sessionId] })
      queryClient.invalidateQueries({ queryKey: ["solution-skills-meta", sessionId] })
    } catch (err) {
      console.error("Cancel import failed:", err)
      const message = err instanceof Error ? err.message : String(err)
      alert(`撤销失败：${message}`)
    } finally {
      setCancelling(null)
    }
  }

  return (
    <div className="p-3">
      {/* 搜索 + 刷新 */}
      <div className="mb-3 flex gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[hsl(var(--muted-foreground))]" size={14} />
          <input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="筛选 BladeHub 技能..."
            className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] pl-9 pr-3 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] outline-none focus-visible:border-[hsl(var(--ring))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"
          />
        </div>
        <button
          type="button"
          onClick={() => refetch()}
          disabled={isLoading}
          className="shrink-0 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          title="刷新"
        >
          {isLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "刷新"}
        </button>
      </div>

      {/* 加载 / 错误 / 列表 */}
      {isLoading ? (
        <div className="flex items-center justify-center p-8">
          <Loader2 className="h-4 w-4 animate-spin text-[hsl(var(--muted-foreground))]" />
        </div>
      ) : error ? (
        <div className="rounded-lg border border-red-500/30 bg-red-500/5 p-3 text-xs text-red-400">
          加载失败：{String((error as Error)?.message || error)}
          <br />
          <span className="text-[10px] opacity-70">
            {hubUrl ? `检查是否已登录，或 BladeHub 服务 ${hubUrl} 是否可访问` : "BladeHub 服务地址未配置"}
          </span>
        </div>
      ) : !displaySkills || displaySkills.length === 0 ? (
        <div className="p-4 text-center text-xs text-[hsl(var(--muted-foreground))]">
          你还没在 BladeHub 安装任何技能
          <br />
          {hubUrl ? (
            <a
              href={hubUrl}
              target="_blank"
              rel="noreferrer"
              className="text-[10px] text-[hsl(var(--primary))] hover:underline"
            >
              去 BladeHub 安装技能后即可使用
            </a>
          ) : (
            <span className="text-[10px] opacity-70">BladeHub 服务地址未配置</span>
          )}
        </div>
      ) : (
        <>
          <div className="mb-2 text-[10px] text-[hsl(var(--muted-foreground))/70]">
            {searchQuery.trim()
              ? `匹配 ${filtered.length} / ${displaySkills.length} 个已安装技能`
              : `共 ${displaySkills.length} 个已安装技能`}
          </div>
          <div className="space-y-2">
            {filtered.map((skill) => (
              <div
                key={skill.id}
                className="flex items-start gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3"
              >
                <Cloud size={14} className="mt-0.5 shrink-0 text-blue-400" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
                    {skill.name}
                  </div>
                  {skill.description && (
                    <div className="mt-0.5 line-clamp-2 text-xs text-[hsl(var(--muted-foreground))]">
                      {skill.description}
                    </div>
                  )}
                  <div className="mt-0.5 truncate text-[10px] text-[hsl(var(--muted-foreground))/60]">
                    {skill.org} · {skill.id}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (importedSkills?.[skill.id]) {
                      handleCancelImport(skill)
                    } else {
                      handleImport(skill)
                    }
                  }}
                  disabled={importing === skill.id || cancelling === skill.id}
                  className={
                    importedSkills?.[skill.id]
                      ? "shrink-0 rounded-md bg-blue-500/15 px-2.5 py-1 text-xs text-blue-400 transition-colors hover:bg-blue-500/25 disabled:opacity-50"
                      : "shrink-0 rounded-md bg-emerald-500/15 px-2.5 py-1 text-xs text-emerald-400 transition-colors hover:bg-emerald-500/25 disabled:opacity-50"
                  }
                >
                  {importing === skill.id || cancelling === skill.id ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : importedSkills?.[skill.id] ? (
                    "取消导入"
                  ) : (
                    "导入"
                  )}
                </button>
              </div>
            ))}
            {filtered.length === 0 && (
              <div className="p-4 text-center text-xs text-[hsl(var(--muted-foreground))]">
                未找到匹配技能
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}
