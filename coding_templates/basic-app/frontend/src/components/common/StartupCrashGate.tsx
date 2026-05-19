import { type ReactElement, useEffect, useMemo, useState } from 'react'
import { CrashView } from './CrashView'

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
      message: reason.message || '应用启动失败',
      stack: reason.stack ?? '',
    }
  }

  if (typeof reason === 'string') {
    return {
      message: reason,
      stack: '',
    }
  }

  return {
    message: '应用启动失败，请刷新后重试',
    stack: '',
  }
}

function buildSummary(error: StartupErrorState): string {
  const details = [`message: ${error.message}`]
  if (error.stack) details.push(`stack:\n${error.stack}`)
  return details.join('\n\n')
}

function isBootstrapError(reason: unknown): boolean {
  const { message } = formatReason(reason)
  return (
    message.includes('does not provide an export named') ||
    message.includes('Failed to fetch dynamically imported module') ||
    message.includes('Importing a module script failed')
  )
}

function isViteErrorPayload(payload: unknown): payload is { err?: { message?: unknown; stack?: unknown } } {
  return typeof payload === 'object' && payload !== null && 'err' in payload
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

    window.addEventListener('error', onError)
    window.addEventListener('unhandledrejection', onUnhandledRejection)

    const hot = import.meta.hot
    const onViteError = (payload: unknown) => {
      if (!isViteErrorPayload(payload)) return
      const message =
        typeof payload.err?.message === 'string' ? payload.err.message : '开发构建失败，请修复后重试。'
      const stack = typeof payload.err?.stack === 'string' ? payload.err.stack : ''
      setError({ message, stack })
    }
    hot?.on('vite:error', onViteError)

    return () => {
      window.removeEventListener('error', onError)
      window.removeEventListener('unhandledrejection', onUnhandledRejection)
      hot?.off('vite:error', onViteError)
    }
  }, [])

  const summary = useMemo(() => (error ? buildSummary(error) : ''), [error])

  if (!error) {
    return children
  }

  return (
    <CrashView
      title="应用启动失败"
      message={error.message}
      summary={summary}
      copied={copied}
      onCopy={() => {
        navigator.clipboard.writeText(summary).then(
          () => setCopied(true),
          () => setCopied(false),
        )
        window.setTimeout(() => setCopied(false), 2000)
      }}
      onRefresh={() => window.location.reload()}
    />
  )
}
