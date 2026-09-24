import {
  apiFetchResponse,
  appDevTemplatesApi,
  patchSessionCaches,
  registerCreatedSession,
  sessionsApi,
  useSessionStore,
} from "@/agent"
import { fetchBoardTasks } from "@/components/agent-board/api/board-tasks"
import {
  createProject,
  deleteProject,
  fetchAssignableUsers,
  fetchFactoryDrafts,
  setProjectPinned,
  updateProject,
} from "@/components/agent-board/api/projects"
import type { AgentBoardSession, FactoryDraftSession } from "@/components/agent-board/api/types"
import { useAuthStore } from "@/agent/stores/auth-store"
import { fetchOnlineServicesSummary, ONLINE_SERVICES_QUERY_KEY } from "@/lib/blade-os-services"
import { factoryProjectPath } from "@/lib/factory-project-navigation"
import { type FactoryProject, fetchFactoryProjects } from "@/lib/factory-projects"
import { createProjectConversation, deleteProjectSession } from "@/lib/project-conversation"
import { queryKeys } from "@/lib/query-keys"
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useState } from "react"
import { toast } from "sonner"
import { useLocation, useRoute } from "wouter"
import { CreateProjectDialog } from "./CreateProjectDialog"
import { FactoryTemplateDetailLoading } from "./factory-loading"
import { APP_DEV_SOLUTION_ID, registerInitializingFactorySession } from "./factory-session"
import { type FactoryTemplate, hubTemplateToFactoryTemplate } from "./factory-templates"
import { DeleteProjectDialog, EditProjectDialog, ProjectInfoDialog } from "./ProjectDialogs"
import { ExportProjectDialog, ImportProjectDialog } from "./ProjectImportExport"
import { ProjectListSection } from "./ProjectListSection"
import { type AppDevTask, selectProjectTasks } from "./project-summary"
import { SoftwareFactoryLayout } from "./SoftwareFactoryLayout"
import { SoftwareFactoryTemplateCenter } from "./SoftwareFactoryTemplateCenter"
import {
  SoftwareFactoryTemplateDetail,
  SoftwareFactoryTemplateNotFound,
} from "./SoftwareFactoryTemplateDetail"
import { useProjectUpload } from "./use-project-upload"
import { validateProjectUploadFiles } from "./upload-files"

/** 建项目成功后进入项目：有首个对话就直接进对话，否则进项目首页。 */
function projectEntryPath(project: FactoryProject) {
  return project.initialization_session_id
    ? `/p/${project.id}/chat/${project.initialization_session_id}`
    : factoryProjectPath(project.id)
}

export function AppDevPage() {
  const [, navigate] = useLocation()
  const [isNewRoute] = useRoute("/projects/new")
  const [isProjectListRoute] = useRoute("/projects/list")
  const [isTemplateCenterRoute] = useRoute("/projects/templates")
  const [, templateDetailParams] = useRoute("/projects/templates/:owner/:slug")
  const queryClient = useQueryClient()
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const [selectedTemplateId, setSelectedTemplateId] = useState("")
  const detailTemplateId = templateDetailParams
    ? `${templateDetailParams.owner}/${templateDetailParams.slug}`
    : null
  const showProjectPage = !detailTemplateId && isProjectListRoute
  const [createOpen, setCreateOpen] = useState(false)
  const [editingProject, setEditingProject] = useState<FactoryProject | null>(null)
  const [editName, setEditName] = useState("")
  const [editDescription, setEditDescription] = useState("")
  const [deletingProject, setDeletingProject] = useState<FactoryProject | null>(null)
  const [infoProject, setInfoProject] = useState<FactoryProject | null>(null)
  const [exportProject, setExportProject] = useState<FactoryProject | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [projectRequirement, setProjectRequirement] = useState("")
  const [memberUserIds, setMemberUserIds] = useState<string[]>([])
  const upload = useProjectUpload()
  const currentUserId = useAuthStore((s) => s.user?.id)
  const assignableUsersQuery = useQuery({
    queryKey: queryKeys.agentBoard.assignableUsers,
    queryFn: fetchAssignableUsers,
    staleTime: 60_000,
  })

  useEffect(() => {
    clearActiveSession()
  }, [clearActiveSession])

  useEffect(() => {
    if (isNewRoute) {
      navigate("/projects?entry=new", { replace: true })
    }
  }, [isNewRoute, navigate])

  useEffect(() => {
    if (!isTemplateCenterRoute) return
    window.setTimeout(() => {
      document.getElementById("factory-templates-section")?.scrollIntoView({ block: "start" })
    }, 0)
  }, [isTemplateCenterRoute])

  const projectsQuery = useQuery({
    queryKey: queryKeys.agentBoard.projects,
    queryFn: fetchFactoryProjects,
  })

  // blade-os 未接入(本地/mock 环境)时 configured 为 false，这项统计和跳转
  // 链接整体不展示——不展示成"0 个在线"，避免看起来像是真的一个都没上线。
  // 在线状态没有推送，30 秒轮询；侧栏用同一个 key，react-query 只发一份。
  const onlineSummaryQuery = useQuery({
    queryKey: ONLINE_SERVICES_QUERY_KEY,
    queryFn: fetchOnlineServicesSummary,
    refetchInterval: 30_000,
  })
  const onlineSummary = onlineSummaryQuery.data
  const onlineProjectIds = useMemo(
    () => new Set(onlineSummary?.onlineProjectIds ?? []),
    [onlineSummary?.onlineProjectIds],
  )

  const hubTemplatesQuery = useQuery({
    queryKey: queryKeys.appDev.templates,
    queryFn: () => appDevTemplatesApi.list({ limit: 100 }),
    staleTime: 5 * 60 * 1000,
  })

  const templates = useMemo(() => {
    const items = hubTemplatesQuery.data?.items ?? []
    return items.map(hubTemplateToFactoryTemplate)
  }, [hubTemplatesQuery.data?.items])

  useEffect(() => {
    if (templates.length === 0) return
    if (!templates.some((template) => template.id === selectedTemplateId)) {
      setSelectedTemplateId(templates[0]?.id ?? "")
    }
  }, [selectedTemplateId, templates])

  const projects = projectsQuery.data ?? []
  // 草稿判定由后端 /drafts 给出（已排除加入项目的会话和后台会话），
  // 前端不再按项目会话列表反推，避免加载期或某个项目请求失败时把项目对话误标成草稿。
  const draftSessionsQuery = useQuery({
    queryKey: queryKeys.agentBoard.drafts,
    queryFn: fetchFactoryDrafts,
  })
  const drafts = useMemo<FactoryDraftSession[]>(
    () =>
      (draftSessionsQuery.data ?? [])
        .map((session) => ({
          session_id: session.session_id,
          session_type: "draft",
          label: session.label?.trim() || "未命名",
          biz_role_id: "default",
          created_at: session.created_at,
        }))
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
    [draftSessionsQuery.data],
  )
  // 卡片摘要要每个项目的任务：与项目页共用 board-tasks 缓存。
  // TODO: 项目列表的任务摘要需要后端按项目聚合的接口，目前每个项目各拉一次。
  const taskQueries = useQueries({
    queries: projects.map((project) => ({
      queryKey: queryKeys.agentBoard.boardTasks(project.id),
      queryFn: () => fetchBoardTasks(project.id),
      select: selectProjectTasks,
    })),
  })

  const tasksByProjectId = useMemo(() => {
    const map = new Map<number, AppDevTask[]>()
    projects.forEach((project, index) => {
      map.set(project.id, taskQueries[index]?.data ?? [])
    })
    return map
  }, [projects, taskQueries])

  const resetCreateForm = useCallback(() => {
    setProjectRequirement("")
    setMemberUserIds([])
    upload.reset()
  }, [upload.reset])

  const closeCreateDialog = useCallback(() => {
    resetCreateForm()
    setCreateOpen(false)
    if (isNewRoute) {
      navigate("/projects")
    }
  }, [isNewRoute, navigate, resetCreateForm])

  const invalidateProjects = useCallback(
    () => queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.projects }),
    [queryClient],
  )

  const createMutation = useMutation({
    mutationFn: async () => {
      if (upload.isCheckingUpload) {
        throw new Error("正在选择或检查文件，请稍候")
      }
      const uploadValidationError = validateProjectUploadFiles(upload.uploadedFiles)
      if (uploadValidationError) {
        throw new Error(uploadValidationError)
      }
      upload.setSubmitError("")
      return createProject(
        {
          description: projectRequirement.trim(),
          create_mode: "blank",
          member_user_ids: memberUserIds,
        },
        upload.uploadedFiles.length > 0 ? upload.uploadedFiles : undefined,
      )
    },
    onSuccess: async (project) => {
      if (project.initialization_session_id) {
        registerInitializingFactorySession(project.initialization_session_id, { intent: project.name })
      }
      resetCreateForm()
      setCreateOpen(false)
      await invalidateProjects()
      navigate(projectEntryPath(project))
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : "创建失败"
      upload.setSubmitError(message)
      toast.error(message)
    },
  })

  const updateMutation = useMutation({
    mutationFn: (payload: { id: number; name: string; description: string }) =>
      updateProject(payload.id, { name: payload.name, description: payload.description }),
    onSuccess: async () => {
      setEditingProject(null)
      await invalidateProjects()
      toast.success("项目已更新")
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "项目更新失败")
    },
  })

  const deleteMutation = useMutation({
    mutationFn: deleteProject,
    onSuccess: async () => {
      setDeletingProject(null)
      await invalidateProjects()
      toast.success("项目已删除")
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "项目删除失败")
    },
  })

  const pinMutation = useMutation({
    mutationFn: (payload: { id: number; isPinned: boolean }) =>
      setProjectPinned(payload.id, payload.isPinned),
    onSuccess: async (project) => {
      await invalidateProjects()
      toast.success(project.is_favorite ? "已置顶项目" : "已取消置顶")
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "操作失败")
    },
  })

  const templateCreateMutation = useMutation({
    mutationFn: async ({
      template,
      originalRequirement,
    }: {
      template: FactoryTemplate
      originalRequirement: string
    }) => {
      const response = await apiFetchResponse(
        `/api/app-dev/templates/${appDevTemplatesApi.encodePathSegments(template.id)}/download`,
      )
      if (!response.ok) {
        const body = await response.json().catch(() => ({ detail: "模板下载失败" }))
        throw new Error(body.detail ?? "模板下载失败")
      }
      const blob = await response.blob()
      const zipName = template.slug || "template"
      const file = new File([blob], `${zipName}.zip`, { type: "application/zip" })
      return createProject(
        {
          description: template.tagline,
          create_mode: "blank",
          template_name: template.title,
          original_requirement: originalRequirement,
        },
        undefined,
        file,
      )
    },
    onSuccess: async (project) => {
      if (project.initialization_session_id) {
        registerInitializingFactorySession(project.initialization_session_id, { intent: project.name })
      }
      await invalidateProjects()
      toast.success("已基于模板创建项目")
      navigate(projectEntryPath(project))
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "模板创建失败")
    },
  })

  const startRenameProject = useCallback((project: FactoryProject) => {
    setEditingProject(project)
    setEditName(project.name)
    setEditDescription(project.description)
  }, [])

  const selectedTemplate = useMemo(
    () => templates.find((template) => template.id === selectedTemplateId) ?? templates[0],
    [selectedTemplateId, templates],
  )
  const detailTemplate = useMemo(
    () => templates.find((template) => template.id === detailTemplateId) ?? null,
    [detailTemplateId, templates],
  )

  const openTemplateCreate = useCallback(
    (template: FactoryTemplate) =>
      templateCreateMutation.mutate({
        template,
        originalRequirement: projectRequirement.trim(),
      }),
    [projectRequirement, templateCreateMutation],
  )

  const openFactoryHome = useCallback(() => {
    navigate("/projects")
    window.setTimeout(() => {
      document.getElementById("factory-hero-section")?.scrollIntoView({ behavior: "smooth", block: "start" })
    }, 0)
  }, [navigate])

  const openProjectsPage = useCallback(() => {
    navigate("/projects/list")
  }, [navigate])

  const openProjectHome = useCallback(
    (projectId: number) => navigate(factoryProjectPath(projectId)),
    [navigate],
  )

  const createConversation = useCallback(
    async (projectId: number) => {
      try {
        const sessionId = await createProjectConversation(projectId, "")
        const now = new Date().toISOString()
        registerCreatedSession(
          {
            id: sessionId,
            intent: "",
            status: "created",
            created_at: now,
            updated_at: now,
            solution_id: APP_DEV_SOLUTION_ID,
            biz_role_id: "default",
            is_persistent: true,
          },
          "executing",
        )
        queryClient.setQueryData<AgentBoardSession[]>(
          queryKeys.agentBoard.projectSessions(projectId),
          (current) => [
            {
              id: 0,
              project_id: projectId,
              session_id: sessionId,
              session_type: "conversation",
              label: "未命名",
              solution_id: APP_DEV_SOLUTION_ID,
              biz_role_id: "default",
              created_at: now,
            },
            ...(current ?? []).filter((session) => session.session_id !== sessionId),
          ],
        )
        navigate(`/p/${projectId}/chat/${sessionId}?focus=start`)
        void queryClient.invalidateQueries({
          queryKey: queryKeys.agentBoard.projectSessions(projectId),
        })
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "创建项目对话失败")
        throw error
      }
    },
    [navigate, queryClient],
  )

  const renameSession = useCallback(
    async (projectId: number, sessionId: string, title: string) => {
      const updated = await sessionsApi.updateSession(sessionId, { intent: title })
      patchSessionCaches(sessionId, {
        intent: updated.intent,
        updated_at: updated.updated_at,
      })
      queryClient.setQueryData<AgentBoardSession[]>(
        queryKeys.agentBoard.projectSessions(projectId),
        (sessions) =>
          sessions?.map((session) =>
            session.session_id === sessionId ? { ...session, label: title } : session,
          ),
      )
    },
    [queryClient],
  )

  const removeSession = useCallback(
    async (projectId: number, sessionId: string) => {
      try {
        await deleteProjectSession(projectId, sessionId)
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "删除对话失败")
        return
      }
      await queryClient.invalidateQueries({
        queryKey: queryKeys.agentBoard.projectSessions(projectId),
      })
    },
    [queryClient],
  )

  return (
    <div className="h-screen overflow-hidden bg-background text-foreground">
      <div className="flex h-screen w-full">
        <main className="min-h-0 min-w-0 flex-1 overflow-hidden bg-muted">
          <SoftwareFactoryLayout
            drafts={drafts}
            onOpenDraft={(sessionId) => navigate(`/sol/${APP_DEV_SOLUTION_ID}/sess/${sessionId}`)}
            onCreateConversation={createConversation}
            onOpenSession={(projectId, sessionId) => navigate(`/p/${projectId}/chat/${sessionId}?focus=start`)}
            onRenameSession={renameSession}
            onRemoveSession={removeSession}
          >
            {detailTemplate ? (
              <SoftwareFactoryTemplateDetail
                template={detailTemplate}
                onBack={() => navigate("/projects/templates")}
                onUseTemplate={openTemplateCreate}
              />
            ) : detailTemplateId && hubTemplatesQuery.isLoading ? (
              <FactoryTemplateDetailLoading />
            ) : detailTemplateId ? (
              <SoftwareFactoryTemplateNotFound
                templateId={detailTemplateId}
                onBack={() => navigate("/projects/templates")}
              />
            ) : showProjectPage ? (
              <ProjectListSection
                projects={projects}
                loading={projectsQuery.isPending}
                error={projectsQuery.isError}
                tasksByProjectId={tasksByProjectId}
                currentUserId={currentUserId}
                onlineProjectIds={onlineProjectIds}
                onOpenProject={openProjectHome}
                onCreate={openFactoryHome}
                onImport={() => setImportOpen(true)}
                onRename={startRenameProject}
                onExport={setExportProject}
                onInfo={setInfoProject}
                onTogglePin={(project) =>
                  pinMutation.mutate({ id: project.id, isPinned: !project.is_favorite })
                }
                onDelete={setDeletingProject}
              />
            ) : (
              <SoftwareFactoryTemplateCenter
                templates={templates}
                selectedTemplate={selectedTemplate}
                templatesLoading={hubTemplatesQuery.isLoading}
                templatesError={hubTemplatesQuery.isError}
                projects={projects}
                projectsLoading={projectsQuery.isPending}
                tasksByProjectId={tasksByProjectId}
                onOpenProject={openProjectHome}
                onOpenProjects={openProjectsPage}
                onSelectTemplate={setSelectedTemplateId}
                onOpenTemplateDetail={(template) => {
                  navigate(`/projects/templates/${appDevTemplatesApi.encodePathSegments(template.id)}`)
                }}
                draftRequirement={projectRequirement}
                onDraftRequirementChange={setProjectRequirement}
                onPromptChip={(text) => {
                  setProjectRequirement(`帮我做一个${text}，先搭好可运行版本，再根据使用反馈继续完善。`)
                }}
              />
            )}
          </SoftwareFactoryLayout>
        </main>
      </div>

      {createOpen ? (
        <CreateProjectDialog
          projectRequirement={projectRequirement}
          assignableUsers={assignableUsersQuery.data ?? []}
          currentUserId={currentUserId}
          memberUserIds={memberUserIds}
          onMembersChange={setMemberUserIds}
          uploadedFiles={upload.uploadedFiles}
          uploadError={upload.uploadError}
          submitError={upload.submitError}
          isDragOver={upload.isDragOver}
          isAwaitingUploadSelection={upload.isAwaitingUploadSelection}
          isParsingUpload={upload.isParsingUpload}
          isPending={createMutation.isPending}
          fileInputRef={upload.fileInputRef}
          folderInputRef={upload.folderInputRef}
          onProjectRequirementChange={setProjectRequirement}
          onStartFileSelection={upload.startUploadSelection}
          onAddFiles={upload.addFiles}
          onAddDroppedFiles={upload.addDroppedFiles}
          onRemoveFile={upload.removeFile}
          onDragOverChange={upload.setIsDragOver}
          onClose={closeCreateDialog}
          onSubmit={() => {
            if (upload.checkBeforeSubmit()) createMutation.mutate()
          }}
          onImportClick={() => {
            closeCreateDialog()
            setImportOpen(true)
          }}
        />
      ) : null}

      {editingProject ? (
        <EditProjectDialog
          projectName={editName}
          projectDescription={editDescription}
          isPending={updateMutation.isPending}
          onNameChange={setEditName}
          onDescriptionChange={setEditDescription}
          onClose={() => setEditingProject(null)}
          onSubmit={() =>
            updateMutation.mutate({
              id: editingProject.id,
              name: editName.trim(),
              description: editDescription.trim(),
            })
          }
        />
      ) : null}

      {deletingProject ? (
        <DeleteProjectDialog
          project={deletingProject}
          isPending={deleteMutation.isPending}
          onClose={() => setDeletingProject(null)}
          onConfirm={() => deleteMutation.mutate(deletingProject.id)}
        />
      ) : null}

      {infoProject ? (
        <ProjectInfoDialog project={infoProject} onClose={() => setInfoProject(null)} />
      ) : null}

      {exportProject ? (
        <ExportProjectDialog project={exportProject} onClose={() => setExportProject(null)} />
      ) : null}

      {importOpen ? (
        <ImportProjectDialog
          onClose={() => setImportOpen(false)}
          onImported={async (projectId) => {
            setImportOpen(false)
            await invalidateProjects()
            navigate(factoryProjectPath(projectId))
          }}
        />
      ) : null}
    </div>
  )
}
