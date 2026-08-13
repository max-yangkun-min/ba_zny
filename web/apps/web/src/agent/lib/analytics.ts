export type ProductSurface = "chat" | "software_factory" | "unknown"

export type ProductAnalyticsContext = {
  surface: ProductSurface
  projectId?: string | number
}

export type AnalyticsEventName =
  | "message_sent"
  | "skill_invoked"
  | "session_shared"
  | "chat_run_started"
  | "message_persisted"
  | "chat_run_completed"
  | "followup_suggestions_shown"
  | "followup_suggestion_adopted"
  | "final_artifacts_shown"
  | "result_feedback_shown"
  | "result_feedback_submitted"
  | "artifact_opened"
  | "artifact_download_started"
  | "artifact_download_succeeded"
  | "factory_entry_opened"
  | "factory_work_started"
  | "factory_draft_resumed"
  | "factory_project_saved"
  | "factory_project_opened"
  | "factory_preview_reachable"
  | "factory_preview_opened"
  | "factory_task_progress_opened"
  | "factory_legacy_control_used"
  | "factory_import_export_used"

type AnalyticsClient = {
  capture: (name: AnalyticsEventName, props?: Record<string, unknown>) => void
  reset?: () => void
  shutdown?: () => void
}

export type AnalyticsStatus = "disabled" | "loading" | "enabled"

// Product events are intentionally allowlisted. Passing an extra property from a
// route, prompt, URL or file object must not silently turn it into telemetry.
const COMMON_PROPERTIES = ["surface", "session_id", "project_id", "chat_run_id"] as const

const EVENT_PROPERTIES: Record<AnalyticsEventName, readonly string[]> = {
  message_sent: [...COMMON_PROPERTIES, "skill_id"],
  skill_invoked: [...COMMON_PROPERTIES, "skill_id"],
  session_shared: ["session_id"],
  chat_run_started: [...COMMON_PROPERTIES],
  message_persisted: [...COMMON_PROPERTIES, "entry_id", "source"],
  chat_run_completed: [...COMMON_PROPERTIES, "status", "duration_bucket"],
  followup_suggestions_shown: [...COMMON_PROPERTIES, "assistant_entry_id", "count"],
  followup_suggestion_adopted: [...COMMON_PROPERTIES, "assistant_entry_id", "suggestion_index"],
  final_artifacts_shown: [
    ...COMMON_PROPERTIES,
    "assistant_entry_id",
    "artifact_index",
    "artifact_kind",
  ],
  result_feedback_shown: [...COMMON_PROPERTIES, "assistant_entry_id"],
  result_feedback_submitted: [
    ...COMMON_PROPERTIES,
    "assistant_entry_id",
    "helpful",
    "reason",
    "feedback_updated_at",
  ],
  artifact_opened: [...COMMON_PROPERTIES, "assistant_entry_id", "artifact_index", "artifact_kind"],
  artifact_download_started: [
    ...COMMON_PROPERTIES,
    "assistant_entry_id",
    "artifact_index",
    "artifact_kind",
  ],
  artifact_download_succeeded: [
    ...COMMON_PROPERTIES,
    "assistant_entry_id",
    "artifact_index",
    "artifact_kind",
  ],
  factory_entry_opened: ["surface", "source"],
  factory_work_started: [...COMMON_PROPERTIES, "source"],
  factory_draft_resumed: [...COMMON_PROPERTIES],
  factory_project_saved: [...COMMON_PROPERTIES, "origin", "source"],
  factory_project_opened: [...COMMON_PROPERTIES, "source"],
  factory_preview_reachable: [...COMMON_PROPERTIES],
  factory_preview_opened: [...COMMON_PROPERTIES],
  factory_task_progress_opened: [...COMMON_PROPERTIES, "source"],
  factory_legacy_control_used: [...COMMON_PROPERTIES, "control"],
  factory_import_export_used: [...COMMON_PROPERTIES, "action"],
}

let analyticsClient: AnalyticsClient | null = null
let analyticsStatus: AnalyticsStatus = "disabled"
let analyticsGeneration = 0
const pendingEvents: Array<{
  name: AnalyticsEventName
  props: Record<string, unknown>
}> = []
// A session can be visible in more than one mounted surface at once (for example,
// the chat column and a preview tab). Keep registrations as a stack so removing
// the newest consumer restores the context owned by the still-mounted consumer.
const sessionContexts = new Map<string, ProductAnalyticsContext[]>()
const pageEventKeys = new Set<string>()
const pageEventRecords = new Map<
  string,
  { name: AnalyticsEventName; props: Record<string, unknown> }
>()
const IMPRESSION_EVENTS = new Set<AnalyticsEventName>([
  "followup_suggestions_shown",
  "final_artifacts_shown",
  "result_feedback_shown",
  "factory_preview_reachable",
  "factory_preview_opened",
])
let replayImpressionsOnNextClient = false
let replayImpressionKeys = new Set<string>()

function stopAnalyticsClient() {
  const client = analyticsClient
  analyticsClient = null
  if (!client) return
  try {
    client.reset?.()
  } catch {
    // Optional cleanup stays best-effort.
  }
  try {
    client.shutdown?.()
  } catch {
    // Optional cleanup stays best-effort.
  }
}

function clearAnalyticsRuntimeState({
  preserveSessionContexts = false,
  preserveImpressions = false,
} = {}) {
  pendingEvents.length = 0
  if (!preserveSessionContexts) sessionContexts.clear()
  if (!preserveImpressions) pageEventKeys.clear()
  if (!preserveImpressions) pageEventRecords.clear()
  if (!preserveImpressions) {
    replayImpressionsOnNextClient = false
    replayImpressionKeys = new Set()
  }
}

export function setAnalyticsLoading(): number {
  analyticsGeneration += 1
  if (analyticsStatus === "enabled") {
    replayImpressionsOnNextClient = true
    replayImpressionKeys = new Set(
      [...pageEventRecords.entries()]
        .filter(([, event]) => IMPRESSION_EVENTS.has(event.name))
        .map(([key]) => key),
    )
  }
  stopAnalyticsClient()
  clearAnalyticsRuntimeState({
    preserveSessionContexts: true,
    preserveImpressions: true,
  })
  analyticsStatus = "loading"
  return analyticsGeneration
}

export function isAnalyticsGenerationCurrent(generation: number): boolean {
  return generation === analyticsGeneration
}

export function setAnalyticsDisabled(generation = analyticsGeneration): boolean {
  if (!isAnalyticsGenerationCurrent(generation)) return false
  stopAnalyticsClient()
  clearAnalyticsRuntimeState({ preserveSessionContexts: true })
  analyticsStatus = "disabled"
  return true
}

export function getAnalyticsStatus(): AnalyticsStatus {
  return analyticsStatus
}

export function setAnalyticsClient(
  client: AnalyticsClient | null,
  generation = analyticsGeneration,
): boolean {
  if (!isAnalyticsGenerationCurrent(generation)) return false
  if (!client) return setAnalyticsDisabled(generation)
  if (analyticsClient && analyticsClient !== client) stopAnalyticsClient()
  analyticsClient = client
  analyticsStatus = "enabled"
  const queued = pendingEvents.splice(0)
  for (const event of queued) {
    try {
      client.capture(event.name, event.props)
    } catch {
      // Loading or sending analytics stays best-effort and never reaches product UI.
    }
  }
  if (replayImpressionsOnNextClient) {
    replayImpressionsOnNextClient = false
    const keys = replayImpressionKeys
    replayImpressionKeys = new Set()
    for (const key of keys) {
      const event = pageEventRecords.get(key)
      if (!event) continue
      try {
        client.capture(event.name, event.props)
      } catch {
        // A re-emitted impression is best-effort like the original event.
      }
    }
  }
  return true
}

export function setSessionAnalyticsContext(
  sessionId: string,
  context: ProductAnalyticsContext,
): ProductAnalyticsContext | null {
  if (!sessionId) return null
  const registered: ProductAnalyticsContext = {
    surface: context.surface,
    ...(context.projectId == null ? {} : { projectId: context.projectId }),
  }
  const registrations = sessionContexts.get(sessionId) ?? []
  registrations.push(registered)
  sessionContexts.set(sessionId, registrations)
  return registered
}

export function clearSessionAnalyticsContext(
  sessionId: string,
  expectedContext?: ProductAnalyticsContext | null,
): boolean {
  const registrations = sessionContexts.get(sessionId)
  if (!registrations || registrations.length === 0) return false
  if (!expectedContext) {
    sessionContexts.delete(sessionId)
    return true
  }
  const index = registrations.findIndex((context) => context === expectedContext)
  if (index < 0) return false
  registrations.splice(index, 1)
  if (registrations.length === 0) sessionContexts.delete(sessionId)
  return true
}

export function getSessionAnalyticsContext(sessionId: string): ProductAnalyticsContext {
  const registrations = sessionContexts.get(sessionId)
  return registrations?.[registrations.length - 1] ?? { surface: "unknown" }
}

function safeProperties(
  name: AnalyticsEventName,
  props: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const key of EVENT_PROPERTIES[name]) {
    const value = props[key]
    if (value !== undefined && value !== null && value !== "") result[key] = value
  }
  return result
}

export function trackEvent(name: AnalyticsEventName, props: Record<string, unknown> = {}) {
  try {
    const safe = safeProperties(name, props)
    if (analyticsStatus === "disabled") return
    if (analyticsStatus === "loading") {
      // App rendering does not wait for the optional remote script. Keep a small,
      // already-sanitized buffer so initial history impressions are not lost.
      if (pendingEvents.length < 200) pendingEvents.push({ name, props: safe })
      return
    }
    analyticsClient?.capture(name, safe)
  } catch {
    // Optional online analytics must never break the product action it observes.
  }
}

export function trackSessionEvent(
  name: AnalyticsEventName,
  sessionId: string,
  props: Record<string, unknown> = {},
) {
  const context = getSessionAnalyticsContext(sessionId)
  trackEvent(name, {
    surface: context.surface,
    session_id: sessionId,
    ...(context.projectId == null ? {} : { project_id: context.projectId }),
    ...props,
  })
}

/** Page-lifetime dedupe: remounts and history/stream reconciliation share the key. */
export function trackEventOnce(
  dedupeKey: string,
  name: AnalyticsEventName,
  props: Record<string, unknown> = {},
): boolean {
  if (pageEventKeys.has(dedupeKey)) return false
  pageEventKeys.add(dedupeKey)
  pageEventRecords.set(dedupeKey, { name, props: safeProperties(name, props) })
  trackEvent(name, props)
  return true
}

export function trackSessionEventOnce(
  dedupeKey: string,
  name: AnalyticsEventName,
  sessionId: string,
  props: Record<string, unknown> = {},
): boolean {
  if (pageEventKeys.has(dedupeKey)) return false
  pageEventKeys.add(dedupeKey)
  const context = getSessionAnalyticsContext(sessionId)
  pageEventRecords.set(dedupeKey, {
    name,
    props: safeProperties(name, {
      surface: context.surface,
      session_id: sessionId,
      ...(context.projectId == null ? {} : { project_id: context.projectId }),
      ...props,
    }),
  })
  trackSessionEvent(name, sessionId, props)
  return true
}

export function resetAnalyticsForTests() {
  analyticsClient = null
  analyticsStatus = "disabled"
  analyticsGeneration = 0
  clearAnalyticsRuntimeState()
}
