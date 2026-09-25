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
      <div className="blade-chat-render-error rounded-xl border border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] px-4 py-3 text-sm text-[hsl(var(--foreground))]">
        <div className="flex items-start gap-2">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--swf-warning))]" />
          <div className="min-w-0 flex-1">
            <div className="font-medium">{label}渲染失败</div>
            <div className="mt-1 break-words text-xs leading-5 text-[hsl(var(--secondary-foreground))]">
              {componentName ? `组件：${componentName}。` : null}
              {error.message || "发生了未预期的渲染错误。"}
            </div>
            {details ? (
              <div className="mt-1 truncate text-xs text-[hsl(var(--muted-foreground))]">{details}</div>
            ) : null}
          </div>
        </div>
      </div>
    )
  }
}
