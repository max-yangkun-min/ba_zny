import { sendSessionMessage, uploadFiles } from "@/agent"
import { useQueryClient } from "@tanstack/react-query"
import { Check, FileText, Loader2, Upload } from "lucide-react"
import { useRef, useState } from "react"
import { toast } from "sonner"
import { useSkillLibraryStore } from "./skill-library-store"
import {
  SkillCard,
  invalidateSolutionSkillLists,
  listSolutionSkillDirs,
  useDeleteSolutionSkill,
  useExpandedIds,
  useSolutionSkills,
} from "./solution-skill-list"

// 稳定空数组：Zustand selector 必须返回相同引用，避免每次渲染触发 selector 重算
const EMPTY_ARR: readonly string[] = Object.freeze([])

/** 解析超时：两分钟还没出现新技能目录就收尾。 */
const PARSE_TIMEOUT_MS = 120_000

type WorkspaceFilesChangedDetail = { sessionId?: string; filePath?: string }

/** 没带路径（整体变更）或路径落在技能目录下的文件变更，才可能带来新技能。 */
function touchesSkillsDir(filePath: string | undefined) {
  return !filePath || filePath.includes("solution_name/skills")
}

// ===== Tab 3: 本地上传 =====

export function SolutionUploadSkillTab({ sessionId }: { sessionId: string }) {
  const [uploading, setUploading] = useState(false)
  const [parsing, setParsing] = useState(false)
  const [uploadedFiles, setUploadedFiles] = useState<string[]>([])
  const { expandedIds, toggleExpanded } = useExpandedIds()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const queryClient = useQueryClient()

  // 持久化的「本会话本地上传过的 skill id」清单
  const locallyUploaded = useSkillLibraryStore(
    (s) => s.locallyUploadedSkillsBySession[sessionId] ?? EMPTY_ARR,
  )
  const markSkillsUploadedLocally = useSkillLibraryStore((s) => s.markSkillsUploadedLocally)
  const unmarkSkillUploadedLocally = useSkillLibraryStore((s) => s.unmarkSkillUploadedLocally)

  const { deletingId, handleDelete, dialog } = useDeleteSolutionSkill(sessionId, (skillId) =>
    // 同时从本地上传清单里移除
    unmarkSkillUploadedLocally(sessionId, skillId),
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

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files
    if (!files || files.length === 0) return

    setUploading(true)
    try {
      const result = await uploadFiles(sessionId, ".", files)
      if (result.failed.length > 0) {
        console.warn("部分文件上传失败:", result.failed)
      }
      setUploadedFiles(result.uploaded || [])
    } catch (error) {
      console.error("Upload failed:", error)
      toast.error("上传失败，请重试")
    } finally {
      setUploading(false)
    }
  }

  const handleParse = async () => {
    if (uploadedFiles.length === 0) return

    // 先快照一份「解析前已有的 skill 列表」，解析完成后用 diff 找出新增的、本地上传的 skill
    let preParseSnapshot: string[] = []
    try {
      preParseSnapshot = await listSolutionSkillDirs(sessionId)
    } catch {
      // 忽略：第一次上传时拉目录失败不要阻塞解析
    }
    // 必须跟 preParseSnapshot 严格 diff：如果 solution 解析前就已经有 skill 目录，
    // 首次检查拿到的 dirs 也会包含非 __pending__ 项，不 diff 会立即判完成、
    // 但 parser 可能还没真正处理完本次上传。
    const preSet = new Set(preParseSnapshot)
    const listNewDirs = async () =>
      (await listSolutionSkillDirs(sessionId)).filter((d) => !preSet.has(d))

    setParsing(true)
    try {
      // Send message to agent via socket to parse uploaded files
      const fileList = uploadedFiles.join("、")
      void sendSessionMessage(
        sessionId,
        `请帮我解析上传到工作区的文件（${fileList}），使用 skill_parser 技能将它们解析成标准格式的技能，注册到 solution_name/skills/ 下。`,
      )

      // 等新技能目录出现：跟着服务端推送的工作区文件变更检查，不再定时轮询。
      // 监听不随本 Tab 卸载而停——用户切到别的 Tab 时解析仍在进行，出现的新技能
      // 仍要记进「本地上传」清单；两分钟超时后一定收尾，不会常驻。
      let watching = true
      let checking = false
      let recheck = false
      const stopWatching = () => {
        watching = false
        window.removeEventListener("blade:workspace-files-changed", onFilesChanged)
      }
      const check = async () => {
        if (!watching) return
        if (checking) {
          recheck = true
          return
        }
        checking = true
        try {
          const newDirs = await listNewDirs()
          if (watching && newDirs.length > 0) {
            stopWatching()
            markSkillsUploadedLocally(sessionId, newDirs)
            invalidateSolutionSkillLists(queryClient, sessionId)
            setUploadedFiles([])
            setParsing(false)
          }
        } catch {
          // 目录还没建出来或列目录瞬时失败：继续等下一次文件变更，两分钟超时统一收尾。
        } finally {
          checking = false
          if (recheck && watching) {
            recheck = false
            void check()
          }
        }
      }
      function onFilesChanged(event: Event) {
        const detail = (event as CustomEvent<WorkspaceFilesChangedDetail>).detail
        if (detail?.sessionId !== sessionId || !touchesSkillsDir(detail.filePath)) return
        void check()
      }
      window.addEventListener("blade:workspace-files-changed", onFilesChanged)

      // Timeout after 2 minutes
      setTimeout(() => {
        stopWatching()
        // 超时也做一次 diff（保险）
        void (async () => {
          try {
            const newLocal = await listNewDirs()
            if (newLocal.length > 0) {
              markSkillsUploadedLocally(sessionId, newLocal)
            }
          } catch {
            // 忽略
          } finally {
            // 超时也要清掉解析状态:之前只在检查命中时 setParsing(false),
            // 2 分钟没新 skill 出来时 UI 会卡在 "解析中..." 直到刷新页面。
            setParsing(false)
          }
        })()
        invalidateSolutionSkillLists(queryClient, sessionId)
      }, PARSE_TIMEOUT_MS)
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
      {dialog}
      {/* Upload area */}
      <label className="block cursor-pointer rounded-lg border-2 border-dashed border-border p-6 text-center transition-colors hover:border-purple-500/40 hover:bg-purple-500/5">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".md,.zip,.json,.py,.txt,.yaml,.yml"
          className="hidden"
          onChange={handleUpload}
        />
        <Upload size={24} className="mx-auto mb-2 text-[hsl(var(--muted-foreground))/50]" />
        <p className="text-sm text-muted-foreground">点击上传文件或压缩包</p>
        <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))/70]">
          支持 .md / .zip / .json / .py / .yaml 等格式,多选
        </p>
      </label>

      {/* Upload progress */}
      {uploading && (
        <div className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3 w-3 animate-spin" />
          上传中...
        </div>
      )}

      {/* Uploaded files list */}
      {uploadedFiles.length > 0 && !uploading && (
        <div className="mt-3 space-y-3">
          <div className="text-xs font-medium text-foreground">
            已上传 {uploadedFiles.length} 个文件
          </div>
          <div className="max-h-32 overflow-y-auto space-y-1">
            {uploadedFiles.map((f, i) => (
              <div key={i} className="flex items-center gap-1.5 text-xs text-muted-foreground">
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
              {parsing ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText size={14} />}
              {parsing ? "解析中..." : "解析并注册"}
            </button>
            <button
              type="button"
              onClick={handleReset}
              disabled={parsing}
              className="rounded-md border border-border px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-accent disabled:opacity-50"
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
            <h3 className="text-xs font-medium text-foreground">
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
              onToggle={() => toggleExpanded(entry.id)}
              onDelete={() => handleDelete(entry.id)}
              deleting={deletingId === entry.id}
            />
          ))}
        </div>
      )}

      {/* 本次会话还没本地上传过任何 skill，给个空态提示 */}
      {locallyUploaded.length === 0 && !parsing && !dirsLoading && (
        <div className="mt-5 rounded-lg border border-dashed border-border bg-muted/30 p-4 text-center text-xs text-muted-foreground">
          本次会话还没本地上传过技能。上传并解析后，识别出来的 skill 会出现在这里。
        </div>
      )}
    </div>
  )
}
