import { Component, type ErrorInfo, type ReactNode } from 'react'
import { CrashView } from './CrashView'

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

  handleRefresh = () => {
    window.location.reload()
  }

  render() {
    const { children } = this.props
    const { componentStack, copied, error } = this.state

    if (!error) {
      return children
    }

    const summary = buildErrorSummary(error, componentStack)

    return (
      <CrashView
        title="页面渲染中断"
        message={error.message || '页面遇到异常，请刷新后重试。'}
        summary={summary}
        copied={copied}
        onCopy={() => void this.handleCopy()}
        onRefresh={this.handleRefresh}
      />
    )
  }
}
