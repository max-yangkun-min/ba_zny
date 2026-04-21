import { Info } from "lucide-react"
import { useState } from "react"
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { CenterPanel } from "./center/CenterPanel"
import { FullscreenChatView } from "./fullscreen/FullscreenChatView"
import { useSessionSkillMeta } from "./hooks/use-session-skill-meta"
import { LeftPanel } from "./left/LeftPanel"
import { RightPanel } from "./right/RightPanel"

export function ShipAttackShell() {
  const { unsupported, isLoading } = useSessionSkillMeta()
  const [fullscreen, setFullscreen] = useState(false)

  // 预期拒绝场景：信息性提示，而非错误；此时不渲染三栏主体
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
        <div className="leading-relaxed">{message}</div>
      </div>
    </div>
  )
}
