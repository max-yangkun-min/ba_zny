import { useQuery } from "@tanstack/react-query"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@blade-hq/ui/composites/dialog"
import { getSessionCheckpoints } from "../../api/sessions"
import { SessionDetail } from "./SessionDetail"
import { useSessionState } from "../../runtime/use-agent-session"

export default function SessionBranchesDialog({
  sessionId,
  onClose,
  onCheckout,
}: {
  sessionId: string
  onClose: () => void
  onCheckout: () => void
}) {
  const isStreaming = useSessionState(sessionId, (state) => state.isStreaming)
  const { isLoading, isError, refetch } = useQuery({
    queryKey: ["checkpoints", sessionId],
    queryFn: ({ signal }) => getSessionCheckpoints(sessionId, { signal }),
  })
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="sm:max-w-lg" onClick={(event) => event.stopPropagation()}>
        <DialogHeader>
          <DialogTitle>对话分支</DialogTitle>
          <DialogDescription>
            切换分支或回到之前的消息，只会修改对话记录，不会修改、删除或恢复工作目录中的文件。
          </DialogDescription>
        </DialogHeader>
        <p className="text-xs text-muted-foreground">
          每个圆点代表你发过的一条消息，悬停可预览内容；虚线圆点可切换到对应分支。
        </p>
        {isLoading ? (
          <p className="py-6 text-center text-sm text-muted-foreground">正在读取对话分支…</p>
        ) : isError ? (
          <div className="py-6 text-center text-sm text-muted-foreground">
            读取对话分支失败
            <button
              type="button"
              className="ml-2 text-primary underline"
              onClick={() => void refetch()}
            >
              重试
            </button>
          </div>
        ) : (
          <SessionDetail sessionId={sessionId} onCheckout={onCheckout} />
        )}
        {isStreaming ? (
          <p className="text-xs text-muted-foreground">会话正在运行，结束后可切换分支。</p>
        ) : null}
        <p className="text-xs text-muted-foreground">
          点击消息圆点可回到发送前，并把原消息放回输入框。继续发送消息后，会形成新的对话分支。
        </p>
      </DialogContent>
    </Dialog>
  )
}
