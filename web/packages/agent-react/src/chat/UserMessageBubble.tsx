import { ContextAttachmentPills } from "./ContextAttachmentPills"
import { UserMessageText } from "../components/UserMessageText"
import { MessageImage } from "../components/MessageImage"
import { chatErrorForDisplay } from "@blade-hq/agent-client"
import { useEffect, useState } from "react"
import { useOptionalBladeClient } from "../context"
import { extractTextAttachments, getFileParts, getImageParts, getTextContent } from "@blade-hq/agent-client/internal"
import { dispatchPreview, isImageFilename } from "./lib/preview-dispatch"
import { parseWhatIfPrompt } from "../lib/whatif-prompt"
import type { ChatMessage } from "@blade-hq/agent-client/internal"
import { useAsyncValue } from "./lib/use-async-value"
import { useCurrentChatSessionId } from "./runtime/session-source"
import { cn } from "../lib/utils"
import { useChatCustomization } from "./customization"
import { MarkdownContent } from "./markdown/MarkdownContent"
import { AttachmentPreviewDialog } from "./AttachmentPreviewDialog"
import { ImageLightbox } from "./ImageLightbox"
import { MessageContextPills } from "./MessageContextPills"
import { MessageFileAttachmentList } from "./MessageFileAttachmentList"
import { MessageActions } from "./MessageActions"
import { TextAttachmentPills } from "./TextAttachmentPills"
import { WhatIfUserBubble } from "../components/WhatIfUserBubble"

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
  className?: string
}

export const USER_MESSAGE_MARKDOWN_CLASS =
  "prose prose-invert chat-prose max-w-none [&_li>p]:inline [&_li>p]:whitespace-pre-wrap [&_p]:whitespace-pre-wrap"

function isImageTextAttachment(name: string, uploadedPath?: string): boolean {
  return isImageFilename(name) || isImageFilename(uploadedPath ?? "")
}

function sessionFilePath(sessionId: string, filePath: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(filePath)}`
}

function useAttachmentImageUrls(sessionId: string | null, filePaths: string[]): Array<string | null | undefined> {
  const client = useOptionalBladeClient()
  const key = sessionId && client && filePaths.length > 0 ? `${sessionId}\n${filePaths.join("\n")}` : null
  const { data } = useAsyncValue(key, async (signal) => {
    if (!sessionId || !client) return []
    const results = await Promise.allSettled(
      filePaths.map(async (filePath) => {
        const response = await client.fetch("GET", sessionFilePath(sessionId, filePath), { signal })
        return URL.createObjectURL(await response.blob())
      }),
    )
    return results.map((result) => (result.status === "fulfilled" ? result.value : null))
  })
  useEffect(
    () => () => {
      for (const url of data ?? []) if (url) URL.revokeObjectURL(url)
    },
    [data],
  )
  return filePaths.map((_, index) => data?.[index])
}

const isSending = (message: ChatMessage) => message.status === "streaming"

export function UserMessageBubble({ message, className }: UserMessageProps) {
  const activeSessionId = useCurrentChatSessionId()
  const client = useOptionalBladeClient()
  const customBubble = useChatCustomization()?.renderers?.userMessage?.({ message })
  const _textContent = getTextContent(message.content)
  const fileParts = getFileParts(message.content)
  const imageParts = getImageParts(message.content)
  const {
    cleanText,
    attachments: textAttachments,
    contexts: textContexts,
  } = extractTextAttachments(message.content)
  const trimmedClean = cleanText.trim()
  const skillRefs = message.refs?.filter((ref) => ref.provider === "skill")
  const skillPills = <UserMessageText text={cleanText} skillRefs={skillRefs} renderText={() => null} />
  const pluginRefs = message.refs?.filter((ref) => ref.provider === "plugin")
  const pluginPills = pluginRefs?.length ? <div className="flex flex-wrap justify-end gap-1.5" aria-label="消息引用">{pluginRefs.map((ref) => <span key={`${ref.plugin}:${ref.server}:${ref.id}`} className="max-w-full truncate rounded-full border border-border bg-muted px-2.5 py-1 text-xs">{ref.label}</span>)}</div> : null
  const topicAssetPills = message.topic_asset_refs?.length ? (
    <div className="flex max-w-full flex-wrap justify-end gap-1.5" aria-label="引用的工作空间资产">
      {message.topic_asset_refs.map((ref) => (
        <span key={`${ref.topic_id}:${ref.path}`} title={ref.path} className="max-w-full truncate rounded-full border border-border bg-muted px-2.5 py-1 text-xs text-foreground">
          工作空间资产 · {ref.path}
        </span>
      ))}
    </div>
  ) : null

  const whatifParsed =
    trimmedClean &&
    imageParts.length === 0 &&
    fileParts.length === 0 &&
    textAttachments.length === 0
      ? parseWhatIfPrompt(cleanText)
      : null
  if (whatifParsed && customBubble == null) {
    return (
      <div part="user-row" className="blade-chat-user-row flex justify-end">
        <div className="blade-chat-user-col group flex max-w-[72%] flex-col items-end gap-2">
          {pluginPills}
          {topicAssetPills}
          <ContextAttachmentPills attachments={message.context_attachments} />
          {skillPills}
          <WhatIfUserBubble parsed={whatifParsed} />
          {whatifParsed.userText && (
            <MessageActions
              content={whatifParsed.userText}
              className="opacity-0 [@media(hover:none)]:opacity-100 transition-opacity group-hover:opacity-100"
            />
          )}
        </div>
      </div>
    )
  }
  const imageSourcePaths = new Set(imageParts.map((part) => part.image_url.source_path))
  const imageTextAttachmentMeta = activeSessionId
    ? textAttachments.flatMap((attachment) => {
        if (!isImageTextAttachment(attachment.name, attachment.uploadedPath)
            || imageSourcePaths.has(attachment.uploadedPath ?? attachment.name)) return []
        return [{ ...attachment, filePath: attachment.uploadedPath ?? attachment.name }]
      })
    : []
  const nonImageTextAttachments = textAttachments.filter(
    (attachment) => !isImageTextAttachment(attachment.name, attachment.uploadedPath),
  )

  const imageAttachmentUrls = useAttachmentImageUrls(
    activeSessionId,
    imageTextAttachmentMeta.map((attachment) => attachment.filePath),
  )

  const lightboxImages = [
    ...imageParts.map((part) => ({
      src: part.image_url.url,
      alt: "用户上传的图片",
    })),
    ...imageAttachmentUrls.map((url, i) => ({
      src: url ?? "",
      alt: imageTextAttachmentMeta[i]?.name || "用户上传的图片",
    })),
  ]
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)

  const [preview, setPreview] = useState<{
    filename: string
    url: string
    mode: "markdown" | "text" | "default"
  } | null>(null)
  const handleTextAttachmentPreview = (
    attachment: { name: string; uploadedPath?: string },
  ) => {
    if (!activeSessionId || !client) return
    const pathForUrl = attachment.uploadedPath ?? attachment.name
    const url = client.buildAuthedUrl(sessionFilePath(activeSessionId, pathForUrl))
    const kind = dispatchPreview(attachment.name, url).kind
    if (kind === "image") {
      const existingIdx = lightboxImages.findIndex((img) => img.src === url)
      if (existingIdx >= 0) {
        setLightboxIndex(existingIdx)
      } else {
        setPreview({ filename: attachment.name, url, mode: "default" })
      }
      return
    }
    const lower = attachment.name.toLowerCase()
    const mode: "markdown" | "text" | "default" =
      kind === "text" ? (lower.endsWith(".md") ? "markdown" : "text") : "default"
    setPreview({ filename: attachment.name, url, mode })
  }

  return (
    <div part="user-row" className={cn("blade-chat-user-row flex justify-end", className)}>
      <div className="blade-chat-user-col group flex max-w-[72%] flex-col items-end gap-3">
        {(imageParts.length > 0 || imageTextAttachmentMeta.length > 0) && (
          <div className="grid gap-2">
            {imageParts.map((part, idx) => (
              <button
                type="button"
                key={part.image_url.url}
                onClick={() => setLightboxIndex(idx)}
                className="cursor-zoom-in"
                title="查看大图"
              >
                <MessageImage
                  src={part.image_url.url}
                width={part.image_url.width}
                height={part.image_url.height}
                  alt="用户上传的图片"
                  className="max-h-64 rounded-xl border border-[hsl(var(--user-msg-border))] object-cover"
                />
              </button>
            ))}
            {imageTextAttachmentMeta.map((att, idx) => {
              const blobUrl = imageAttachmentUrls[idx]
              return blobUrl ? (
                <button
                  type="button"
                  key={`${att.uploadedPath}:${att.name}`}
                  onClick={() => setLightboxIndex(imageParts.length + idx)}
                  className="cursor-zoom-in"
                  title="查看大图"
                >
                  <img
                    src={blobUrl}
                    alt={att.name || "用户上传的图片"}
                    className="max-h-64 rounded-xl border border-[hsl(var(--user-msg-border))] object-cover"
                  />
                </button>
              ) : blobUrl === null ? null : (
                <div
                  key={`${att.uploadedPath}:${att.name}`}
                  className="flex h-20 items-center justify-center rounded-xl border border-[hsl(var(--user-msg-border))] bg-[hsl(var(--muted)/0.3)] text-xs text-[hsl(var(--muted-foreground))]"
                >
                  加载中...
                </div>
              )
            })}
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
        {pluginPills}
          {topicAssetPills}
          <ContextAttachmentPills attachments={message.context_attachments} />
        {(trimmedClean || Boolean(skillRefs?.length)) && (
          customBubble != null ? <>{skillPills}{customBubble}</> : <div
            part="user-bubble"
            className={cn("blade-chat-user-bubble max-w-full rounded-[24px] bg-[hsl(var(--user-msg-bg))] px-4 py-2.5 text-base leading-[1.7] transition-colors duration-200",
              isSending(message) ? "text-[hsl(var(--muted-foreground))]" : "text-[hsl(var(--user-msg-fg))]")}>
            <UserMessageText
              text={cleanText}
              skillRefs={skillRefs}
              renderText={(body) => (
                <MarkdownContent
                  className={cn(USER_MESSAGE_MARKDOWN_CLASS, "text-inherit [&_strong]:text-inherit [&_p]:text-inherit")}
                  controls={{ code: true }}
                >
                  {body}
                </MarkdownContent>
              )}
            />
          </div>
        )}
        {trimmedClean && !isSending(message) && (
          <MessageActions content={cleanText} className="opacity-0 transition-opacity group-hover:opacity-100 [@media(hover:none)]:opacity-100" />
        )}
      </div>
    </div>
  )
}

export function ErrorMessageBlock({
  message,
  className,
}: {
  message: ErrorChatMessage
  className?: string
}) {
  const text = chatErrorForDisplay(getTextContent(message.content))
  const looksLikeModelUnavailable = /no source matches this model|404/i.test(text)
  return (
    <div part="error-row" className={cn("blade-chat-error-row flex min-w-0 justify-start", className)}>
      <div className="min-w-0 max-w-full whitespace-pre-wrap break-words border-l-[3px] border-[hsl(var(--border))] px-3 py-1 text-left text-sm leading-7 text-[hsl(var(--muted-foreground))] [overflow-wrap:anywhere]">
        {text}
        {looksLikeModelUnavailable ? (
          <div className="mt-1 opacity-80">模型可能未启动，请稍后重试。</div>
        ) : null}
      </div>
    </div>
  )
}
