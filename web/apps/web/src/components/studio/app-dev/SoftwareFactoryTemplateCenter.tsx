import { useCopy } from "@/agent/lib/pack-copy"
import { type MessageContent, stopSession } from "@/agent"
import {
  ChatInput,
  type ChatSendOptions,
  type ComposerAttachment,
} from "@/agent/chat-host/ChatInput"
import { createProject } from "@/components/agent-board/api/projects"
import { useMediaQuery } from "@/hooks/use-media-query"
import type { FactoryProject } from "@/lib/factory-projects"
import { queryKeys } from "@/lib/query-keys"
import { useQueryClient } from "@tanstack/react-query"
import { ChevronRight, Folder, FolderInput, LayoutTemplate } from "lucide-react"
import { useCallback, useRef, useState } from "react"
import { useLocation } from "wouter"
import { FactoryRecentProjectsLoading, FactoryTemplatesLoading } from "./factory-loading"
import { registerInitializingFactorySession } from "./factory-session"
import {
  compactText,
  difficultyLabel,
  type FactoryTemplate,
  formatMinutes,
  TEMPLATE_PROMPT_CHIPS,
} from "./factory-templates"
import type { ProjectTaskSummary } from "@/components/agent-board/api/types"
import { countOpenTasks, formatRelativeTime } from "./project-summary"
import { WorkspaceImportDialog, type WorkspaceImportMode } from "./WorkspaceImportDialog"

export function SoftwareFactoryTemplateCenter({
  templates,
  selectedTemplate,
  templatesLoading,
  templatesError,
  projects,
  projectsLoading,
  taskSummaryByProjectId,
  onOpenProject,
  onOpenProjects,
  onSelectTemplate,
  onOpenTemplateDetail,
  draftRequirement,
  onDraftRequirementChange,
  onPromptChip,
}: {
  templates: FactoryTemplate[]
  selectedTemplate?: FactoryTemplate
  templatesLoading: boolean
  templatesError: boolean
  projects: FactoryProject[]
  projectsLoading: boolean
  taskSummaryByProjectId: Map<number, ProjectTaskSummary>
  onOpenProject: (projectId: number) => void
  onOpenProjects: () => void
  onSelectTemplate: (id: string) => void
  onOpenTemplateDetail: (template: FactoryTemplate) => void
  draftRequirement: string
  onDraftRequirementChange: (value: string) => void
  onPromptChip: (text: string) => void
}) {
  const queryClient = useQueryClient()
  const [, navigate] = useLocation()
  const isMobile = useMediaQuery("(max-width: 1024px)")
  const [composerAttachments, setComposerAttachments] = useState<ComposerAttachment[]>([])
  const [workspaceImportMode, setWorkspaceImportMode] = useState<WorkspaceImportMode | null>(null)
  const preparedTargetRef = useRef<{
    sessionId: string
    projectId: number
  } | null>(null)
  const recentProjects = [...projects].sort((a, b) => {
    if (a.is_favorite !== b.is_favorite) return a.is_favorite ? -1 : 1
    return Date.parse(b.updated_at || b.created_at) - Date.parse(a.updated_at || a.created_at)
  })

  const ensureFactoryProject = useCallback(
    async (
      draftText: string,
      options?: Pick<ChatSendOptions, "model" | "thinkingOverride" | "reasoningLevel">,
    ) => {
      const prepared = preparedTargetRef.current
      if (prepared) return prepared
      const pendingFiles = composerAttachments.flatMap((attachment) =>
        attachment.status === "pending" && attachment.file ? [attachment.file] : [],
      )
      const project = await createProject(
        {
          description: "",
          create_mode: "blank",
          model: options?.model || undefined,
          enable_thinking: options?.thinkingOverride,
          original_requirement: draftText,
          reasoning_level: options?.reasoningLevel,
        },
        pendingFiles.length > 0 ? pendingFiles : undefined,
      )
      const sessionId = project.initialization_session_id
      if (!sessionId) throw new Error("项目对话创建失败")
      const target = { sessionId, projectId: project.id }
      preparedTargetRef.current = target
      registerInitializingFactorySession(sessionId, {
        intent: "",
        biz_role_id: "default",
        is_persistent: true,
      })
      return target
    },
    [composerAttachments],
  )

  const handleComposerSend = useCallback(
    async (message: MessageContent, options?: ChatSendOptions) => {
      const plainText = typeof message === "string"
        ? message
        : message
            .flatMap((part) => part.type === "text" ? [part.text] : [])
            .join("\n")
      try {
        const prepared = preparedTargetRef.current
        if (options?.targetSessionId && options.targetSessionId !== prepared?.sessionId) {
          throw new Error("会话准备失败")
        }
        const target = prepared ?? (await ensureFactoryProject(plainText, options))
        await queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.projects })
        navigate(`/p/${target.projectId}/chat/${target.sessionId}`)
        return true
      } catch (error) {
        throw error instanceof Error ? error : new Error("创建项目对话失败")
      }
    },
    [ensureFactoryProject, navigate, queryClient],
  )

  const ensureFactoryUploadSession = useCallback(
    async (
      draftText: string,
      options?: Pick<ChatSendOptions, "model" | "thinkingOverride" | "reasoningLevel">,
    ) => {
      const target = await ensureFactoryProject(draftText, options)
      return { sessionId: target.sessionId, pendingFilesHandled: true }
    },
    [ensureFactoryProject],
  )

  const badge = useCopy("factory.hero.badge")
  const title = useCopy("factory.hero.title")
  const description = useCopy("factory.hero.description")

  const stopFactorySend = async () => {
    const sessionId = preparedTargetRef.current?.sessionId
    if (sessionId) {
      await stopSession(sessionId)
    }
  }

  return (
    <section
      id="factory-hero-section"
      className="factory-home-section mx-auto max-w-[1280px] scroll-mt-4 px-3 pb-12 pt-[120px] sm:px-4 sm:pb-[90px] sm:pt-[168px]"
    >
      <div className="text-center">
        {badge && (
          <div className="mx-auto inline-flex items-center gap-2 rounded-full bg-muted px-3 py-1 text-[11px] font-semibold text-foreground sm:text-xs">
            <span className="h-1.5 w-1.5 rounded-full bg-primary" />
            {badge}
          </div>
        )}
        <h1
          data-serif-title
          className={`home-greeting-in swf-serif text-[28px] font-normal leading-[1.15] text-foreground sm:text-[36px] ${badge ? "mt-4 sm:mt-5" : ""}`}
        >
          {title}
        </h1>
        {description && (
          <p className="mx-auto mt-3 max-w-[320px] text-sm leading-6 text-muted-foreground sm:mt-4 sm:max-w-none sm:text-base">
            {description}
          </p>
        )}
      </div>

        <div className="mx-auto mt-6 max-w-[760px] rounded-[16px] text-left sm:mt-8 sm:rounded-[16px]">
          <ChatInput
            onSend={handleComposerSend}
            onStop={stopFactorySend}
            isStreaming={false}
            mode="executing"
            ensureSession={ensureFactoryUploadSession}
            externalDraft={{ value: draftRequirement, setValue: onDraftRequirementChange }}
            externalAttachments={{ value: composerAttachments, setValue: setComposerAttachments }}
            maxWidthClassName="max-w-none"
            className="bg-transparent! p-0!"
            innerClassName="w-full"
            inputLabel="描述你想要的软件"
            placeholderText="输入 / 调用技能，输入 @ 引用文件…"
            typewriterPlaceholder
          />
        </div>

        <div className="mx-auto mt-4 flex max-w-[760px] flex-wrap justify-center gap-2 sm:mt-5 sm:gap-2.5">
          <button
            type="button"
            onClick={() => setWorkspaceImportMode("cloud")}
            style={{ animationDelay: "calc(150ms + var(--motion-stagger) * 0)" }}
            className="home-scenario-in inline-flex h-9 items-center gap-2 rounded-[12px] border border-border bg-muted px-3 text-[13px] font-semibold text-foreground transition sm:px-4 sm:text-sm"
          >
            <FolderInput size={16} />
            导入项目
          </button>
          {TEMPLATE_PROMPT_CHIPS.map(({ label, icon: SceneIcon }, index) => (
            <button
              key={label}
              type="button"
              onClick={() => onPromptChip(label)}
              style={{ animationDelay: `calc(150ms + var(--motion-stagger) * ${index + 1})` }}
              className="home-scenario-in inline-flex h-9 items-center gap-2 rounded-[12px] border border-border bg-transparent px-3 text-[13px] font-medium text-muted-foreground transition hover:border-[hsl(var(--swf-border-strong))] hover:text-foreground sm:pr-4 sm:text-sm"
            >
              <span className="grid h-6 w-6 place-items-center rounded-[8px] bg-muted text-foreground">
                <SceneIcon size={14} />
              </span>
              {label}
            </button>
          ))}
        </div>

        {workspaceImportMode ? (
          <WorkspaceImportDialog
            initialMode={workspaceImportMode}
            compact={isMobile}
            onClose={() => setWorkspaceImportMode(null)}
            onImported={async (project) => {
              setWorkspaceImportMode(null)
              await queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.projects })
              navigate(`/p/${project.id}/chat/${project.initialization_session_id}`)
            }}
          />
        ) : null}

        <div className="factory-home-block factory-home-lead mt-40">
          <div className="mb-4 flex items-end justify-between gap-4">
            <div>
              <h2 className="text-[19px] font-medium tracking-tight text-foreground">最近项目</h2>
              <p className="mt-1 text-sm text-muted-foreground">继续上次的工作</p>
            </div>
            <button
              type="button"
              onClick={onOpenProjects}
              className="text-sm font-medium text-foreground transition-colors duration-[120ms] ease-out hover:text-muted-foreground"
            >
              查看全部
            </button>
          </div>
          {projectsLoading ? (
            <FactoryRecentProjectsLoading />
          ) : recentProjects.length > 0 ? (
            <div className="-mx-1 flex snap-x gap-3 overflow-x-auto px-1 pb-2">
              {recentProjects.map((project) => {
                const openTaskCount = countOpenTasks(taskSummaryByProjectId.get(project.id))
                return (
                  <button
                    key={project.id}
                    type="button"
                    onClick={() => onOpenProject(project.id)}
                    className="factory-recent-card group min-h-[132px] w-[292px] shrink-0 snap-start rounded-[12px] border border-border bg-card p-4 text-left transition hover:border-[hsl(var(--swf-border-strong))]"
                  >
                    <span className="flex items-start justify-between gap-3">
                      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[8px] bg-muted text-muted-foreground">
                        <Folder size={18} />
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {formatRelativeTime(project.updated_at || project.created_at)}
                      </span>
                    </span>
                    <span className="mt-3 block truncate text-sm font-medium text-foreground">{project.name}</span>
                    <span className="mt-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span>{openTaskCount > 0 ? `${openTaskCount} 项正在进行` : "最近更新"}</span>
                      <ChevronRight size={14} className="transition-transform group-hover:translate-x-0.5" />
                    </span>
                  </button>
                )
              })}
            </div>
          ) : (
            <div className="rounded-[12px] border border-dashed border-border bg-card/60 px-4 py-8 text-center text-sm text-muted-foreground">
              还没有项目，从上方描述你的需求开始创建
            </div>
          )}
        </div>

        <div id="factory-templates-section" className="factory-home-block mt-12 scroll-mt-4">
          <div className="mb-5 flex items-end justify-between gap-4">
            <div>
              <h2 className="text-[19px] font-medium tracking-tight text-foreground">从模板开始</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                挑一个改一改，让智能体帮你补齐剩下的。
              </p>
            </div>
            {templatesLoading ? (
              <span
                role="status"
                aria-label="正在加载模板数量"
                className="h-4 w-16 rounded bg-muted animate-pulse"
              />
            ) : (
              <span className="text-sm font-medium text-muted-foreground">{templates.length} 个模板</span>
            )}
          </div>
          {templatesLoading ? (
            <FactoryTemplatesLoading />
          ) : templatesError ? (
            <div className="flex min-h-36 items-center justify-center rounded-[12px] border border-border bg-card px-6 text-center text-sm text-muted-foreground">
              模板中心暂时不可用，请稍后重试。
            </div>
          ) : templates.length === 0 ? (
            <div className="flex min-h-36 items-center justify-center rounded-[12px] border border-border bg-card px-6 text-center text-sm text-muted-foreground">
              模板中心暂时没有可用模板。
            </div>
          ) : (
          <div className="grid grid-cols-1 gap-[18px] md:grid-cols-2 lg:grid-cols-3">
            {templates.map((template) => {
              const selected = template.id === selectedTemplate?.id
              const meta = [difficultyLabel(template.difficulty), formatMinutes(template.estimatedMinutes)]
                .filter(Boolean)
                .join(" · ")
              const chips = [...template.fitItems.slice(0, 2), ...template.tags.slice(0, 1)].slice(0, 3)
              return (
                <button
                  key={template.id}
                  type="button"
                  onClick={() => {
                    onSelectTemplate(template.id)
                    onOpenTemplateDetail(template)
                  }}
                  className={`factory-template-card block overflow-hidden rounded-[12px] border bg-card text-left transition-colors hover:border-input ${
                    selected ? "border-border" : "border-border"
                  }`}
                >
                  <TemplateIllustration template={template} />
                  <div className="border-t border-border p-4">
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <h3 className="min-w-0 flex-1 truncate font-semibold text-foreground">{template.title}</h3>
                      <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-semibold text-foreground">
                        {template.catLabel}
                      </span>
                    </div>
                    <p className="mt-2 line-clamp-2 text-sm leading-6 text-muted-foreground">
                      {template.tagline}
                    </p>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {chips.map((chip) => (
                        <span
                          key={chip}
                          className="rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
                        >
                          {chip}
                        </span>
                      ))}
                    </div>
                    <div className="mt-4 flex items-center justify-between gap-3 text-xs text-muted-foreground">
                      <span className="min-w-0 flex-1 truncate">
                        {compactText([template.stack, meta], "模板")}
                        {meta ? ` · ${meta}` : ""}
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-foreground">
                        查看详情 <ChevronRight size={14} />
                      </span>
                    </div>
                  </div>
                </button>
              )
            })}
          </div>
          )}
        </div>

    </section>
  )
}

function TemplateIllustration({ template }: { template: FactoryTemplate }) {
  return (
    <div className="factory-template-illustration relative flex h-[158px] items-center justify-center overflow-hidden border-b border-border bg-muted">
      {template.coverUrl ? (
        <img src={template.coverUrl} alt={`${template.title}封面`} className="absolute inset-0 h-full w-full object-cover object-top" />
      ) : (
        <LayoutTemplate size={28} strokeWidth={1.5} className="text-muted-foreground" aria-hidden />
      )}
    </div>
  )
}
