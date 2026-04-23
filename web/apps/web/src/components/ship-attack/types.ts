import type { TaskGroupStatus } from "../task/task-hierarchy"

export interface StepInfo {
  stepNumber: number
  stageId: string | null
  stepTitle: string
  status: TaskGroupStatus
  files: { path: string; fileName: string }[]
}
