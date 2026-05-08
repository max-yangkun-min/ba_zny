import { AlertTriangle, Copy, RefreshCcw, Wrench } from 'lucide-react'
import { Component, type ErrorInfo, type ReactNode } from 'react'

interface AppCrashBoundaryProps {
  children: ReactNode
}

interface AppCrashBoundaryState {
  componentStack: string
  copied: boolean
  error: Error | null
}

function buildErrorSummary(error: Error, componentStack: string) {
  const details = [
    `message: ${error.message || 'unknown error'}`,
    error.stack ? `stack:\n${error.stack}` : null,
    componentStack ? `componentStack:\n${componentStack}` : null,
  ].filter(Boolean)

  return details.join('\n\n')
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

function isInIframe(): boolean {
  try {
    return window.self !== window.top
  } catch {
    return false
  }
}

export class AppCrashBoundary extends Component<AppCrashBoundaryProps, AppCrashBoundaryState> {
  timeoutId: number | null = null

  state: AppCrashBoundaryState = {
    componentStack: '',
    copied: false,
    error: null,
  }

  static getDerivedStateFromError(error: Error): AppCrashBoundaryState {
    return {
      componentStack: '',
      copied: false,
      error,
    }
  }

  componentDidCatch(_error: Error, info: ErrorInfo) {
    const componentStack = info.componentStack ?? ''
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

    const copied = await copyText(buildErrorSummary(error, componentStack))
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

  handleAiFix = () => {
    const { error, componentStack } = this.state
    if (!error || !isInIframe()) return

    window.parent.postMessage(
      {
        type: 'ai_fix_request',
        source: 'app_crash_boundary',
        payload: {
          summary: buildErrorSummary(error, componentStack),
        },
      },
      '*',
    )
  }

  handleRefresh = () => {
    window.location.reload()
  }

  render() {
    const { children } = this.props
    const { componentStack, copied, error } = this.state

    if (!error) {
      return children
    }

    return (
      <div className="flex min-h-screen items-center justify-center bg-white px-6 py-10">
        <div className="w-full max-w-2xl rounded-2xl border border-gray-200 bg-white p-8 shadow-lg">
          <div className="flex items-start gap-4">
            <div className="rounded-2xl border border-amber-300 bg-amber-50 p-3 text-amber-700">
              <AlertTriangle className="h-6 w-6" />
            </div>
            <div className="min-w-0 flex-1 space-y-3">
              <div className="space-y-1">
                <h1 className="text-2xl font-semibold text-black">页面渲染中断</h1>
                <p className="max-w-xl text-sm leading-6 text-gray-700">
                  {error.message || '页面遇到异常，请刷新后重试。'}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => void this.handleCopy()}
                  className="inline-flex items-center gap-2 rounded-full border border-gray-300 bg-white px-4 py-2 text-sm text-black transition-colors hover:bg-gray-100"
                >
                  <Copy className="h-4 w-4" />
                  {copied ? '已复制错误信息' : '复制错误信息'}
                </button>
                {isInIframe() ? (
                  <button
                    type="button"
                    onClick={this.handleAiFix}
                    className="inline-flex items-center gap-2 rounded-full border border-gray-300 bg-white px-4 py-2 text-sm text-black transition-colors hover:bg-gray-100"
                  >
                    <Wrench className="h-4 w-4" />
                    AI修复
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={this.handleRefresh}
                  className="inline-flex items-center gap-2 rounded-full bg-black px-4 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90"
                >
                  <RefreshCcw className="h-4 w-4" />
                  刷新页面
                </button>
              </div>

              <details className="group rounded-xl border border-gray-200 bg-gray-50 p-3">
                <summary className="cursor-pointer list-none text-sm font-medium text-black [&::-webkit-details-marker]:hidden">
                  <span className="group-open:hidden">查看详细错误</span>
                  <span className="hidden group-open:inline">收起详细错误</span>
                </summary>
                <pre className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-gray-200 bg-white p-3 text-xs leading-6 text-black">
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
