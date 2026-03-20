import { useSessionStore } from "@agent/core"
import { MessageSquare } from "lucide-react"

export function RightPanel() {
  const sessionId = useSessionStore((s) => s.activeSessionId)

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* 控制栏 */}
      <div className="flex-shrink-0 border-b">
        <div className="flex items-center justify-between bg-background p-4 pb-3 gap-2">
          <div className="flex items-center gap-2 flex-shrink-0">
            <h3 className="font-semibold text-sm">过程展示</h3>
          </div>
        </div>
      </div>
      {/* TODO: 对接 SessionProgressCarousel 后替换此占位 */}
      <div className="flex-1 overflow-auto p-4">
        <div className="h-full flex flex-col items-center justify-center text-[hsl(var(--muted-foreground))]">
          <MessageSquare className="w-16 h-16 mb-4 opacity-50" />
          <p className="text-lg font-medium mb-2">过程展示</p>
          <p className="text-sm text-center max-w-sm">
            {sessionId ? "暂无过程数据" : "请选择一个会话以查看过程"}
          </p>
        </div>
      </div>
    </div>
  )
}
