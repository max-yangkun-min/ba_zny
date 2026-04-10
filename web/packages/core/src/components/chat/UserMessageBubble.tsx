import { extractTextAttachments, getFileParts, getImageParts, getTextContent } from "../../lib/chat"
import type { ChatMessage } from "../../schemas/message"
import { MarkdownContent } from "../markdown/MarkdownContent"
import { MessageFileAttachmentList } from "./MessageFileAttachmentList"
import { TextAttachmentPills } from "./TextAttachmentPills"
import { MessageActions } from "./MessageActions"

export type UserChatMessage = ChatMessage & { role: "user" }
export type ErrorChatMessage = ChatMessage & { role: "error" }

export function isUserMessage(message: ChatMessage): message is UserChatMessage {
  return message.role === "user"
}

export function isErrorMessage(message: ChatMessage): message is ErrorChatMessage {
  return message.role === "error"
}

interface UserMessageProps {
  message: UserChatMessage
}

export function UserMessageBubble({ message }: UserMessageProps) {
  const textContent = getTextContent(message.content)
  const fileParts = getFileParts(message.content)
  const imageParts = getImageParts(message.content)
  const { cleanText, attachments: textAttachments } = extractTextAttachments(message.content)
  const trimmedClean = cleanText.trim()

  return (
    <div className="flex justify-end">
      <div className="group flex max-w-[72%] flex-col items-end gap-3">
        {imageParts.length > 0 && (
          <div className="grid gap-2">
            {imageParts.map((part) => (
              <img
                key={part.image_url.url}
                src={part.image_url.url}
                alt="用户上传的图片"
                className="max-h-64 rounded-xl border border-[hsl(var(--user-msg-border))] object-cover"
              />
            ))}
          </div>
        )}
        <MessageFileAttachmentList files={fileParts} />
        <TextAttachmentPills attachments={textAttachments} />
        {trimmedClean && (
          <div className="rounded-2xl border border-[hsl(var(--user-msg-border))] bg-[hsl(var(--user-msg-bg))] px-4 py-2.5 text-sm leading-relaxed text-[hsl(var(--user-msg-fg))] shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]">
            <MarkdownContent
              className="prose prose-sm prose-invert max-w-none [&_li>p]:inline [&_p]:mb-3 [&_p:last-child]:mb-0"
              controls={{ code: true }}
            >
              {cleanText}
            </MarkdownContent>
          </div>
        )}
        {trimmedClean && (
          <MessageActions
            content={textContent}
            className="opacity-0 transition-opacity group-hover:opacity-100"
          />
        )}
      </div>
    </div>
  )
}

export function ErrorMessageBlock({ message }: { message: ErrorChatMessage }) {
  return (
    <div className="flex justify-center">
      <div className="max-w-[85%] border-l-[3px] border-[hsl(var(--destructive))] px-4 py-1 text-sm leading-7 text-[hsl(var(--destructive))]">
        {getTextContent(message.content)}
      </div>
    </div>
  )
}
