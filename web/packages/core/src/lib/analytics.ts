export type AnalyticsEventName =
  | "message_sent"
  | "skill_invoked"
  | "session_shared"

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
