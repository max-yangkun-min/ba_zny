import { AlertTriangle } from "lucide-react"
import { Component, type ErrorInfo, type ReactNode } from "react"

interface Props {
  label: string
  details?: string
  resetKey?: string
  children: ReactNode
}

interface State {
  componentStack: string
  error: Error | null
}

function getFirstComponentName(componentStack: string): string | null {
  const match = componentStack.match(/\n\s+at\s+([^\s(]+)/)
  return match?.[1] ?? null
}

/** 消息级渲染错误边界：单条消息渲染崩溃时降级为提示卡片，不拖垮整个列表。 */
export class RenderErrorBoundary extends Component<Props, State> {
  state: State = {
    componentStack: "",
    error: null,
  }

  static getDerivedStateFromError(error: Error): State {
    return {
      componentStack: "",
      error,
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    const componentStack = info.componentStack ?? ""
    console.error(`${this.props.label} render error:`, error, info)
    this.setState({ componentStack })
  }

  componentDidUpdate(prevProps: Props) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ componentStack: "", error: null })
    }
  }

  render() {
    const { children, details, label } = this.props
    const { componentStack, error } = this.state

    if (!error) {
      return children
    }

    const componentName = getFirstComponentName(componentStack)

    return (
      <div className="blade-chat-render-error rounded-xl border border-amber-500/30 bg-amber-500/8 px-4 py-3 text-sm text-amber-100">
        <div className="flex items-start gap-2">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
          <div className="min-w-0 flex-1">
            <div className="font-medium">{label}渲染失败</div>
            <div className="mt-1 break-words text-xs leading-5 text-amber-100/75">
              {componentName ? `组件：${componentName}。` : null}
              {error.message || "发生了未预期的渲染错误。"}
            </div>
            {details ? (
              <div className="mt-1 truncate text-xs text-amber-100/55">{details}</div>
            ) : null}
          </div>
        </div>
      </div>
    )
  }
}
