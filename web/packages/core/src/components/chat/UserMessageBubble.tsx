import { useState } from "react"
import { getAuthedUrl } from "../../api/client"
import { extractTextAttachments, getFileParts, getImageParts, getTextContent } from "../../lib/chat"
import { dispatchPreview } from "../../lib/preview-dispatch"
import type { ChatMessage } from "../../schemas/message"
import { useSessionStore } from "../../stores/session-store"
import { MarkdownContent } from "../markdown/MarkdownContent"
import { AttachmentPreviewDialog } from "./AttachmentPreviewDialog"
import { ImageLightbox } from "./ImageLightbox"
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
  const textContent = getTextContent(message.content)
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

  // R6：把两批图片合并成 lightbox 能直接消费的列表，点击任一图片在原位置
  // 打开 lightbox 并定位到对应 index。组合顺序必须和下面渲染的 DOM 一致，
  // 否则 index 会错位。
  const lightboxImages = [
    ...imageParts.map((part) => ({
      src: part.image_url.url,
      alt: "用户上传的图片",
    })),
    ...imageTextAttachments.map((attachment) => ({
      src: attachment.url,
      alt: attachment.name || "用户上传的图片",
    })),
  ]
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)

  // R6：文本/未知附件预览 state
  const [preview, setPreview] = useState<{
    filename: string
    url: string
    mode: "markdown" | "text" | "default"
  } | null>(null)
  const handleTextAttachmentPreview = (
    attachment: { name: string; uploadedPath?: string },
  ) => {
    if (!activeSessionId || !attachment.uploadedPath) return
    const url = buildSessionFileUrl(activeSessionId, attachment.uploadedPath)
    const kind = dispatchPreview(attachment.name, url).kind
    // image 由上游 imageTextAttachments 已单独渲染为 <img>（走 ImageLightbox），
    // 这里只处理 text / default
    if (kind === "image") return
    const lower = attachment.name.toLowerCase()
    const mode: "markdown" | "text" | "default" =
      kind === "text" ? (lower.endsWith(".md") ? "markdown" : "text") : "default"
    setPreview({ filename: attachment.name, url, mode })
  }

  return (
    <div className="flex justify-end">
      <div className="group flex max-w-[72%] flex-col items-end gap-3">
        {(imageParts.length > 0 || imageTextAttachments.length > 0) && (
          <div className="grid gap-2">
            {imageParts.map((part, idx) => (
              <button
                type="button"
                key={part.image_url.url}
                onClick={() => setLightboxIndex(idx)}
                className="cursor-zoom-in"
                title="查看大图"
              >
                <img
                  src={part.image_url.url}
                  alt="用户上传的图片"
                  className="max-h-64 rounded-xl border border-[hsl(var(--user-msg-border))] object-cover"
                />
              </button>
            ))}
            {imageTextAttachments.map((attachment, idx) => (
              <button
                type="button"
                key={`${attachment.uploadedPath}:${attachment.name}`}
                onClick={() => setLightboxIndex(imageParts.length + idx)}
                className="cursor-zoom-in"
                title="查看大图"
              >
                <img
                  src={attachment.url}
                  alt={attachment.name || "用户上传的图片"}
                  className="max-h-64 rounded-xl border border-[hsl(var(--user-msg-border))] object-cover"
                />
              </button>
            ))}
          </div>
        )}
        {lightboxImages.length > 0 && (
          <ImageLightbox
            open={lightboxIndex != null}
            onOpenChange={(open) => {
              if (!open) setLightboxIndex(null)
            }}
            images={lightboxImages}
            initialIndex={lightboxIndex ?? 0}
          />
        )}
        <MessageFileAttachmentList files={fileParts} />
        <TextAttachmentPills
          attachments={nonImageTextAttachments}
          onPreview={handleTextAttachmentPreview}
        />
        {preview && (
          <AttachmentPreviewDialog
            open={preview != null}
            onOpenChange={(open) => {
              if (!open) setPreview(null)
            }}
            filename={preview.filename}
            url={preview.url}
            mode={preview.mode}
          />
        )}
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
