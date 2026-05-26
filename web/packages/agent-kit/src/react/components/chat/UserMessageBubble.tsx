import { useState } from "react"
import { getAuthedUrl } from "../../api/client"
import { extractTextAttachments, getFileParts, getImageParts, getTextContent } from "../../lib/chat"
import { dispatchPreview, isImageFilename } from "../../lib/preview-dispatch"
import { parseWhatIfPrompt } from "../../lib/whatif-prompt"
import type { ChatMessage } from "../../schemas/message"
import { useSessionStore } from "../../stores/session-store"
import { cn } from "../../lib/utils"
import { MarkdownContent } from "../markdown/MarkdownContent"
import { AttachmentPreviewDialog } from "./AttachmentPreviewDialog"
import { ImageLightbox } from "./ImageLightbox"
import { MessageContextPills } from "./MessageContextPills"
import { MessageFileAttachmentList } from "./MessageFileAttachmentList"
import { MessageActions } from "./MessageActions"
import { TextAttachmentPills } from "./TextAttachmentPills"
import { WhatIfUserBubble } from "./WhatIfUserBubble"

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

/**
 * 把内联图片判定统一到 preview-dispatch 的 IMAGE_EXTS（R6 / PR7 fix）：
 * 避免"规则 A 判定非图片 → 落到 pill → 规则 B 判定是图片 → handleTextAttachmentPreview
 * 早返回"的死胡同，让 svg/heic/apng/avif 这类扩展名也有明确的预览入口。
 * name 先于 uploadedPath：服务端重命名后的路径可能丢掉扩展名，而用户上传时的
 * 原文件名是权威源。
 */
function isImageTextAttachment(name: string, uploadedPath?: string): boolean {
  return isImageFilename(name) || isImageFilename(uploadedPath ?? "")
}

function buildSessionFileUrl(sessionId: string, filePath: string): string {
  return getAuthedUrl(
    `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(filePath)}`,
  )
}

export function UserMessageBubble({ message, className }: UserMessageProps) {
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

  // what-if 重跑 prompt：压成小徽章 + 步骤跳转 chip + 用户真正输入气泡。
  // 只有在没有附件/图片时走这条快路——有附件说明是混合消息，保留完整渲染。
  const whatifParsed =
    trimmedClean &&
    imageParts.length === 0 &&
    fileParts.length === 0 &&
    textAttachments.length === 0
      ? parseWhatIfPrompt(cleanText)
      : null
  if (whatifParsed) {
    return (
      <div className="flex justify-end">
        <div className="group flex max-w-[72%] flex-col items-end gap-2">
          <WhatIfUserBubble parsed={whatifParsed} />
          {whatifParsed.userText && (
            <MessageActions
              content={whatifParsed.userText}
              className="opacity-0 transition-opacity group-hover:opacity-100"
            />
          )}
        </div>
      </div>
    )
  }
  // uploadedPath 缺失兜底：历史消息里有些用户上传的附件没有回写 path
  // （早期上传链路 bug），但文件实际上已经落到 session workspace 根目录，
  // 用文件名当路径即可。图片判定靠文件名扩展名，比扫 uploadedPath 更稳。
  const imageTextAttachments = activeSessionId
    ? textAttachments
        .flatMap((attachment) => {
          if (!isImageTextAttachment(attachment.name, attachment.uploadedPath)) {
            return []
          }
          const pathForUrl = attachment.uploadedPath ?? attachment.name
          return [
            {
              ...attachment,
              url: buildSessionFileUrl(activeSessionId, pathForUrl),
            },
          ]
        })
    : []
  const nonImageTextAttachments = textAttachments.filter(
    (attachment) => !isImageTextAttachment(attachment.name, attachment.uploadedPath),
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
    if (!activeSessionId) return
    // uploadedPath 缺失兜底：历史会话里 [附件: xxx] 行没有附带"已上传到工作区路径"
    // 后缀时，前端的 extractTextAttachments 拿不到 uploadedPath。但文件实际落在
    // session workspace 根目录，用原文件名当路径即可。和图片附件的兜底策略保持一致。
    const pathForUrl = attachment.uploadedPath ?? attachment.name
    const url = buildSessionFileUrl(activeSessionId, pathForUrl)
    const kind = dispatchPreview(attachment.name, url).kind
    // 图片附件正常情况下已经被 isImageTextAttachment 过滤到 imageTextAttachments，
    // 走 inline lightbox；但如果规则将来再次分叉或边缘情况，兜底也把它塞给
    // ImageLightbox（single-image 模式）而不是静默无反应。
    if (kind === "image") {
      const existingIdx = lightboxImages.findIndex((img) => img.src === url)
      if (existingIdx >= 0) {
        setLightboxIndex(existingIdx)
      } else {
        // 动态追加一条 image 到 lightbox（临时）：由于 lightboxImages 是每次
        // render 重新计算的派生值，这里写 state 不合适——改成把 attachment 的
        // 信息落到 preview state 以 "default" mode 显示，让用户至少能下载。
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
    <div className={cn("flex justify-end", className)}>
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
            content={trimmedClean}
            className="opacity-0 transition-opacity group-hover:opacity-100"
          />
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
  const text = getTextContent(message.content)
  const looksLikeModelUnavailable = /no source matches this model|404/i.test(text)
  return (
    <div className={cn("flex justify-center", className)}>
      <div className="max-w-[85%] border-l-[3px] border-[hsl(var(--destructive))] px-4 py-1 text-sm leading-7 text-[hsl(var(--destructive))]">
        {text}
        {looksLikeModelUnavailable ? (
          <div className="mt-1 opacity-80">模型可能未启动，请稍后重试。</div>
        ) : null}
      </div>
    </div>
  )
}
