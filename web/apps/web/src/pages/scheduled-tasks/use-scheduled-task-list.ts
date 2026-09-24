import { scheduledTasksApi, type ScheduledTaskData } from "@/agent"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import { toast } from "sonner"

/** 任务列表查询，以及启停、删除两个操作；删除成功后顺带收起行内删除确认。 */
export function useScheduledTaskList() {
  const queryClient = useQueryClient()
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const tasksQuery = useQuery({
    queryKey: ["scheduled-tasks", "list"],
    queryFn: scheduledTasksApi.listScheduledTasks,
  })
  const toggleMutation = useMutation({
    mutationFn: (task: ScheduledTaskData) =>
      task.enabled
        ? scheduledTasksApi.stopScheduledTask(task.id)
        : scheduledTasksApi.startScheduledTask(task.id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["scheduled-tasks"] })
    },
    onError: (error: Error) => {
      toast.error(error.message || "任务状态更新失败")
    },
  })
  const deleteMutation = useMutation({
    mutationFn: (id: string) => scheduledTasksApi.deleteScheduledTask(id),
    onSuccess: () => {
      setConfirmDeleteId(null)
      void queryClient.invalidateQueries({ queryKey: ["scheduled-tasks"] })
    },
    onError: (error: Error) => {
      toast.error(error.message || "任务删除失败")
    },
  })

  return { tasksQuery, toggleMutation, deleteMutation, confirmDeleteId, setConfirmDeleteId }
}
