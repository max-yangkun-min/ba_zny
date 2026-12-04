import { MarkdownRenderer } from "@blade-hq/agent-react/internal"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "@/agent/api/client"
import type { MarkdownComponents } from "@blade-hq/agent-react/internal"

interface FeedbackConversation {
  messages: { role: "user" | "assistant"; content: string }[]
  files: string[]
}

const readOnlyMarkdown: MarkdownComponents = {
  a: ({ children }) => <span>{children}</span>,
  img: ({ alt }) => <span>{alt}</span>,
}

export function FeedbackConversationDialog({ threadId, onClose }: { threadId: string; onClose: () => void }) {
  const conversation = useQuery({
    queryKey: ["admin", "feedback", "conversation", threadId],
    queryFn: ({ signal }) => apiFetch<FeedbackConversation>(
      `/api/admin/feedback/${encodeURIComponent(threadId)}/conversation`, { signal },
    ),
    retry: false,
    gcTime: 0,
  })
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
        <DialogTitle>附带的对话</DialogTitle>
        <DialogDescription>显示提交反馈前的对话内容</DialogDescription>
        {conversation.isPending && <output>正在读取…</output>}
        {conversation.isError && <p role="alert" className="text-destructive">{conversation.error.message}</p>}
        {conversation.data && (
          <>
            {conversation.data.messages.length === 0 && <p>提交时还没有可展示的消息。</p>}
            {conversation.data.messages.map(({ role, content }, index) => (
              <div key={index} className="space-y-2 rounded-lg bg-muted/50 p-3 text-sm">
                <p className="font-medium">{role === "user" ? "用户" : "助手"}</p>
                {role === "assistant"
                  ? <MarkdownRenderer className="prose max-w-none text-foreground" components={readOnlyMarkdown}>{content}</MarkdownRenderer>
                  : <p className="whitespace-pre-wrap break-words">{content}</p>}
              </div>
            ))}
            {conversation.data.files.length > 0 && (
              <div className="text-sm">
                <p className="font-medium">生成的文件</p>
                <ul className="mt-1 list-inside list-disc break-words">
                  {conversation.data.files.map((name) => <li key={name}>{name}</li>)}
                </ul>
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
