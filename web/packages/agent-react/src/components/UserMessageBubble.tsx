import type { ChatMessage } from "@blade-hq/agent-client"
import {
  chatErrorForDisplay,
  getFileParts,
  getImageParts,
  getTextContent,
} from "@blade-hq/agent-client"
import { FileText, Loader2 } from "lucide-react"
import { cn } from "../lib/utils"
import { parseWhatIfPrompt } from "../lib/whatif-prompt"
import { MarkdownContent } from "./MarkdownContent"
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

const isSending = (message: ChatMessage) => message.status === "streaming"

/** 用户消息气泡：文本、canonical 引用消息与图片/文件附件。 */
export function UserMessageBubble({ message, className }: UserMessageProps) {
  const text = getTextContent(message.content).trim()
  const fileParts = getFileParts(message.content)
  const imageParts = getImageParts(message.content)
  const whatifParsed =
    text && imageParts.length === 0 && fileParts.length === 0 ? parseWhatIfPrompt(text) : null

  if (whatifParsed) {
    return (
      <div className={cn("blade-chat-user-row flex justify-end", className)}>
        <div className="blade-chat-user-col flex max-w-[72%] flex-col items-end gap-3">
          <WhatIfUserBubble parsed={whatifParsed} />
        </div>
      </div>
    )
  }

  return (
    <div className={cn("blade-chat-user-row flex justify-end", className)}>
      <div className="blade-chat-user-col flex max-w-[72%] flex-col items-end gap-3">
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
        {fileParts.length > 0 && (
          <div className="flex flex-col items-end gap-1.5">
            {fileParts.map((part) => (
              <div
                key={`${part.name}-${part.data.length}`}
                className="flex items-center gap-1.5 rounded-lg border border-[hsl(var(--user-msg-border))] bg-[hsl(var(--muted)/0.3)] px-2.5 py-1.5 text-xs text-[hsl(var(--muted-foreground))]"
              >
                <FileText size={12} className="shrink-0" />
                <span className="max-w-56 truncate" title={part.name}>
                  {part.name}
                </span>
              </div>
            ))}
          </div>
        )}
        {text && (
          <div className="blade-chat-user-bubble max-w-full rounded-[20px] rounded-br-[6px] border border-[hsl(var(--user-msg-border))] bg-[hsl(var(--user-msg-bg))] px-[18px] py-[13px] text-sm leading-[1.65] text-[hsl(var(--user-msg-fg))]">
            <MarkdownContent className="blade-chat-prose">{text}</MarkdownContent>
          </div>
        )}
        {text && isSending(message) && (
          <div className="flex items-center gap-1 pr-1 text-[11px] font-medium text-[hsl(var(--muted-foreground))/0.85]">
            <Loader2 size={11} className="animate-spin" aria-hidden="true" />
            <span>发送中</span>
          </div>
        )}
      </div>
    </div>
  )
}

/** 错误消息：居中红色提示条。 */
export function ErrorMessageBlock({
  message,
  className,
}: {
  message: ErrorChatMessage
  className?: string
}) {
  const text = chatErrorForDisplay(getTextContent(message.content))
  return (
    <div className={cn("blade-chat-error-row flex min-w-0 justify-start", className)}>
      {/* 与内置 Web 的 ErrorMessageBlock 保持一致：消息流里的错误不用红色。 */}
      <div className="blade-chat-error-block min-w-0 max-w-full whitespace-pre-wrap break-words border-l-[3px] border-[hsl(var(--border))] px-3 py-1 text-left text-sm leading-7 text-[hsl(var(--muted-foreground))] [overflow-wrap:anywhere]">
        {text}
      </div>
    </div>
  )
}
