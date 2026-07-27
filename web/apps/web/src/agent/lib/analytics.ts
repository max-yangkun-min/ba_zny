export type AnalyticsEventName =
  | "message_sent"
  | "skill_invoked"
  | "session_shared"
  | "factory_entry_opened"
  | "factory_work_started"
  | "factory_draft_resumed"
  | "factory_project_saved"
  | "factory_project_opened"
  | "factory_task_progress_opened"
  | "factory_legacy_control_used"
  | "factory_import_export_used"

type AnalyticsClient = {
  capture: (name: AnalyticsEventName, props?: Record<string, unknown>) => void
}

let analyticsClient: AnalyticsClient | null = null

export function setAnalyticsClient(client: AnalyticsClient | null) {
  analyticsClient = client
}

export function trackEvent(
  name: AnalyticsEventName,
  props: Record<string, unknown> = {},
) {
  analyticsClient?.capture(name, props)
}
