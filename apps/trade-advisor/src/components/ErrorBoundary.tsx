import { Component, type ReactNode } from "react";

interface State { error: Error | null }

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error, info: any) {
    console.error("[ErrorBoundary]", error, info);
  }
  render() {
    if (this.state.error) {
      return (
        <div className="min-h-screen p-8 bg-canvas">
          <div className="card p-6 max-w-2xl mx-auto">
            <div className="text-lg font-semibold text-red-700 mb-2">渲染失败</div>
            <pre className="text-xs whitespace-pre-wrap text-ink-700 bg-canvas-soft p-3 rounded">{String(this.state.error?.stack || this.state.error?.message || this.state.error)}</pre>
            <button className="btn-primary mt-3" onClick={() => location.reload()}>刷新页面</button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}