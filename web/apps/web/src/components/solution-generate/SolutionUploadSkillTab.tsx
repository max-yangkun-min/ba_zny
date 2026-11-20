import { BladeApiError } from "@blade-hq/agent-client"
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

const EMPTY_ARR: readonly string[] = Object.freeze([])

const PARSE_TIMEOUT_MS = 120_000

type WorkspaceFilesChangedDetail = { sessionId?: string; filePath?: string }

function touchesSkillsDir(filePath: string | undefined) {
  return !filePath || filePath.includes("solution_name/skills")
}


export function SolutionUploadSkillTab({ sessionId }: { sessionId: string }) {
  const [uploading, setUploading] = useState(false)
  const [parsing, setParsing] = useState(false)
  const [uploadedFiles, setUploadedFiles] = useState<string[]>([])
  const { expandedIds, toggleExpanded } = useExpandedIds()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const queryClient = useQueryClient()

  const locallyUploaded = useSkillLibraryStore(
    (s) => s.locallyUploadedSkillsBySession[sessionId] ?? EMPTY_ARR,
  )
  const markSkillsUploadedLocally = useSkillLibraryStore((s) => s.markSkillsUploadedLocally)
  const unmarkSkillUploadedLocally = useSkillLibraryStore((s) => s.unmarkSkillUploadedLocally)

  const { deletingId, handleDelete, dialog } = useDeleteSolutionSkill(sessionId, (skillId) =>
    unmarkSkillUploadedLocally(sessionId, skillId),
  )

  const { entries, dirsLoading } = useSolutionSkills(
    sessionId,
    "upload-tab",
    locallyUploaded.length > 0
      ? (ids) => {
          const idSet = new Set(ids)
          return locallyUploaded.filter((id) => idSet.has(id))
        }
      : () => [],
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
      toast.error(error instanceof BladeApiError ? error.message : "上传失败")
    } finally {
      setUploading(false)
    }
  }

  const handleParse = async () => {
    if (uploadedFiles.length === 0) return

    let preParseSnapshot: string[] = []
    try {
      preParseSnapshot = await listSolutionSkillDirs(sessionId)
    } catch {
    }
    const preSet = new Set(preParseSnapshot)
    const listNewDirs = async () =>
      (await listSolutionSkillDirs(sessionId)).filter((d) => !preSet.has(d))

    setParsing(true)
    try {
      const fileList = uploadedFiles.join("、")
      void sendSessionMessage(
        sessionId,
        `请帮我解析上传到工作区的文件（${fileList}），使用 skill_parser 技能将它们解析成标准格式的技能，注册到 solution_name/skills/ 下。`,
      )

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

      setTimeout(() => {
        stopWatching()
        void (async () => {
          try {
            const newLocal = await listNewDirs()
            if (newLocal.length > 0) {
              markSkillsUploadedLocally(sessionId, newLocal)
            }
          } catch {
          } finally {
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

      {uploading && (
        <div className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3 w-3 animate-spin" />
          上传中...
        </div>
      )}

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

      {locallyUploaded.length === 0 && !parsing && !dirsLoading && (
        <div className="mt-5 rounded-lg border border-dashed border-border bg-muted/30 p-4 text-center text-xs text-muted-foreground">
          本次会话还没本地上传过技能。上传并解析后，识别出来的 skill 会出现在这里。
        </div>
      )}
    </div>
  )
}
