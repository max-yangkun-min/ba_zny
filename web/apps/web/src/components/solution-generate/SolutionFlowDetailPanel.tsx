import {
  BookOpen,
  ChevronRight,
  Database,
  FileText,
  ScrollText,
  Share2,
  User,
  X,
} from "lucide-react"
import { GRAPH_RESOURCE_THEME, GRAPH_ROLE_THEME, GRAPH_SKILL_THEME, GRAPH_SOLUTION_THEME } from "./solution-flow-graph"
import { Field, Label, SkillDetailBody } from "./solution-flow-skill-detail"

// ===== Detail Panel =====

export type DetailItem = {
  kind: "solution" | "role" | "skill" | "resource"
  data: Record<string, unknown>
}

export function DetailPanel({ item, onClose }: { item: DetailItem | null; onClose: () => void }) {
  if (!item) return null

  const { kind, data: rawData } = item
  const d = rawData as Record<string, unknown>
  const desc = d.description as string | undefined
  const name = d.name as string | undefined
  const id = d.id as string | undefined
  const promptFull = (d.prompt_full as string | undefined) || (d.prompt_summary as string | undefined)
  const hasPrompt = Boolean((d.has_prompt as boolean | undefined) ?? promptFull?.trim())
  const localSkills = d.local_skills as string[] | undefined
  const importedSkills = d.imported_skills as string[] | undefined
  const associatedSkills = [...(localSkills ?? []), ...(importedSkills ?? [])]
  const _skillSummary = d.summary as string | undefined
  const _stepCount = d.step_count as number | undefined
  const _tools = d.tools as string[] | undefined
  const rType = d.type as string | undefined
  const subtype = d.subtype as string | undefined
  const filePath = (d.file_path as string | undefined) || id
  const sourceDir = d.source_dir as string | undefined
  const resourceContent = d.content as string | null | undefined
  const contentType = d.content_type as string | undefined
  const sizeBytes = d.size_bytes as number | undefined
  const contentTruncated = Boolean(d.content_truncated)

  const formatBytes = (bytes?: number) => {
    if (bytes == null || Number.isNaN(bytes)) return ""
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }

  return (
    <div className="absolute right-3 top-3 bottom-3 z-20 flex w-[420px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl backdrop-blur-sm animate-in slide-in-from-right-4 fade-in duration-200">
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          {kind === "solution" && (
            <Share2 size={15} style={{ color: GRAPH_SOLUTION_THEME.muted }} />
          )}
          {kind === "role" && (
            <User size={15} style={{ color: GRAPH_ROLE_THEME.muted }} />
          )}
          {kind === "skill" && (
            <BookOpen size={15} style={{ color: GRAPH_SKILL_THEME.muted }} />
          )}
          {kind === "resource" && (
            <Database size={15} style={{ color: GRAPH_RESOURCE_THEME.muted }} />
          )}
          <span className="text-sm font-semibold text-foreground">
            {kind === "solution" && "Solution 详情"}
            {kind === "role" && "角色详情"}
            {kind === "skill" && "技能详情"}
            {kind === "resource" && "资源详情"}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭详情面板"
          className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X size={14} />
        </button>
      </div>

      {/* Content */}
      <div className={`min-h-0 flex-1 p-4 ${kind === "role" || kind === "resource" ? "flex flex-col overflow-hidden" : "overflow-y-auto"}`}>
        {kind === "solution" && (
          <div className="space-y-3">
            <Field label="名称" value={name || ""} />
            <Field label="ID" value={id || ""} />
            {desc && (
              <div>
                <Label>描述</Label>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{desc}</p>
              </div>
            )}
          </div>
        )}

        {kind === "role" && (
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            <div className="shrink-0 space-y-3">
              <Field label="角色名称" value={name || ""} />
              <Field label="ID" value={id || ""} />
              {desc && (
                <div>
                  <Label>职责描述</Label>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{desc}</p>
                </div>
              )}
              {associatedSkills.length ? (
                <div>
                  <Label>关联技能</Label>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {associatedSkills.map((s: string) => (
                      <span
                        key={s}
                        className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-400"
                      >
                        <ChevronRight size={10} />
                        {s}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
            {hasPrompt ? (
              <div className="flex min-h-0 flex-1 flex-col">
                <Label>角色提示词</Label>
                <pre className="mt-1.5 min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border/60 bg-muted p-3 font-mono text-[11px] leading-relaxed text-foreground">
                  {promptFull}
                </pre>
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center rounded-lg border border-dashed border-border bg-muted/40 px-4 text-center">
                <ScrollText size={20} className="mb-2 text-muted-foreground/50" />
                <p className="text-xs text-muted-foreground">尚未配置角色提示词</p>
                <p className="mt-1 text-[10px] text-muted-foreground/70">
                  `solution_name/roles/{id}/AGENTS.md.j2`
                </p>
              </div>
            )}
          </div>
        )}

        {kind === "skill" && <SkillDetailBody data={d} />}

        {kind === "resource" && (
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            <div className="shrink-0 space-y-3">
              <Field label="资源名称" value={name || ""} />
              <Field label="文件路径" value={filePath ?? ""} />
              {sourceDir && <Field label="来源目录" value={sourceDir} />}
              <Field label="类型" value={rType || ""} />
              {subtype && <Field label="子类型" value={subtype} />}
              {sizeBytes != null && sizeBytes > 0 && (
                <Field label="文件大小" value={formatBytes(sizeBytes)} />
              )}
              {desc && desc !== `${sourceDir}/ 下的文件` && (
                <div>
                  <Label>描述</Label>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{desc}</p>
                </div>
              )}
            </div>
            <div className="flex min-h-0 flex-1 flex-col">
              <Label>文件内容</Label>
              {resourceContent != null && resourceContent !== "" ? (
                <>
                  {contentTruncated && (
                    <p className="mt-1 text-[10px] text-muted-foreground">
                      文件较大，仅展示前 512 KB
                    </p>
                  )}
                  <pre className="mt-1.5 min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border/60 bg-muted p-3 font-mono text-[11px] leading-relaxed text-foreground">
                    {resourceContent}
                  </pre>
                </>
              ) : (
                <div className="mt-1.5 flex min-h-0 flex-1 flex-col items-center justify-center rounded-lg border border-dashed border-border bg-muted/40 px-4 text-center">
                  <FileText size={20} className="mb-2 text-muted-foreground/50" />
                  <p className="text-xs text-muted-foreground">
                    {contentType === "binary"
                      ? "二进制文件，无法在图谱内预览"
                      : contentType === "unreadable"
                        ? "无法读取文件内容"
                        : "暂无文本内容"}
                  </p>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
