export interface BackgroundTask {
  id: string
  command: string
  status: "running" | "done" | "failed"
  exit_code?: number | null
  elapsed_seconds: number
  output_lines_count?: number
  output?: string
}
