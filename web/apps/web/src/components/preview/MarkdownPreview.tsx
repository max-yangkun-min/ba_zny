export function MarkdownPreview({ content }: { content: string }) {
  return (
    <div className="prose prose-sm dark:prose-invert max-w-none p-4">
      {/* TODO: Replace with proper markdown renderer */}
      <pre className="whitespace-pre-wrap text-sm">{content}</pre>
    </div>
  )
}
