interface CardStateProps {
  content: string
  message?: string
}

export function CardLoadingState({ content }: CardStateProps) {
  return (
    <div className="my-4 rounded-md border border-[hsl(var(--primary)/0.2)] bg-[hsl(var(--primary)/0.05)] p-4">
      <div className="mb-2 flex items-center gap-2">
        <div className="h-4 w-4 animate-spin rounded-full border-2 border-[hsl(var(--primary))] border-t-transparent" />
        <p className="text-sm text-[hsl(var(--primary))]">正在加载卡片数据...</p>
      </div>
      <details className="mt-2">
        <summary className="cursor-pointer text-xs text-[hsl(var(--primary)/0.7)]">查看接收中的数据</summary>
        <pre className="mt-1 whitespace-pre-wrap rounded bg-[hsl(var(--primary)/0.1)] p-2 font-mono text-xs text-[hsl(var(--primary)/0.8)]">
          {content}
        </pre>
      </details>
    </div>
  )
}

export function CardErrorState({ content, message }: CardStateProps) {
  return (
    <div className="my-4 rounded-md border border-red-500/20 bg-red-500/5 p-4">
      <p className="mb-2 text-sm text-red-400">{message || "卡片数据解析失败"}</p>
      <details className="mt-2">
        <summary className="cursor-pointer text-xs text-red-400/70 hover:underline">
          查看原始代码块
        </summary>
        <pre className="mt-2 overflow-x-auto whitespace-pre-wrap rounded bg-red-500/10 p-3 font-mono text-xs text-red-400/80">
          {content}
        </pre>
      </details>
    </div>
  )
}

export function CardWarningState({ content, message }: CardStateProps) {
  return (
    <div className="my-4 rounded-md border border-yellow-500/20 bg-yellow-500/5 p-4">
      <p className="mb-2 text-sm text-yellow-400">{message || "数据格式不符合卡片要求"}</p>
      <details className="mt-2">
        <summary className="cursor-pointer text-xs text-yellow-400/70">查看原始数据</summary>
        <pre className="mt-1 whitespace-pre-wrap rounded bg-yellow-500/10 p-2 font-mono text-xs text-yellow-400/80">
          {content}
        </pre>
      </details>
    </div>
  )
}
