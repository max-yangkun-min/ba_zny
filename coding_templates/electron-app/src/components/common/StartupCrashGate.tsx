import { AlertTriangle, Copy, RefreshCcw } from "lucide-react"
import { type ReactElement, useEffect, useMemo, useState } from "react"

interface StartupCrashGateProps {
  children: ReactElement
}

interface StartupErrorState {
  message: string
  stack: string
}

function formatReason(reason: unknown): StartupErrorState {
  if (reason instanceof Error) {
    return {
      message: reason.message || "应用启动失败",
      stack: reason.stack ?? "",
    }
  }

  if (typeof reason === "string") {
    return {
      message: reason,
      stack: "",
    }
  }

  return {
    message: "应用启动失败，请刷新后重试",
    stack: "",
  }
}

function buildSummary(error: StartupErrorState): string {
  const details = [`message: ${error.message}`]
  if (error.stack) details.push(`stack:\n${error.stack}`)
  return details.join("\n\n")
}

function isBootstrapError(reason: unknown): boolean {
  const { message } = formatReason(reason)
  return (
    message.includes("does not provide an export named") ||
    message.includes("Failed to fetch dynamically imported module") ||
    message.includes("Importing a module script failed")
  )
}

export function StartupCrashGate({ children }: StartupCrashGateProps): ReactElement {
  const [error, setError] = useState<StartupErrorState | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    const onError = (event: ErrorEvent) => {
      const reason = event.error ?? event.message
      if (!isBootstrapError(reason)) return
      setError(formatReason(reason))
    }

    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      if (!isBootstrapError(event.reason)) return
      setError(formatReason(event.reason))
    }

    window.addEventListener("error", onError)
    window.addEventListener("unhandledrejection", onUnhandledRejection)

    return () => {
      window.removeEventListener("error", onError)
      window.removeEventListener("unhandledrejection", onUnhandledRejection)
    }
  }, [])

  const summary = useMemo(() => (error ? buildSummary(error) : ""), [error])

  if (!error) {
    return children
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-[radial-gradient(circle_at_top,rgba(249,115,22,0.2),transparent_35%),radial-gradient(circle_at_bottom_right,rgba(59,130,246,0.18),transparent_30%),hsl(var(--background))] px-6 py-10">
      <div className="absolute inset-0 bg-[linear-gradient(135deg,transparent_0%,rgba(255,255,255,0.02)_50%,transparent_100%)]" />
      <div className="relative w-full max-w-2xl rounded-[28px] border border-[hsl(var(--border))] bg-[hsl(var(--card))/0.92] p-8 shadow-[0_24px_80px_rgba(0,0,0,0.35)] backdrop-blur">
        <div className="flex items-start gap-4">
          <div className="rounded-2xl border border-amber-500/30 bg-amber-500/12 p-3 text-amber-300">
            <AlertTriangle className="h-6 w-6" />
          </div>
          <div className="min-w-0 flex-1 space-y-3">
            <div className="space-y-1">
              <p className="text-xs font-medium uppercase tracking-[0.32em] text-amber-300/80">
                startup error
              </p>
              <h1 className="text-2xl font-semibold text-[hsl(var(--foreground))]">
                app failed to load
              </h1>
              <p className="max-w-xl text-sm leading-6 text-[hsl(var(--muted-foreground))]">
                {error.message}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard.writeText(summary).then(
                    () => setCopied(true),
                    () => setCopied(false),
                  )
                  window.setTimeout(() => setCopied(false), 2000)
                }}
                className="inline-flex items-center gap-2 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--background))/0.7] px-4 py-2 text-sm text-[hsl(var(--foreground))] transition-colors hover:border-amber-400/40 hover:bg-amber-500/10"
              >
                <Copy className="h-4 w-4" />
                {copied ? "error copied" : "copy error details"}
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="inline-flex items-center gap-2 rounded-full bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90"
              >
                <RefreshCcw className="h-4 w-4" />
                refresh page
              </button>
            </div>

            <details className="group rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--background))/0.72] p-4">
              <summary className="cursor-pointer list-none text-sm font-medium text-[hsl(var(--foreground))] [&::-webkit-details-marker]:hidden">
                <span className="group-open:hidden">show error details</span>
                <span className="hidden group-open:inline">hide error details</span>
              </summary>
              <pre className="mt-4 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted))] p-4 text-xs leading-6 text-[hsl(var(--muted-foreground))]">
                {summary}
              </pre>
            </details>
          </div>
        </div>
      </div>
    </div>
  )
}
