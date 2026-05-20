import { MarkdownContent } from "@blade-hq/agent-kit"

export function MarkdownPreview({ content }: { content: string }) {
  return (
    <div className="p-4">
      <MarkdownContent className="prose prose-sm prose-invert max-w-none">
        {content}
      </MarkdownContent>
    </div>
  )
}
