import { useEffect, useRef, useState } from "react"
import { normalizePluginRefs, type PluginRef } from "@blade-hq/agent-client"
import { useBladeClient } from "../context"
import { getPluginSuggestionItems, pluginRefsForSend } from "../rich-input/lib/plugin-suggestions"
import type { PluginSuggestionItem, PluginSuggestionError } from "../rich-input/extensions/plugin-mention"
import { ChatInput } from "../components/ChatInput"
import type { ComposerProps } from "./customization"
import { useSessionHandle } from "./runtime/session-source"

/**
 * 轻输入（SDK 与 `<blade-chat>` 的默认输入框）：textarea 和通用插件条目选择，不带富文本编辑、`/` 菜单、
 * 语音与模型选择。`AgentSession.attach()` / `insertText()`（页面协作、跟进建议、MCP 应用消息）
 * 都落进这里的文本。
 */
export function LightComposer({
  sessionId,
  onSend,
  onStop,
  isStreaming,
  isStopping,
  queueWhileRunning,
  mergesWithPanelAbove,
  planPanel,
  placeholderText,
  className,
  innerClassName,
  maxWidthClassName,
  initialDraft,
  initialDraftKey,
}: ComposerProps) {
  const session = useSessionHandle(sessionId)
  const client = useBladeClient()
  const [refs, setRefs] = useState<PluginRef[]>([])
  const [items, setItems] = useState<Array<PluginSuggestionItem | PluginSuggestionError>>([])
  const [selectedIndex, setSelectedIndex] = useState(0)
  const restored = useRef<string | null>(null)

  const [value, setValue] = useState(initialDraft ?? "")
  const [draftKey, setDraftKey] = useState(initialDraftKey)
  if (draftKey !== initialDraftKey) {
    setDraftKey(initialDraftKey)
    if (initialDraft) setValue(initialDraft)
  }

  const [dismissed, setDismissed] = useState<string | null>(null)
  const match = value.match(/(?:^|\s)@([^@\s]*)$/)
  const query = match && value !== dismissed ? match[1] : null
  const candidates = items.filter((item): item is PluginSuggestionItem => item.kind === "plugin")
  useEffect(() => {
    setItems([])
    setSelectedIndex(0)
    if (query === null) return
    let current = true
    const timer = setTimeout(() => {
      void getPluginSuggestionItems(client, sessionId, query).then((result) => { if (current) setItems(result) })
    }, 150)
    return () => { current = false; clearTimeout(timer) }
  }, [client, client.token, sessionId, query])
  useEffect(() => {
    setRefs([])
    if (!session) return
    const restore = () => {
      if (restored.current === sessionId) return
      const latest = [...session.getState().turns].reverse().find((turn) => turn.role === "user")
      if (!latest || latest.turn_id.startsWith("local-user-")) return
      restored.current = sessionId ?? null
      setRefs(normalizePluginRefs(latest.refs))
    }
    restore()
    return session.subscribe(restore)
  }, [session, sessionId])
  const select = (item: PluginSuggestionItem) => {
    const next = normalizePluginRefs([...refs, item])
    if (next.length > 20) return
    setRefs(next)
    setValue((prev) => prev.replace(/@[^@\s]*$/, `@${item.label} `))
    setItems([])
  }

  // 与会话双向同步：页面把业务数据（如地图选中的点位）塞进输入框，随下一条消息发给智能体
  useEffect(() => {
    if (!session) return
    const offAttach = session.on("attachRequested", ({ label, content }) => {
      setValue((prev) => `${prev ? `${prev}\n\n` : ""}[${label}]\n${content}`)
    })
    const offInsert = session.on("insertTextRequested", ({ text }) => {
      // 另起一段的插入（跟进建议）在空输入框里不留前导空行
      setValue((prev) => (prev ? prev + text : text.replace(/^\n+/, "")))
    })
    return () => {
      offAttach()
      offInsert()
    }
  }, [session])

  return (
    <>
      {planPanel ? <div className={maxWidthClassName ? `mx-auto w-full ${maxWidthClassName}` : undefined}>{planPanel}</div> : null}
      {refs.length ? <div aria-label="选择的插件条目" className="flex flex-wrap gap-2 px-3 pt-2">{refs.map((ref) => <span key={JSON.stringify([ref.plugin, ref.server, ref.id])} className="rounded bg-[hsl(var(--muted))] px-2 py-1 text-xs">{ref.label}<button type="button" aria-label={`移除${ref.label}`} onClick={() => setRefs((prev) => prev.filter((item) => item !== ref))}> ×</button></span>)}</div> : null}
      {query !== null && items.length ? <fieldset aria-label="插件条目候选" className="m-0 min-w-0 border-0 px-3 py-2">{items.map((item, index) => item.kind === "plugin" ? <button type="button" aria-pressed={candidates[selectedIndex] === item} key={JSON.stringify([item.plugin, item.server, item.id])} onMouseDown={(event) => event.preventDefault()} onClick={() => select(item)} className={`flex w-full items-center gap-2 rounded px-2 py-1 text-sm hover:bg-[hsl(var(--muted))] ${candidates[selectedIndex] === item ? "bg-[hsl(var(--muted))]" : ""}`}>{item.icon ? <img src={item.icon} alt="" width={16} height={16} /> : null}{item.label}<span className="ml-auto text-xs text-[hsl(var(--muted-foreground))]">{item.display_name}</span></button> : <div key={index} className="text-xs">{item.message}</div>)}</fieldset> : null}
      <ChatInput
        value={value}
        onValueChange={setValue}
        onSend={(text) => onSend(text || refs.map((ref) => `@${ref.label}`).join(" "), { refs: pluginRefsForSend(refs, session?.getState().turns) })}
        hasAttachments={refs.length > 0}
        onKeyDown={(event) => {
          if (query === null || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          if (event.key === "Escape") { event.preventDefault(); setDismissed(value) }
          if (!candidates.length) return
          if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setSelectedIndex((prev) => (prev + (event.key === "ArrowDown" ? 1 : candidates.length - 1)) % candidates.length) }
          if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); select(candidates[selectedIndex]!) }
        }}
        onStop={() => void onStop()}
        isStreaming={isStreaming}
        isStopping={isStopping}
        queueWhileRunning={queueWhileRunning}
        mergesWithPanelAbove={mergesWithPanelAbove}
        placeholder={placeholderText}
        className={className}
        innerClassName={innerClassName}
        queueKey={sessionId}
      />
    </>
  )
}
