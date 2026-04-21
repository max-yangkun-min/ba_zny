import { getAuthedUrl } from "../../api/client"
import { extractTextAttachments, getFileParts, getImageParts, getTextContent } from "../../lib/chat"
import type { ChatMessage } from "../../schemas/message"
import { useSessionStore } from "../../stores/session-store"
import { MarkdownContent } from "../markdown/MarkdownContent"
import { MessageContextPills } from "./MessageContextPills"
import { MessageFileAttachmentList } from "./MessageFileAttachmentList"
import { MessageActions } from "./MessageActions"
import { TextAttachmentPills } from "./TextAttachmentPills"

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

const IMAGE_ATTACHMENT_EXT_RE = /\.(png|jpg|jpeg|gif|webp|bmp)$/i

function isImageTextAttachment(name: string, uploadedPath?: string): boolean {
  return IMAGE_ATTACHMENT_EXT_RE.test(uploadedPath ?? "") || IMAGE_ATTACHMENT_EXT_RE.test(name)
}

function buildSessionFileUrl(sessionId: string, filePath: string): string {
  return getAuthedUrl(
    `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(filePath)}`,
  )
}

export function UserMessageBubble({ message }: UserMessageProps) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const _textContent = getTextContent(message.content)
  const fileParts = getFileParts(message.content)
  const imageParts = getImageParts(message.content)
  const {
    cleanText,
    attachments: textAttachments,
    contexts: textContexts,
  } = extractTextAttachments(message.content)
  const trimmedClean = cleanText.trim()
  const imageTextAttachments = activeSessionId
    ? textAttachments
        .flatMap((attachment) => {
          if (
            typeof attachment.uploadedPath !== "string" ||
            !isImageTextAttachment(attachment.name, attachment.uploadedPath)
          ) {
            return []
          }
          return [
            {
              ...attachment,
              url: buildSessionFileUrl(activeSessionId, attachment.uploadedPath),
            },
          ]
        })
    : []
  const nonImageTextAttachments = textAttachments.filter(
    (attachment) =>
      !attachment.uploadedPath || !isImageTextAttachment(attachment.name, attachment.uploadedPath),
  )

  return (
    <div className="flex justify-end">
      <div className="group flex max-w-[72%] flex-col items-end gap-3">
        {(imageParts.length > 0 || imageTextAttachments.length > 0) && (
          <div className="grid gap-2">
            {imageParts.map((part) => (
              <img
                key={part.image_url.url}
                src={part.image_url.url}
                alt="用户上传的图片"
                className="max-h-64 rounded-xl border border-[hsl(var(--user-msg-border))] object-cover"
              />
            ))}
            {imageTextAttachments.map((attachment) => (
              <img
                key={`${attachment.uploadedPath}:${attachment.name}`}
                src={attachment.url}
                alt={attachment.name || "用户上传的图片"}
                className="max-h-64 rounded-xl border border-[hsl(var(--user-msg-border))] object-cover"
              />
            ))}
          </div>
        )}
        <MessageFileAttachmentList files={fileParts} />
        <TextAttachmentPills attachments={nonImageTextAttachments} />
        <MessageContextPills contexts={textContexts} />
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
            content={trimmedClean}
            className="opacity-0 transition-opacity group-hover:opacity-100"
          />
        )}
      </div>
    </div>
  )
}

export function ErrorMessageBlock({ message }: { message: ErrorChatMessage }) {
  const text = getTextContent(message.content)
  const looksLikeModelUnavailable = /no source matches this model|404/i.test(text)
  return (
    <div className="flex justify-center">
      <div className="max-w-[85%] border-l-[3px] border-[hsl(var(--destructive))] px-4 py-1 text-sm leading-7 text-[hsl(var(--destructive))]">
        {text}
        {looksLikeModelUnavailable ? (
          <div className="mt-1 opacity-80">模型可能未启动，请稍后重试。</div>
        ) : null}
      </div>
    </div>
  )
}
