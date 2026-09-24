import { prodSolutionApi, sessionsApi } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { useConfirmDialog } from "@blade-hq/ui/composites/confirm-dialog"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useLocation, useRoute } from "wouter"
import { StudioSharedSidebar } from "../StudioSharedSidebar"
import { ProdSolutionEditor } from "./ProdSolutionEditor"
import { type CreateProdSolutionRequest, SolutionListPanel } from "./SolutionListPanel"

export function ProdSolutionPage() {
  const [matchedSolution, solutionParams] = useRoute("/studio/prod_solution/:prodSolutionId")
  const currentId = matchedSolution ? solutionParams?.prodSolutionId ?? null : null
  const [, setLocation] = useLocation()
  const queryClient = useQueryClient()
  const { confirm, dialog: confirmDialog } = useConfirmDialog()

  const listQuery = useQuery({
    queryKey: queryKeys.prodSolutions.list,
    queryFn: () => prodSolutionApi.listProdSolutions(),
  })

  const createMutation = useMutation({
    mutationFn: async (request: CreateProdSolutionRequest) => {
      const flowSession = await sessionsApi.createSessionWithRequest({ intent: `${request.name} 流程` })
      const architectureSession = await sessionsApi.createSessionWithRequest({ intent: `${request.name} 架构` })
      if (request.files && request.files.length > 0) {
        await sessionsApi.uploadFiles(flowSession.session_id, ".", request.files)
        await sessionsApi.uploadFiles(architectureSession.session_id, ".", request.files)
      }
      return prodSolutionApi.createProdSolution({
        name: request.name,
        description: request.description,
        flow_session_id: flowSession.session_id,
        flow_ai_assist: request.flow_ai_assist,
        architecture_session_id: architectureSession.session_id,
        architecture_ai_assist: request.architecture_ai_assist,
      })
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.prodSolutions.list })
      setLocation(`/studio/prod_solution/${created.id}`)
    },
  })
  const deleteMutation = useMutation({
    mutationFn: (solutionId: string) => prodSolutionApi.deleteProdSolution(solutionId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.prodSolutions.list })
    },
  })

  const currentSolution = useMemo(() => {
    const items = listQuery.data ?? []
    return items.find((item) => item.id === currentId) ?? null
  }, [currentId, listQuery.data])
  const [hasUnpublishedChanges, setHasUnpublishedChanges] = useState(false)
  const confirmLeave = useCallback(async () => {
    if (!hasUnpublishedChanges) return true
    return confirm({ title: "当前方案有未提交的改动，确认离开吗？", confirmText: "离开" })
  }, [confirm, hasUnpublishedChanges])
  const guardedSetLocation = useCallback(async (next: string) => {
    if (!(await confirmLeave())) return
    setLocation(next)
  }, [confirmLeave, setLocation])

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasUnpublishedChanges) return
      event.preventDefault()
      event.returnValue = ""
    }
    window.addEventListener("beforeunload", onBeforeUnload)
    return () => window.removeEventListener("beforeunload", onBeforeUnload)
  }, [hasUnpublishedChanges])

  return (
    <div className="studio flex h-screen bg-background text-foreground">
      <StudioSharedSidebar
        activeKey="solution"
        onGoSolution={() => void guardedSetLocation("/studio/prod_solution/")}
        onGoAgent={() => void guardedSetLocation("/studio/prod_agents")}
        onGoUser={() => void guardedSetLocation("/studio/prod_users")}
        onGoSkill={() => void guardedSetLocation("/studio/prod_agents/skills")}
        onGoDesign={() => void guardedSetLocation("/studio/prod_agents/design")}
      />

      <main className="flex-1 overflow-hidden">
        <div className="h-full grid grid-cols-1 gap-0 lg:grid-cols-[minmax(220px,260px)_minmax(700px,1fr)]">
          <SolutionListPanel
            creating={createMutation.isPending}
            deleting={deleteMutation.isPending}
            loading={listQuery.isLoading}
            selectedId={currentId}
            solutions={listQuery.data ?? []}
            onCreate={(request) => createMutation.mutate(request)}
            onDelete={(solutionId) => {
              deleteMutation.mutate(solutionId)
              if (currentId === solutionId) {
                void guardedSetLocation("/studio/prod_solution/")
              }
            }}
            onSelect={(solutionId) => void guardedSetLocation(`/studio/prod_solution/${solutionId}`)}
          />
          <div className="min-h-0 overflow-hidden border-l border-border bg-card">
            {currentSolution ? (
              <ProdSolutionEditor solution={currentSolution} onUnpublishedChange={setHasUnpublishedChanges} />
            ) : (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                请选择一个方案查看详情
              </div>
            )}
          </div>
        </div>
      </main>
      {confirmDialog}
    </div>
  )
}
