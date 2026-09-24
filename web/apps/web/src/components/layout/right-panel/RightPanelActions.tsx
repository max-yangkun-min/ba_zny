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
            // 明确带"应用市场"字样,不要再用"发布此应用"这类容易被当成"上线"的
            // 措辞——deploy skill 的触发词里也有"发布",两个 skill 靠这几个字
            // 区分意图,消息本身必须消歧,不能指望模型每次都猜对。
            void sendSessionMessage(
              activeSessionId,
              buildMessageContent("把当前这个应用发布到应用市场，让其他用户也能发现和安装", []),
              "executing",
            )
          }}
          className={`right-panel-publish my-1.5 flex h-9 items-center gap-1 rounded-lg px-3 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50 ${
            workspaceMode
              ? "bg-[#18181b] text-white hover:bg-black"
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
