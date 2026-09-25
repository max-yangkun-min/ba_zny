import { chatErrorForDisplay } from "@blade-hq/agent-client/internal"
import { CircleAlert } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { ChatCustomizationProvider, type ChatPresentationProps } from "../chat/customization"
import { MessageList } from "../chat/MessageList"
import { useLlmChat, type LlmChatOptions } from "../hooks/use-llm-chat"
import { cn } from "../lib/utils"
import { ChatInput } from "./ChatInput"
import {
  LlmAdvancedSettingsBar,
  readOverride,
  writeOverride,
  type LlmAdvancedSettings,
  type LlmOverride,
} from "./LlmAdvancedSettings"

/** 纯 LLM 模式的操作句柄，对应智能体模式的 session.insertText() / send()。 */
export interface LlmChatHandle {
  /** 把文本放进输入框交给用户确认，不直接发出去。 */
  insertText: (text: string) => void
  send: (text: string) => Promise<boolean>
  /** 清空这段对话。 */
  reset: () => void
}

export interface LlmChatProps extends LlmChatOptions, ChatPresentationProps {
  /** 拿到操作句柄：业务界面把选中的数据塞进输入框，或直接发一句。 */
  onReady?: (handle: LlmChatHandle) => void
  /**
   * 打开输入框上方的「高级设置」，让用户自己改模型服务地址（默认还能改模型名）。
   * 不传就一个节点都不渲染。传 `true` 用默认配置，或用对象细调。
   */
  advanced?: boolean | LlmAdvancedSettings
  /** 用户改了覆盖值时回调，方便宿主自己也记一份。 */
  onOverrideChange?: (override: LlmOverride) => void
}

/**
 * 纯 LLM 模式的聊天界面：不建会话、不连实时通道、也不要求登录 Blade，
 * 只按 **OpenAI Chat Completions** 标准协议跟模型服务一问一答。
 *
 * 默认形态是把 `baseURL` 指向自己后端的透传路径，由后端补密钥再转发，浏览器不持有密钥。
 */
export function LlmChat({
  classNames,
  renderers,
  slots,
  placeholder,
  theme,
  onReady,
  advanced,
  onOverrideChange,
  ...options
}: LlmChatProps) {
  // 用户在高级设置里填的值盖住调用方传进来的默认值；本轮请求用哪套由这里决定
  const [override, setOverride] = useState<LlmOverride>(() => readOverride(advanced, options.baseURL))
  // 每次渲染新建对象也没关系：useLlmChat 每轮都把配置写进 ref，send 用的是调用那一刻的值
  const effective = { ...options, ...override }
  const { messages, isStreaming, error, send, stop, reset } = useLlmChat(effective)
  const [inputText, setInputText] = useState("")
  const [stopRequested, setStopRequested] = useState(false)
  const [isRevealing, setIsRevealing] = useState(false)
  // 服务端已经说完了，但打字机式显示节流还没把已到达的内容播完时，输入框
  // 也要继续保持"运行中"——只用于按钮展示，不影响下面 onSend 的发送判断
  // （发送判断只关心是不是真的还在生成，不该被单纯的显示动画卡住）。
  const isStreamingDisplay = isStreaming || isRevealing

  // 句柄引用要稳定：随渲染换新对象的话，宿主放进 useEffect 依赖里会连环重跑
  const handle = useMemo<LlmChatHandle>(
    () => ({
      insertText: (text) => setInputText((prev) => (prev ? `${prev}\n${text}` : text)),
      send,
      reset,
    }),
    [send, reset],
  )
  useEffect(() => {
    onReady?.(handle)
  }, [handle, onReady])

  const customization = useMemo(() => ({ classNames, renderers }), [classNames, renderers])

  return (
    <ChatCustomizationProvider value={customization}>
      <div
        data-theme={theme}
        part="root"
        className={cn("blade-chat flex min-h-0 flex-1 flex-col overflow-hidden", classNames?.root)}
      >
        {error ? (
          <div
            part="error-bar"
            className="blade-chat-error-bar flex items-start gap-2 border-b border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] px-4 py-3 text-sm text-[hsl(var(--swf-danger))]"
          >
            <CircleAlert size={16} className="mt-0.5 shrink-0" />
            <span className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
              {chatErrorForDisplay(error)}
            </span>
          </div>
        ) : null}
        {slots?.header}
        {/* 没有会话：消息直接给列表，生成状态由这里给 */}
        <MessageList
          sessionId=""
          messages={messages}
          isStreaming={isStreaming}
          customization={customization}
          emptyState={slots?.emptyState}
          isStopping={stopRequested && isStreamingDisplay}
          onRevealingChange={setIsRevealing}
        />
        {advanced ? (
          <LlmAdvancedSettingsBar
            settings={advanced}
            defaults={{ baseURL: options.baseURL, model: options.model }}
            override={override}
            onChange={(next) => {
              setOverride(next)
              writeOverride(advanced, options.baseURL, next)
              onOverrideChange?.(next)
            }}
          />
        ) : null}
        <ChatInput
          value={inputText}
          onValueChange={setInputText}
          onSend={async (text) => {
            setStopRequested(false)
            if (!text.trim() || isStreaming) return false
            // 只等"这条已经收下"，不等整段流跑完：等下去的话输入框在整个生成期间都清不掉，
            // 用户中途敲的下一句还会被清掉。失败通过出错条反馈，不靠输入框。
            void send(text)
            return true
          }}
          onStop={() => {
            setStopRequested(true)
            stop()
          }}
          isStreaming={isStreamingDisplay}
          isStopping={stopRequested && isStreamingDisplay}
          placeholder={placeholder}
          className={classNames?.chatInputRoot}
          innerClassName={classNames?.chatInputInner}
        />
        {slots?.footer}
      </div>
    </ChatCustomizationProvider>
  )
}
