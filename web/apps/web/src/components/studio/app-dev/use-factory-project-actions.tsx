import { invalidateSessionLists, useSessionStore } from "@/agent"
import { deleteProject, ProjectDeleteError, setProjectPinned, updateProject } from "@/components/agent-board/api/projects"
import type { AgentBoardProject } from "@/components/agent-board/api/types"
import { DeleteProjectDialog } from "@/components/agent-board/sidebar/SidebarDeleteDialogs"
import { isFactoryProjectQuery } from "@/components/agent-board/sidebar/session-tree"
import type { FactoryProject } from "@/lib/factory-projects"
import { queryKeys } from "@/lib/query-keys"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import type { ProjectAction } from "./ProjectActionsMenu"
import { EditProjectDialog, ProjectInfoDialog } from "./ProjectDialogs"
import { ExportProjectDialog } from "./ProjectImportExport"

export function useFactoryProjectActions(currentProjectId?: number) {
  const [, navigate] = useLocation()
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const queryClient = useQueryClient()
  const [selection, setSelection] = useState<{ action: ProjectAction; project: FactoryProject } | null>(null)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const close = () => setSelection(null)

  const updateCachedProject = (id: number, fields: Partial<Pick<FactoryProject, "name" | "description" | "is_favorite">>) => {
    queryClient.setQueryData<FactoryProject[]>(queryKeys.agentBoard.projects, (projects) =>
      projects?.map((project) => project.id === id ? { ...project, ...fields } : project),
    )
    queryClient.setQueryData<AgentBoardProject>(queryKeys.agentBoard.project(id), (project) =>
      project ? { ...project, ...fields } : project,
    )
    void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.projects })
    void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.project(id) })
  }

  const rename = useMutation({
    mutationFn: ({ id, ...fields }: { id: number; name: string; description: string }) =>
      updateProject(id, fields),
    onSuccess: (_result, { id, ...fields }) => {
      updateCachedProject(id, fields)
      close()
      toast.success("项目已更新")
    },
    onError: (error) => toast.error(error.message),
  })

  const pin = useMutation({
    mutationFn: (project: FactoryProject) => setProjectPinned(project.id, !project.is_favorite),
    onSuccess: (project) => {
      updateCachedProject(project.id, { is_favorite: project.is_favorite })
    },
    onError: (error) => toast.error(error.message),
  })

  const remove = useMutation({
    mutationFn: deleteProject,
    onSuccess: (_result, id) => {
      close()
      queryClient.setQueryData<FactoryProject[]>(queryKeys.agentBoard.projects, (projects) =>
        projects?.filter((project) => project.id !== id),
      )
      queryClient.removeQueries({ predicate: (query) => isFactoryProjectQuery(query.queryKey, id) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.projects })
      invalidateSessionLists()
      if (currentProjectId === id) {
        clearActiveSession()
        navigate("/projects")
      }
      toast.success("项目已删除")
    },
    onError: (error) => {
      if (error instanceof ProjectDeleteError && error.status === 404) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.projects })
      }
      toast.error(error.message)
    },
  })

  const run = (action: ProjectAction, project: FactoryProject) => {
    if (action === "pin") {
      if (!pin.isPending) pin.mutate(project)
      return
    }
    if (action === "rename") {
      setName(project.name)
      setDescription(project.description)
    }
    setSelection({ action, project })
  }

  const dialogs = selection && (
    <>
      {selection.action === "rename" && (
        <EditProjectDialog
          projectName={name}
          projectDescription={description}
          isPending={rename.isPending}
          onNameChange={setName}
          onDescriptionChange={setDescription}
          onClose={close}
          onSubmit={() => rename.mutate({ id: selection.project.id, name: name.trim(), description: description.trim() })}
        />
      )}
      {selection.action === "delete" && (
        <DeleteProjectDialog
          project={selection.project}
          pending={remove.isPending}
          onClose={close}
          onConfirm={() => remove.mutate(selection.project.id)}
        />
      )}
      {selection.action === "info" && <ProjectInfoDialog project={selection.project} onClose={close} />}
      {selection.action === "export" && <ExportProjectDialog project={selection.project} onClose={close} />}
    </>
  )

  return { run, dialogs }
}
