import { MarkdownContent } from "@blade-hq/agent-kit/react"

export function MarkdownPreview({ content }: { content: string }) {
  return (
    <div className="p-4">
      <MarkdownContent className="prose prose-sm prose-invert max-w-none">
        {content}
      </MarkdownContent>
    </div>
  )
}
