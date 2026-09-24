import { sessionsApi } from "@/agent"
import { SessionDetail } from "@/agent/components/session"
import { Popover, PopoverAnchor, PopoverContent } from "@blade-hq/ui/composites/popover"
import { useQuery } from "@tanstack/react-query"
import { useMemo, useRef } from "react"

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
  const contentRef = useRef<HTMLDivElement>(null)

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["checkpoints", sessionId],
    queryFn: ({ signal }) => sessionsApi.getSessionCheckpoints(sessionId, { signal }),
  })

  const hasHistory = (data?.nodes.length ?? 0) > 0

  // 有输入框位置时贴在输入框上方、左对齐，宽度不小于 320；没有时以视口水平居中、
  // 底边距视口底部 22% 的点为锚。
  const anchorRef = useMemo(() => {
    const rect = anchorRect ?? new DOMRect(window.innerWidth / 2, window.innerHeight * 0.78, 0, 0)
    return { current: { getBoundingClientRect: () => rect } }
  }, [anchorRect])
  const width = anchorRect ? Math.max(anchorRect.width, 320) : 340

  return (
    <Popover
      open
      modal
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <PopoverAnchor virtualRef={anchorRef} />
      <PopoverContent
        ref={contentRef}
        side="top"
        align={anchorRect ? "start" : "center"}
        sideOffset={anchorRect ? 8 : 0}
        style={{ width }}
        onOpenAutoFocus={(event) => {
          // 与原来一致：打开时聚焦弹层本身，不把焦点落到第一个节点上。
          event.preventDefault()
          contentRef.current?.focus()
        }}
        className="block overflow-hidden rounded-xl border border-border bg-popover p-0 text-base text-foreground shadow-2xl ring-0 outline-none"
      >
        <div className="border-b border-border px-4 py-2.5">
          <div className="text-sm font-medium text-foreground">回到之前的某一步</div>
          <div className="text-[11px] text-muted-foreground">
            每个圆点是你发过的一条消息，鼠标停上去可以看内容
          </div>
        </div>

        <div className="px-4 py-3">
          {isLoading ? (
            <div className="py-4 text-center text-xs text-muted-foreground">
              正在读取历史…
            </div>
          ) : isError ? (
            <div className="py-4 text-center text-xs text-muted-foreground">
              读取历史失败
              <button
                type="button"
                className="ml-2 text-primary underline"
                onClick={() => void refetch()}
              >
                重试
              </button>
            </div>
          ) : hasHistory ? (
            <SessionDetail sessionId={sessionId} onCheckout={onClose} />
          ) : (
            <div className="py-4 text-center text-xs text-muted-foreground">
              还没有可以回到的记录
              <div className="mt-1 opacity-70">多聊几句后，这里会出现可以回去的节点</div>
            </div>
          )}
        </div>

        <div className="border-t border-border px-4 py-1.5 text-[10px] text-muted-foreground">
          切换或回溯只会修改对话记录，不会修改、删除或恢复工作目录中的文件。
          回到某一步后，那条消息会回到输入框；虚线圆点可以切换分支。
        </div>
      </PopoverContent>
    </Popover>
  )
}
