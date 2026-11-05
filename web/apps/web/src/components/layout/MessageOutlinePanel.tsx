import {
  FinalArtifactCards,
  useSessionHandle,
  useSessionState,
  useTurnLocateStatus,
  useTurnNavigation,
  turnLocateChannel,
  type TurnNavItem,
} from "@blade-hq/agent-react/internal"
import { ChevronDown, ListTree, Loader2 } from "lucide-react"
import { useMemo, useState } from "react"
import { cn } from "@/lib/utils"

/** 目录刷新信号：最后一条 root 用户发言的 entry id（与消息列表 turn 导航同一判据）。 */
function latestUserSpeechEntryId(messages: { loop_name?: string; role: string; entry_id?: string | null }[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if ((message.loop_name ?? "root") !== "root") continue
    if (message.role === "user") return message.entry_id ?? null
  }
  return null
}

/**
 * 消息脉络：右侧面板按「本轮小结」聚合的会话目录卡片。
 *
 * 服务端把会话切成若干段：每段从上一个有小结的回合之后开始，到下一个带小结的
 * 回合结束；没小结的轮并入它后面那个小结的段，会话末尾还没等到小结的尾巴单独成段。
 * 每张卡片显示这一段的小结（没有小结时显示「本轮没有小结」）和交付产物；默认收起，
 * 展开后列出段内每一次用户发送的对话，点它能定位到那一轮。
 *
 * 定位不在这里做，而是通过 `turnLocateChannel` 发信令，由消息列表里那一份完整的
 * `useTurnNavigation` 执行——定位窗口外的历史发言需要消息列表内部的虚拟列表状态，
 * 脉络面板拿不到。
 */
export function MessageOutlinePanel({
  sessionId,
  onLocate,
}: {
  sessionId: string
  /** 点击条目后的额外动作。紧凑布局用它收起右栏，让聊天区回到可见状态。 */
  onLocate?: () => void
}) {
  const session = useSessionHandle(sessionId)
  const messages = useSessionState(sessionId, (state) => state.messages)
  const timelineRevision = useSessionState(sessionId, (state) => state.timelineRevision)
  // 跑完一轮只会补上 post_chat_followup，用户发言和 timelineRevision 都不变，
  // 只看后者的话常驻面板永远停在上一次目录：最后一段一直「本轮没有小结」、也不出
  // 产物。historyRevision 在运行结束提交历史窗口时递增，正好覆盖这个时机。
  const historyRevision = useSessionState(sessionId, (state) => state.historyRevision)

  const reloadKey = useMemo(() => {
    // 末尾这条消息的 entry_id/数量变了也说明有新的轮次落地（followup 可能比对账
    // 稍晚写回），一并作为重拉信号，避免尾巴一直缺小结。
    const tail = messages.at(-1)?.entry_id ?? ""
    return `${latestUserSpeechEntryId(messages) ?? ""}#${messages.length}#${tail}#${historyRevision}`
  }, [messages, historyRevision])

  // 这份实例只用来读目录（loadTurnIndex 及其刷新时序）；定位由消息列表执行，
  // 所以它自己的 loading/error 永远是空的，进度改读 turnLocateChannel 的回传。
  const { items } = useTurnNavigation({
    sessionId,
    reloadKey,
    rewriteKey: timelineRevision,
    loadTurnIndex: session ? () => session.loadTurnIndex() : undefined,
    // 定位由消息列表执行，这里只消费目录；这两个回调传 no-op 即可（不会被调用）。
    locateEntry: () => Promise.resolve(false),
    getLoadedEntryElement: () => null,
  })

  const locateStatus = useTurnLocateStatus(sessionId)

  // 点击高亮由面板自身维护：定位实际发生在 MessageList，无法回传它的 activeEntryId。
  // 会话切换时由调用方以 key={sessionId} 重挂载本组件来清空。
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null)
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set())

  const select = (entryId: string) => {
    setSelectedEntryId(entryId)
    turnLocateChannel.request(sessionId, entryId)
    onLocate?.()
  }

  const toggleExpanded = (id: string) => {
    setExpandedIds((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  if (items.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-border bg-card text-muted-foreground">
          <ListTree size={18} />
        </div>
        <p className="text-sm font-medium text-foreground">暂无消息脉络</p>
        <p className="text-xs leading-5 text-muted-foreground">
          会话里还没有可导航的发言。
        </p>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-muted-foreground">
        <ListTree size={14} aria-hidden="true" />
        消息脉络
        <span className="ml-auto tabular-nums">{items.length} 段</span>
      </div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2 pb-3">
        {locateStatus?.state === "failed" ? (
          <div role="alert" className="mx-1 flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1">没能定位到这条发言，请重试。</span>
            <button
              type="button"
              className="shrink-0 text-primary underline"
              onClick={() => select(locateStatus.entryId)}
            >
              重试
            </button>
          </div>
        ) : null}
        {items.map((item, index) => (
          <OutlineCard
            key={item.id}
            sessionId={sessionId}
            item={item}
            index={index}
            expanded={expandedIds.has(item.id)}
            selectedEntryId={selectedEntryId}
            isLocating={locateStatus?.state === "pending"}
            onToggle={() => toggleExpanded(item.id)}
            onSelect={select}
          />
        ))}
      </div>
    </div>
  )
}

function OutlineCard({
  sessionId,
  item,
  index,
  expanded,
  selectedEntryId,
  isLocating,
  onToggle,
  onSelect,
}: {
  sessionId: string
  item: TurnNavItem
  index: number
  expanded: boolean
  selectedEntryId: string | null
  isLocating: boolean
  onToggle: () => void
  onSelect: (entryId: string) => void
}) {
  const recaption = item.recaption?.trim() || ""
  // AskUserQuestion 的应答在消息列表里嵌在助手的提问卡片里、没有独立一行，
  // 点它定位不到，所以展开列表里不列。
  const entries = (item.entries ?? []).filter((entry) => !entry.answer)
  const artifacts = item.artifacts ?? []
  const expandable = entries.length > 0
  const isActive = item.id === selectedEntryId
  // 只有正在定位的那张卡显示转圈：状态是会话级的，靠 selectedEntryId 对齐。
  const isLoading = isLocating && isActive

  return (
    <div
      className={cn(
        "rounded-xl border bg-card px-3 py-2.5 transition-colors",
        isActive ? "border-[hsl(var(--ring))]" : "border-border",
      )}
    >
      <div className="flex items-start gap-1.5">
        <span className="mt-0.5 w-4 shrink-0 tabular-nums text-[10px] leading-none text-muted-foreground">
          {index + 1}
        </span>
        <button
          type="button"
          onClick={() => onSelect(item.id)}
          className="min-w-0 flex-1 text-left"
        >
          <p
            className={cn(
              "text-[13px] leading-5",
              recaption ? "text-foreground" : "italic text-muted-foreground",
            )}
          >
            {recaption || "本轮没有小结"}
          </p>
          {/* 没有小结时，多张卡会显示同一句「本轮没有小结」，靠段起点的用户发言
              把这一段区分开（有小结时不显示，不让它抢小结的位置）。 */}
          {!recaption && item.title.trim() ? (
            <p className="mt-0.5 truncate text-[11px] leading-4 text-muted-foreground/80">
              {item.title.trim()}
            </p>
          ) : null}
        </button>
        {isLoading ? (
          <Loader2 size={13} className="mt-0.5 shrink-0 animate-spin text-muted-foreground" />
        ) : null}
      </div>

      {artifacts.length > 0 ? (
        <div className="mt-1.5 pl-[22px]">
          {/* 与对话流里「本轮小结」卡片的产物完全同款：自带预览与下载。 */}
          <FinalArtifactCards
            artifacts={artifacts}
            sessionId={sessionId}
            assistantEntryId=""
          />
        </div>
      ) : null}

      {expandable ? (
        <div className="mt-1.5 pl-[22px]">
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={expanded}
            className="flex items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
          >
            <ChevronDown
              size={12}
              className={cn("transition-transform", expanded ? "" : "-rotate-90")}
            />
            {expanded ? "收起" : `${entries.length} 条对话`}
          </button>
          {expanded ? (
            <div className="mt-1 flex flex-col border-l border-border/70 pl-2">
              {entries.map((entry) => {
                const entryActive = entry.id === selectedEntryId
                return (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => onSelect(entry.id)}
                    aria-current={entryActive ? "true" : undefined}
                    className={cn(
                      "flex items-start gap-1.5 rounded px-1.5 py-1 text-left text-[12px] leading-5 transition-colors",
                      entryActive
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">{entry.title || "（无文字输入）"}</span>
                  </button>
                )
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
