import { Info } from "lucide-react"
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { CenterPanel } from "./center/CenterPanel"
import { useSessionSkillMeta } from "./hooks/use-session-skill-meta"
import { LeftPanel } from "./left/LeftPanel"
import { RightPanel } from "./right/RightPanel"

export function ShipAttackShell() {
  const { unsupported, isLoading } = useSessionSkillMeta()

  // 预期拒绝场景：信息性提示，而非错误；此时不渲染三栏主体
  if (!isLoading && unsupported) {
    return <UnsupportedBanner message={unsupported.message} />
  }

  return (
    <PanelGroup direction="horizontal" className="h-full">
      <Panel defaultSize={28} minSize={20}>
        <LeftPanel />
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
