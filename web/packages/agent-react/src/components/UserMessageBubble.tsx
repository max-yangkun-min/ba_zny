import { MessageImage } from "./MessageImage"
import type { ChatMessage } from "@blade-hq/agent-client"
import {
  chatErrorForDisplay,
  getFileParts,
  getImageParts,
  getTextContent,
} from "@blade-hq/agent-client"
import { FileText, Loader2 } from "lucide-react"
import { cn } from "../lib/utils"
import type { ChatViewClassNames, ChatViewRenderers } from "./ChatSurface"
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
  /** 各可见区块的 className 落点；键与元素上的 `blade-chat-*` 锚点一一对应。 */
  classNames?: ChatViewClassNames
  /** 区块级渲染器；userMessage 只替换气泡本身，行与附件仍由 SDK 渲染。 */
  renderers?: ChatViewRenderers
}

const isSending = (message: ChatMessage) => message.status === "streaming"

/** 用户消息气泡：文本、canonical 引用消息与图片/文件附件。 */
export function UserMessageBubble({ message, classNames, renderers }: UserMessageProps) {
  const text = getTextContent(message.content).trim()
  const fileParts = getFileParts(message.content)
  const imageParts = getImageParts(message.content)
  const whatifParsed =
    text && imageParts.length === 0 && fileParts.length === 0 ? parseWhatIfPrompt(text) : null
  const customBubble = renderers?.userMessage?.({ message })

  if (whatifParsed) {
    return (
      <div part="user-row" className={cn("blade-chat-user-row flex justify-end", classNames?.userMessage)}>
        <div className="blade-chat-user-col flex max-w-[72%] flex-col items-end gap-3">
          {/* canonical 引用消息是另一种气泡外观，但同样是"用户消息气泡"：锚点、part
              与槽位都保持一致，接入方按一层定制就能覆盖两种变体。
              自定义气泡和普通消息一样直接替掉气泡本身，不再套 SDK 的壳——否则同一份
              自定义内容会因为"这条消息是不是 canonical"而多出默认边框和 part。 */}
          {customBubble ?? (
            <div
              part="user-bubble"
              className={cn("blade-chat-user-bubble", classNames?.userBubble)}
            >
              <WhatIfUserBubble parsed={whatifParsed} />
            </div>
          )}
        </div>
      </div>
    )
  }

  return (
    <div part="user-row" className={cn("blade-chat-user-row flex justify-end", classNames?.userMessage)}>
      <div className="blade-chat-user-col flex max-w-[72%] flex-col items-end gap-3">
        {imageParts.length > 0 && (
          <div className="grid gap-2">
            {imageParts.map((part) => (
              <MessageImage
                key={part.image_url.url}
                src={part.image_url.url}
                width={part.image_url.width}
                height={part.image_url.height}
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
                part="file-card"
                className={cn(
                  "blade-chat-file-card flex items-center gap-1.5 rounded-lg border border-[hsl(var(--user-msg-border))] bg-[hsl(var(--muted)/0.3)] px-2.5 py-1.5 text-xs text-[hsl(var(--muted-foreground))]",
                  classNames?.fileCard,
                )}
              >
                <FileText size={12} className="blade-chat-file-card-icon shrink-0" />
                <span className="blade-chat-file-card-name max-w-56 truncate" title={part.name}>
                  {part.name}
                </span>
              </div>
            ))}
          </div>
        )}
        {text && (
          customBubble ?? (
            <div
              part="user-bubble"
              className={cn(
                "blade-chat-user-bubble max-w-full rounded-[20px] rounded-br-[6px] border border-[hsl(var(--user-msg-border))] bg-[hsl(var(--user-msg-bg))] px-[18px] py-[13px] text-sm leading-[1.65] text-[hsl(var(--user-msg-fg))]",
                classNames?.userBubble,
              )}
            >
              <MarkdownContent className="blade-chat-prose">{text}</MarkdownContent>
            </div>
          )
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
    <div part="error-row" className={cn("blade-chat-error-row flex min-w-0 justify-start", className)}>
      {/* 与内置 Web 的 ErrorMessageBlock 保持一致：消息流里的错误不用红色。 */}
      <div className="blade-chat-error-block min-w-0 max-w-full whitespace-pre-wrap break-words border-l-[3px] border-[hsl(var(--border))] px-3 py-1 text-left text-sm leading-7 text-[hsl(var(--muted-foreground))] [overflow-wrap:anywhere]">
        {text}
      </div>
    </div>
  )
}
