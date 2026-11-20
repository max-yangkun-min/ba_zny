import { APP_VERSION } from "./app-version"

type Sentry = typeof import("@sentry/react")
let sentry: Promise<Sentry | undefined> | undefined

export function initializeErrorTelemetry(dsn?: string, environment?: string) {
  if (!dsn || sentry) return
  sentry = import("@sentry/react").then((sdk) => {
    sdk.init({
      dsn,
      release: APP_VERSION,
      environment: environment || (import.meta.env.DEV ? "development" : "production"),
      integrations: [sdk.browserTracingIntegration()],
      tracesSampleRate: 0.1,
    })
    return sdk
  }).catch((error: unknown) => {
    console.warn("Failed to initialize error telemetry", error)
    sentry = undefined
    return undefined
  })
}

export function captureError(error: unknown, context: Parameters<Sentry["captureException"]>[1]) {
  void sentry?.then((sdk) => sdk?.captureException(error, context))
}
