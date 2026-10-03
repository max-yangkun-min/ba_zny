import { SessionBranchPicker } from "@blade-hq/agent-react/internal"
import * as sessionsApi from "../../api/sessions"
import { reloadSessionHistory } from "../../runtime/session-actions"
import { useSessionState } from "../../runtime/use-agent-session"
import { useSessionStore } from "../../stores/session-store"
import * as Tooltip from "@radix-ui/react-tooltip"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { HelpCircle } from "lucide-react"
import { useEffect, useRef } from "react"
import { toast } from "sonner"

export function SessionDetailTrigger({
  onClick,
  showReplayDot = false,
}: {
  onClick: () => void
  showReplayDot?: boolean
}) {
  return (
    <div className="flex items-center gap-1.5">
      <button
        type="button"
        onClick={onClick}
        className="flex items-center gap-1.5 text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase transition-colors hover:text-[hsl(var(--foreground))]"
      >
        <span>历史回溯</span>
        <HelpCircle size={12} />
      </button>
      {showReplayDot ? (
        <Tooltip.Provider delayDuration={150}>
          <Tooltip.Root>
            <Tooltip.Trigger asChild>
              <span
                className="h-[5px] w-[5px] shrink-0 rounded-full bg-[hsl(var(--swf-warning))]"
                aria-label="当前属于回放模式"
              />
            </Tooltip.Trigger>
            <Tooltip.Portal>
              <Tooltip.Content
                side="top"
                className="z-[60] rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-2 py-1 text-[11px] text-[hsl(var(--popover-foreground))] shadow-lg"
              >
                当前属于回放模式
                <Tooltip.Arrow className="fill-[hsl(var(--popover))]" />
              </Tooltip.Content>
            </Tooltip.Portal>
          </Tooltip.Root>
        </Tooltip.Provider>
      ) : null}
    </div>
  )
}

export function SessionDetail({
  sessionId,
  onCheckout,
}: {
  sessionId: string
  onCheckout?: () => void
}) {
  const isStreaming = useSessionState(sessionId, (state) => state.isStreaming)
  const setRewindDraft = useSessionStore((state) => state.setRewindDraft)
  const queryClient = useQueryClient()
  const { data: tree } = useQuery({
    queryKey: ["checkpoints", sessionId],
    queryFn: ({ signal }) => sessionsApi.getSessionCheckpoints(sessionId, { signal }),
  })
  const prevStreamingRef = useRef(isStreaming)
  useEffect(() => {
    if (prevStreamingRef.current && !isStreaming) {
      void queryClient.invalidateQueries({ queryKey: ["checkpoints", sessionId] })
    }
    prevStreamingRef.current = isStreaming
  }, [isStreaming, queryClient, sessionId])

  if (!tree) return null
  if (tree.nodes.length === 0) {
    return (
      <p className="py-6 text-center text-sm text-muted-foreground">
        还没有对话记录，发送消息后即可查看分支。
      </p>
    )
  }
  return (
    <SessionBranchPicker
      key={sessionId}
      tree={tree}
      disabled={isStreaming}
      onCheckout={async (checkpointId, position) => {
        const result = await sessionsApi.checkoutSession(
          sessionId,
          checkpointId,
          position,
          "conversation",
        )
        setRewindDraft(sessionId, result.position === "before" ? result.content : "")
        await reloadSessionHistory(sessionId)
        await queryClient.invalidateQueries({ queryKey: ["checkpoints", sessionId] })
        if (result.warning) toast.warning(result.warning)
        onCheckout?.()
      }}
    />
  )
}
