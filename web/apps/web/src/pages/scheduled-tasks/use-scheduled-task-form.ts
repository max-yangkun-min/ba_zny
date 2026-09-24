import {
  scheduledTasksApi,
  type ScheduledTaskCreatePayload,
  type ScheduledTaskData,
  type ScheduledTaskUpdatePayload,
} from "@/agent"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import { initialForm, toPayload } from "./schedule-utils"

type SaveScheduledTaskPayload =
  | { mode: "create"; payload: ScheduledTaskCreatePayload }
  | { mode: "update"; taskId: string; payload: ScheduledTaskUpdatePayload }

/** 新建/编辑定时任务表单的状态、校验与保存。 */
export function useScheduledTaskForm(task: ScheduledTaskData | null, onClose: () => void) {
  const queryClient = useQueryClient()
  const [form, setForm] = useState(() => initialForm(task))
  const [expirationTouched, setExpirationTouched] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai"
  const payloadTimezone = task?.timezone ?? browserTimezone
  const saveMutation = useMutation({
    mutationFn: (input: SaveScheduledTaskPayload) =>
      input.mode === "update"
        ? scheduledTasksApi.updateScheduledTask(input.taskId, input.payload)
        : scheduledTasksApi.createScheduledTask(input.payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["scheduled-tasks"] })
      onClose()
    },
    onError: (error: Error) => {
      setFormError(error.message || "保存失败")
    },
  })

  const submit = () => {
    if (!form.title.trim()) {
      setFormError("请填写标题")
      return
    }
    if (!form.prompt.trim()) {
      setFormError("请填写提示词")
      return
    }
    setFormError(null)
    if (task) {
      saveMutation.mutate({
        mode: "update",
        taskId: task.id,
        payload: toPayload(form, true, payloadTimezone, expirationTouched),
      })
    } else {
      saveMutation.mutate({ mode: "create", payload: toPayload(form, false, payloadTimezone) })
    }
  }

  return {
    form,
    setForm,
    setExpirationTouched,
    formError,
    isSaving: saveMutation.isPending,
    submit,
  }
}
