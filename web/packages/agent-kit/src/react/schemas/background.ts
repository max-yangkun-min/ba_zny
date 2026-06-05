export interface BackgroundTask {
  id: string
  command: string
  description?: string
  status:
    | "queued"
    | "starting"
    | "running"
    | "succeeded"
    | "done"
    | "failed"
    | "timeout"
    | "cancelled"
    | "lost"
  legacy_status?: "running" | "done" | "failed"
  exit_code?: number | null
  elapsed_seconds: number
  output_lines_count?: number
  output_preview?: string[]
  output?: string
  log_path?: string | null
  started_at?: number | null
  finished_at?: number | null
  heartbeat_at?: number | null
}
