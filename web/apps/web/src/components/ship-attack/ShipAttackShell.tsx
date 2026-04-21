import { useSessionStore } from "@agent/core"
import { Info } from "lucide-react"
import { useState } from "react"
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { Link, useSearch } from "wouter"
import { CenterPanel } from "./center/CenterPanel"
import { FullscreenChatView } from "./fullscreen/FullscreenChatView"
import { useSessionSkillMeta } from "./hooks/use-session-skill-meta"
import { LeftPanel } from "./left/LeftPanel"
import { RightPanel } from "./right/RightPanel"
import { SkillPicker } from "./SkillPicker"

export function ShipAttackShell() {
  const { unsupported, isLoading } = useSessionSkillMeta()
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const searchString = useSearch()
  const hasSkillQuery = new URLSearchParams(searchString).has("skill")
  const [fullscreen, setFullscreen] = useState(false)

  // v2 入口判定：无 activeSession + 无 ?skill= URL 参数时，展示 skill 选择页。
  // 选完跳 /ship-attack?skill=xxx 进入正常流程（发消息 → lazy create 绑定 session）
  if (!activeSessionId && !hasSkillQuery) {
    return <SkillPicker />
  }

  // 预期拒绝场景：session 存在但未绑定主 skill（例如老 session 或多 skill）
  if (!isLoading && unsupported) {
    return <UnsupportedBanner message={unsupported.message} />
  }

  // 两个视图并存 DOM，CSS 切换显隐——避免 SteppedMessageView 和 ChatInput 在切换时
  // 重挂载导致滚动位置、流式状态、tiptap editor 丢失（R3.6）。
  // 草稿/附件通过 useChatDraftStore 跨实例共享（R3.8）。
  return (
    <>
      <div
        style={{ display: fullscreen ? "none" : "block" }}
        className="h-full"
      >
        <PanelGroup direction="horizontal" className="h-full">
          <Panel defaultSize={28} minSize={20}>
            <LeftPanel onEnterFullscreen={() => setFullscreen(true)} />
          </Panel>
          <PanelResizeHandle className="w-px bg-[hsl(var(--border))] hover:bg-[hsl(var(--ring)/0.6)] transition-colors duration-150 cursor-col-resize" />
          <Panel defaultSize={42} minSize={22}>
            <CenterPanel />
          </Panel>
          <PanelResizeHandle className="w-px bg-[hsl(var(--border))] hover:bg-[hsl(var(--ring)/0.6)] transition-colors duration-150 cursor-col-resize" />
          <Panel defaultSize={30} minSize={18}>
            <RightPanel />
          </Panel>
        </PanelGroup>
      </div>
      <div
        style={{ display: fullscreen ? "block" : "none" }}
        className="h-full"
      >
        <FullscreenChatView onExit={() => setFullscreen(false)} />
      </div>
    </>
  )
}

function UnsupportedBanner({ message }: { message: string }) {
  return (
    <div className="flex h-full items-center justify-center bg-[hsl(var(--background))] px-8">
      <div className="flex max-w-xl items-start gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.4)] p-5 text-sm text-[hsl(var(--foreground))]">
        <Info className="mt-0.5 h-5 w-5 shrink-0 text-[hsl(var(--muted-foreground))]" />
        <div className="flex flex-col gap-3 leading-relaxed">
          <span>{message}</span>
          <Link
            href="/ship-attack"
            onClick={() => {
              // 清 activeSession 让 ShipAttackShell 下次 render 走 SkillPicker 分支
              useSessionStore.getState().clearActiveSession()
            }}
            className="inline-flex w-fit items-center gap-1 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90"
          >
            选择 skill 新建会话
          </Link>
        </div>
      </div>
    </div>
  )
}
