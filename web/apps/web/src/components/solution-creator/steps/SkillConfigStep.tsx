import { useRef, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  Archive,
  File,
  FolderUp,
  Loader2,
  Trash2,
  Upload,
  Wrench,
} from "lucide-react"
import { toast } from "sonner"
import { apiFetchResponse } from "@/agent"
import {
  useSolutionCreatorStore,
  useSkillConfig,
  useIsSaving,
} from "../../../stores/solution-creator-store"
import { WizardFooter, WizardStepLayout } from "../wizard-ui"
import { uploadSkillFolder, uploadSkillZip } from "../skill-upload"

interface SkillConfigStepProps {
  sessionId: string
}

type UploadedFile = {
  name: string
  path: string
  is_dir: boolean
}

export function SkillConfigStep({ sessionId }: SkillConfigStepProps) {
  const skillConfig = useSkillConfig()
  const isSaving = useIsSaving()
  const setCurrentStep = useSolutionCreatorStore((s) => s.setCurrentStep)
  const markStepCompleted = useSolutionCreatorStore((s) => s.markStepCompleted)
  const queryClient = useQueryClient()

  const [uploading, setUploading] = useState(false)
  const [uploadHint, setUploadHint] = useState<string | null>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const zipInputRef = useRef<HTMLInputElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // 列出 skills_upload 目录下的文件
  const { data: uploadedFiles, refetch: refetchUploaded } = useQuery<UploadedFile[]>({
    queryKey: ["session", sessionId, "skills_upload"],
    queryFn: async () => {
      const resp = await apiFetchResponse(
        `/api/sessions/${encodeURIComponent(sessionId)}/ls/skills_upload`,
        { expectOk: false },
      )
      if (!resp.ok) return []
      return (await resp.json()) as UploadedFile[]
    },
    enabled: Boolean(sessionId),
  })

  const handleNext = () => {
    markStepCompleted("skill-config")
    setCurrentStep("role-definition")
  }

  const handleBack = () => setCurrentStep("basic-config")

  const handleSkip = () => {
    markStepCompleted("skill-config")
    setCurrentStep("role-definition")
  }

  const refreshUploaded = async () => {
    await refetchUploaded()
    await queryClient.invalidateQueries({ queryKey: ["session", sessionId, "skills_upload"] })
  }

  // 上传文件夹
  const handleFolderUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    setUploading(true)
    setUploadHint(null)
    try {
      const result = await uploadSkillFolder(sessionId, files, {
        onProgress: (message) => setUploadHint(message),
      })
      if (result.failed.length > 0) {
        toast.warning(`部分文件上传失败（${result.failed.length} 个）`)
      }
      await refreshUploaded()
      toast.success(`已上传技能：${result.skillName}`)
    } catch (error) {
      toast.error((error as Error).message || "上传失败")
    } finally {
      setUploading(false)
      setUploadHint(null)
      if (folderInputRef.current) folderInputRef.current.value = ""
    }
  }

  // 上传 zip
  const handleZipUpload = async (files: FileList | null) => {
    const file = files?.[0]
    if (!file) return
    setUploading(true)
    setUploadHint(null)
    try {
      const result = await uploadSkillZip(sessionId, file, {
        onProgress: (message) => setUploadHint(message),
      })
      await refreshUploaded()
      toast.success(`已解压 ${result.extracted} 个文件`)
    } catch (error) {
      toast.error((error as Error).message || "解压失败")
    } finally {
      setUploading(false)
      setUploadHint(null)
      if (zipInputRef.current) zipInputRef.current.value = ""
    }
  }

  // 上传多个文件（直接上传到 skills_upload 根目录）
  const handleFileUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    setUploading(true)
    setUploadHint(null)
    try {
      const formData = new FormData()
      const paths: string[] = []
      for (const file of Array.from(files)) {
        formData.append("files", file)
        paths.push(file.name)
      }
      formData.append("paths", JSON.stringify(paths))

      const resp = await apiFetchResponse(
        `/api/sessions/${encodeURIComponent(sessionId)}/upload/skills_upload`,
        {
          method: "POST",
          body: formData,
          expectOk: false,
        },
      )
      if (!resp.ok) {
        const payload = (await resp.json().catch(() => null)) as { detail?: string } | null
        throw new Error(payload?.detail || `上传失败 (${resp.status})`)
      }
      await refreshUploaded()
      toast.success(`已上传 ${files.length} 个文件`)
    } catch (error) {
      toast.error((error as Error).message || "上传失败")
    } finally {
      setUploading(false)
      setUploadHint(null)
      if (fileInputRef.current) fileInputRef.current.value = ""
    }
  }

  // 删除文件/文件夹
  const handleDelete = async (path: string) => {
    try {
      const resp = await apiFetchResponse(
        `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(path)}`,
        { method: "DELETE", expectOk: false },
      )
      if (!resp.ok) throw new Error("删除失败")
      await refreshUploaded()
      toast.success("已删除")
    } catch (error) {
      toast.error((error as Error).message || "删除失败")
    }
  }

  return (
    <WizardStepLayout
      title="技能配置"
      description="上传技能文件到 skills_upload 文件夹。支持上传文件夹、压缩包或多个文件。"
      footer={
        <WizardFooter
          onBack={handleBack}
          onPrimary={() => void handleNext()}
          primaryLoading={isSaving || uploading}
          secondary={
            <button
              type="button"
              onClick={handleSkip}
              disabled={isSaving || uploading}
              className="inline-flex items-center rounded-lg border border-[hsl(var(--border))] px-4 py-2 text-sm font-medium text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
            >
              跳过此步
            </button>
          }
        />
      }
    >
      <div className="space-y-6">
        {/* 上传区域 */}
        <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5">
          <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold">上传技能文件</h3>
              <p className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
                文件会上传到工作区的 skills_upload 目录。每个技能应包含 SKILL.md 文件。
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-2 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm font-medium transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
              >
                {uploading ? <Loader2 size={16} className="animate-spin" /> : <File size={16} />}
                上传文件
              </button>
              <button
                type="button"
                disabled={uploading}
                onClick={() => folderInputRef.current?.click()}
                className="inline-flex items-center gap-2 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm font-medium transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
              >
                {uploading ? <Loader2 size={16} className="animate-spin" /> : <FolderUp size={16} />}
                上传文件夹
              </button>
              <button
                type="button"
                disabled={uploading}
                onClick={() => zipInputRef.current?.click()}
                className="inline-flex items-center gap-2 rounded-lg bg-[hsl(var(--primary))] px-3 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {uploading ? <Loader2 size={16} className="animate-spin" /> : <Archive size={16} />}
                上传压缩包
              </button>
            </div>
          </div>

          {uploadHint ? (
            <p className="mb-3 text-xs text-[hsl(var(--muted-foreground))]">{uploadHint}</p>
          ) : null}

          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => void handleFileUpload(event.target.files)}
          />
          <input
            ref={folderInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => void handleFolderUpload(event.target.files)}
            // biome-ignore lint/suspicious/noExplicitAny: webkitdirectory is non-standard
            {...({ webkitdirectory: "" } as any)}
          />
          <input
            ref={zipInputRef}
            type="file"
            accept=".zip,application/zip"
            className="hidden"
            onChange={(event) => void handleZipUpload(event.target.files)}
          />
        </section>

        {/* 已上传文件列表 */}
        <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5">
          <h3 className="mb-3 text-sm font-semibold">已上传文件 (skills_upload/)</h3>
          {uploadedFiles && uploadedFiles.length > 0 ? (
            <div className="space-y-1">
              {uploadedFiles.map((f) => (
                <div
                  key={f.path}
                  className="flex items-center justify-between rounded-lg border border-[hsl(var(--border))] px-3 py-2"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {f.is_dir ? (
                      <FolderUp size={14} className="shrink-0 text-amber-400" />
                    ) : (
                      <File size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
                    )}
                    <span className="truncate text-sm font-mono">{f.name}</span>
                    {f.is_dir && (
                      <span className="rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
                        技能目录
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleDelete(f.path)}
                    className="shrink-0 rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-red-400"
                    title="删除"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-[hsl(var(--border))] px-6 py-10 text-center">
              <Upload size={24} className="mb-3 text-[hsl(var(--muted-foreground))]" />
              <p className="text-sm text-[hsl(var(--foreground))]">还没有上传任何技能</p>
              <p className="mt-1 max-w-sm text-xs leading-5 text-[hsl(var(--muted-foreground))]">
                点击上方按钮上传技能文件或文件夹
              </p>
            </div>
          )}
        </section>

        {/* 已选择共享技能摘要 */}
        {skillConfig.imported_skills.length > 0 && (
          <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5">
            <h3 className="mb-2 text-sm font-semibold">已选共享技能</h3>
            <div className="flex flex-wrap gap-2">
              {skillConfig.imported_skills.map((skill) => (
                <span
                  key={skill}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[hsl(var(--border))] px-2.5 py-1.5 text-xs"
                >
                  <Wrench size={12} className="text-emerald-500" />
                  {skill}
                </span>
              ))}
            </div>
          </section>
        )}
      </div>
    </WizardStepLayout>
  )
}
