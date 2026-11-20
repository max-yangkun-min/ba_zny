import { buildMessageContent, sendSessionMessage } from "@/agent"
import { Upload } from "lucide-react"

export function RightPanelActions({
  isAppDev,
  activeSessionId,
  isStreaming,
  workspaceMode,
}: {
  isAppDev: boolean
  activeSessionId: string | null | undefined
  isStreaming: boolean
  workspaceMode: boolean
}) {
  return (
    <div className="right-panel-actions flex items-center gap-2">
      {isAppDev && activeSessionId ? (
        <button
          type="button"
          disabled={isStreaming}
          onClick={() => {
            void sendSessionMessage(
              activeSessionId,
              buildMessageContent("把当前这个应用发布到应用市场，让其他用户也能发现和安装", []),
              "executing",
            )
          }}
          className={`right-panel-publish my-1.5 flex h-9 items-center gap-1 rounded-lg px-3 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50 ${
            workspaceMode
              ? "bg-foreground text-background hover:opacity-90"
              : "bg-primary/10 text-primary hover:bg-primary/20"
          }`}
        >
          <Upload size={14} />
          <span className="right-panel-publish-label">发布到应用市场</span>
        </button>
      ) : null}
    </div>
  )
}
