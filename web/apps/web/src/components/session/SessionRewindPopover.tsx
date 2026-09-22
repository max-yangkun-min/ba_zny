import { sessionsApi } from "@/agent"
import { SessionDetail } from "@/agent/components/session"
import { useQuery } from "@tanstack/react-query"
import { type CSSProperties, useEffect, useRef } from "react"
import { createPortal } from "react-dom"

interface SessionRewindPopoverProps {
  sessionId: string
  /** Composer rect from the composer menu / double-Esc gesture; null centers the popover. */
  anchorRect: DOMRect | null
  onClose: () => void
}

/**
 * 会话历史回溯入口：列出可回到的节点（分叉时多条线），点一下就把对话倒回那一步。
 * 用同一个 ["checkpoints", sessionId] 查询键，和内部的 SessionDetail 共用缓存，
 * 只是为了在没有历史时给出空状态文案。
 */
export function SessionRewindPopover({ sessionId, anchorRect, onClose }: SessionRewindPopoverProps) {
  const containerRef = useRef<HTMLDivElement>(null)

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["checkpoints", sessionId],
    queryFn: ({ signal }) => sessionsApi.getSessionCheckpoints(sessionId, { signal }),
  })

  useEffect(() => {
    containerRef.current?.focus()
  }, [])

  const hasHistory = (data?.nodes.length ?? 0) > 0

  const style: CSSProperties = anchorRect
    ? {
        position: "fixed",
        left: anchorRect.left,
        width: Math.max(anchorRect.width, 320),
        bottom: window.innerHeight - anchorRect.top + 8,
        zIndex: 50,
      }
    : {
        position: "fixed",
        left: "50%",
        bottom: "22%",
        transform: "translateX(-50%)",
        width: 340,
        zIndex: 50,
      }

  return createPortal(
    <>
      <button
        type="button"
        aria-label="关闭"
        tabIndex={-1}
        className="fixed inset-0 z-40 cursor-default"
        onClick={onClose}
      />
      <div
        ref={containerRef}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault()
            onClose()
          }
        }}
        style={style}
        className="overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] shadow-2xl outline-none"
      >
        <div className="border-b border-[hsl(var(--border))] px-4 py-2.5">
          <div className="text-sm font-medium text-[hsl(var(--foreground))]">回到之前的某一步</div>
          <div className="text-[11px] text-[hsl(var(--muted-foreground))]">
            每个圆点是你发过的一条消息，鼠标停上去可以看内容
          </div>
        </div>

        <div className="px-4 py-3">
          {isLoading ? (
            <div className="py-4 text-center text-xs text-[hsl(var(--muted-foreground))]">
              正在读取历史…
            </div>
          ) : isError ? (
            <div className="py-4 text-center text-xs text-[hsl(var(--muted-foreground))]">
              读取历史失败
              <button
                type="button"
                className="ml-2 text-[hsl(var(--primary))] underline"
                onClick={() => void refetch()}
              >
                重试
              </button>
            </div>
          ) : hasHistory ? (
            <SessionDetail sessionId={sessionId} onCheckout={onClose} />
          ) : (
            <div className="py-4 text-center text-xs text-[hsl(var(--muted-foreground))]">
              还没有可以回到的记录
              <div className="mt-1 opacity-70">多聊几句后，这里会出现可以回去的节点</div>
            </div>
          )}
        </div>

        <div className="border-t border-[hsl(var(--border))] px-4 py-1.5 text-[10px] text-[hsl(var(--muted-foreground))]">
          切换或回溯只会修改对话记录，不会修改、删除或恢复工作目录中的文件。
          回到某一步后，那条消息会回到输入框；虚线圆点可以切换分支。
        </div>
      </div>
    </>,
    document.body,
  )
}
