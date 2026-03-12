import { Streamdown } from "streamdown"

export function MarkdownPreview({ content }: { content: string }) {
  return (
    <div className="p-4">
      <Streamdown className="prose prose-sm prose-invert max-w-none">{content}</Streamdown>
    </div>
  )
}
