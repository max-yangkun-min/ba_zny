import { copyToClipboard } from "@/agent"
import * as Sentry from "@sentry/react"
import { AlertTriangle, Copy, RefreshCcw } from "lucide-react"
import { Component, type ErrorInfo, type ReactNode } from "react"
import { isStaleChunkError, reloadForStaleChunk } from "@/lib/stale-chunk-reload"

interface AppCrashBoundaryProps {
  children: ReactNode
}

interface AppCrashBoundaryState {
  componentStack: string
  copied: boolean
  error: Error | null
  // 命中「旧标签页拉不到新 chunk」时先置为 true 渲染空白，等待自动刷新；
  // 若刷新被防抖跳过（真正持续的错误），再回退为 false 展示崩溃页。
  reloading: boolean
}

function buildErrorSummary(error: Error, componentStack: string) {
  const details = [
    `message: ${error.message || "unknown error"}`,
    error.stack ? `stack:\n${error.stack}` : null,
    componentStack ? `componentStack:\n${componentStack}` : null,
  ].filter(Boolean)

  return details.join("\n\n")
}

function getCrashComponentName(componentStack: string): string | null {
  const match = componentStack.match(/\n\s+at\s+([^\s(]+)/)
  return match?.[1] ?? null
}

export class AppCrashBoundary extends Component<
  AppCrashBoundaryProps,
  AppCrashBoundaryState
> {
  timeoutId: number | null = null

  state: AppCrashBoundaryState = {
    componentStack: "",
    copied: false,
    error: null,
    reloading: false,
  }

  static getDerivedStateFromError(error: Error): AppCrashBoundaryState {
    return {
      componentStack: "",
      copied: false,
      error,
      reloading: isStaleChunkError(error),
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    const componentStack = info.componentStack ?? ""

    // 发版后旧标签页拉不到新 chunk：静默刷新一次恢复，不上报、不展示崩溃页。
    // 仅当刷新被防抖跳过（说明是持续错误而非发版）时才回退到崩溃页。
    if (isStaleChunkError(error)) {
      if (reloadForStaleChunk()) {
        return
      }
      this.setState({ componentStack, reloading: false })
      return
    }

    Sentry.captureException(error, {
      extra: {
        componentStack,
      },
    })
    this.setState({ componentStack })
  }

  componentWillUnmount() {
    if (this.timeoutId !== null) {
      window.clearTimeout(this.timeoutId)
    }
  }

  handleCopy = async () => {
    const { error, componentStack } = this.state
    if (!error) return

    const copied = await copyToClipboard(buildErrorSummary(error, componentStack))
    if (!copied) return

    this.setState({ copied: true })
    if (this.timeoutId !== null) {
      window.clearTimeout(this.timeoutId)
    }
    this.timeoutId = window.setTimeout(() => {
      this.setState({ copied: false })
      this.timeoutId = null
    }, 2000)
  }

  handleRefresh = () => {
    window.location.reload()
  }

  render() {
    const { children } = this.props
    const { componentStack, copied, error, reloading } = this.state
    const componentName = getCrashComponentName(componentStack)

    if (!error) {
      return children
    }

    // 等待自动刷新期间渲染空白，避免崩溃页一闪而过
    if (reloading) {
      return null
    }

    return (
      <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-[radial-gradient(circle_at_top,rgba(249,115,22,0.2),transparent_35%),radial-gradient(circle_at_bottom_right,rgba(59,130,246,0.18),transparent_30%),hsl(var(--background))] px-6 py-10">
        <div className="absolute inset-0 bg-[linear-gradient(135deg,transparent_0%,rgba(255,255,255,0.02)_50%,transparent_100%)]" />
        <div className="relative w-full max-w-2xl rounded-[28px] border border-[hsl(var(--border))] bg-[hsl(var(--card))/0.92] p-8 shadow-[0_24px_80px_rgba(0,0,0,0.35)] backdrop-blur">
          <div className="flex items-start gap-4">
            <div className="rounded-2xl border border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] p-3 text-[hsl(var(--swf-warning))]">
              <AlertTriangle className="h-6 w-6" />
            </div>
            <div className="min-w-0 flex-1 space-y-3">
              <div className="space-y-1">
                <p className="text-xs font-medium uppercase tracking-[0.32em] text-[hsl(var(--swf-warning))]">
                  应用异常
                </p>
                <h1 className="text-2xl font-semibold text-[hsl(var(--foreground))]">
                  页面渲染中断了
                </h1>
                <p className="max-w-xl text-sm leading-6 text-[hsl(var(--muted-foreground))]">
                  {error.message || "发生了未预期的渲染错误，请刷新页面后重试。"}
                </p>
                {componentName ? (
                  <p className="text-xs text-[hsl(var(--swf-warning))]">出错组件：{componentName}</p>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => void this.handleCopy()}
                  className="inline-flex items-center gap-2 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--background))/0.7] px-4 py-2 text-sm text-[hsl(var(--foreground))] transition-colors hover:border-[hsl(var(--swf-warning)/0.3)] hover:bg-[hsl(var(--swf-warning-soft))]"
                >
                  <Copy className="h-4 w-4" />
                  {copied ? "已复制错误信息" : "复制错误信息"}
                </button>
                <button
                  type="button"
                  onClick={this.handleRefresh}
                  className="inline-flex items-center gap-2 rounded-full bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90"
                >
                  <RefreshCcw className="h-4 w-4" />
                  刷新页面
                </button>
              </div>

              <details className="group rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--background))/0.72] p-4">
                <summary className="cursor-pointer list-none text-sm font-medium text-[hsl(var(--foreground))] [&::-webkit-details-marker]:hidden">
                  <span className="group-open:hidden">展开错误详情</span>
                  <span className="hidden group-open:inline">收起错误详情</span>
                </summary>
                <pre className="mt-4 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted))] p-4 text-xs leading-6 text-[hsl(var(--muted-foreground))]">
                  {buildErrorSummary(error, componentStack)}
                </pre>
              </details>
            </div>
          </div>
        </div>
      </div>
    )
  }
}
