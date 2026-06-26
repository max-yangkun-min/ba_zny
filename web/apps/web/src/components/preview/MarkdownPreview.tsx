import { MarkdownContent } from "@blade-hq/agent-kit/react"

export function MarkdownPreview({ content, sessionId }: { content: string; sessionId?: string }) {
  return (
    <div className="p-4">
      <MarkdownContent sessionId={sessionId} className="prose prose-sm prose-invert max-w-none">
        {content}
      </MarkdownContent>
    </div>
  )
}
