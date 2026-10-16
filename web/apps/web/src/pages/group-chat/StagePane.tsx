import { getAuthedUrl } from "@/agent"
import { RoomFilePreview } from "@/components/chat-room/RoomFilePreview"
import { PUBLIC_TAB } from "@/lib/chat-room-tabs"
import { roomFileUrl, type ChatRoomMember, type RoomStage } from "@/lib/chat-rooms-api"
import { Button } from "@blade-hq/ui/composites/button"
import { Monitor, MonitorUp, X } from "lucide-react"


export function StagePane({
  roomId,
  stage,
  members,
  tabs,
  activeTab,
  onActivate,
  onCloseTab,
  onShare,
  onStopSharing,
}: {
  roomId: string
  stage: RoomStage | null
  members: ChatRoomMember[]
  tabs: string[]
  activeTab: string
  onActivate: (tab: string) => void
  onCloseTab: (fileName: string) => void
  onShare: (fileName: string) => void
  onStopSharing: () => void
}) {
  const holder = stage
    ? members.find((m) => m.id === stage.holder_member_id)
    : undefined
  const onPublic = activeTab === PUBLIC_TAB
  const shown = onPublic ? (stage?.file_name ?? null) : activeTab

  return (
    <div className="flex h-full min-h-0 flex-col bg-muted/30">
      <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          <button
            type="button"
            onClick={() => onActivate(PUBLIC_TAB)}
            className={`flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors ${
              onPublic ? "bg-background font-medium shadow-sm" : "hover:bg-accent"
            }`}
          >
            <MonitorUp size={13} />
            公屏
            {stage && (
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" title="正在演示" />
            )}
          </button>

          {tabs.map((name) => (
            <div
              key={name}
              className={`group flex shrink-0 items-center gap-1 rounded-md pl-2.5 pr-1 py-1 text-xs transition-colors ${
                activeTab === name ? "bg-background font-medium shadow-sm" : "hover:bg-accent"
              }`}
            >
              <button
                type="button"
                onClick={() => onActivate(name)}
                className="max-w-[10rem] truncate"
              >
                {name}
              </button>
              <button
                type="button"
                onClick={() => onCloseTab(name)}
                aria-label={`关闭 ${name}`}
                className="opacity-50 hover:opacity-100"
              >
                <X size={11} />
              </button>
            </div>
          ))}
        </div>

        {onPublic && stage && (
          <>
            <span className="shrink-0 text-xs text-muted-foreground">
              {holder?.display_name ?? "有人"}在演示
            </span>
            <Button
              type="button"
              onClick={onStopSharing}
              className="shrink-0 rounded border border-border px-2 py-0.5 text-xs hover:bg-accent"
            >
              结束
            </Button>
          </>
        )}
        {!onPublic && (
          <Button
            type="button"
            onClick={() => onShare(activeTab)}
            className="shrink-0 rounded border border-border px-2 py-0.5 text-xs hover:bg-accent"
          >
            上公屏
          </Button>
        )}
        {shown && (
          <a
            // <a download> 是浏览器直接发起的请求，带不上 Authorization 头；
            // 用带 token 的地址，否则 bearer 部署下会下载失败。
            href={getAuthedUrl(roomFileUrl(roomId, shown))}
            download={shown}
            className="shrink-0 px-1 text-xs text-muted-foreground hover:text-foreground"
          >
            下载
          </a>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {!shown ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-sm text-muted-foreground">
            <Monitor size={32} className="opacity-30" />
            <p>公屏上还没有内容。</p>
            <p className="text-xs">
              点文件名在自己的标签里看，点「上屏」放到公屏给大家看。
            </p>
          </div>
        ) : (
          <RoomFilePreview key={shown} roomId={roomId} fileName={shown} />
        )}
      </div>
    </div>
  )
}
