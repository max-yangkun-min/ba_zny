export function FilePreview({ content, title }: { content: string; title?: string }) {
  return (
    <div className="p-3">
      {title && (
        <div className="mb-2 text-xs font-mono text-[hsl(var(--muted-foreground))]">{title}</div>
      )}
      <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-[hsl(var(--muted))] p-3 font-mono text-xs">
        {content}
      </pre>
    </div>
  )
}
