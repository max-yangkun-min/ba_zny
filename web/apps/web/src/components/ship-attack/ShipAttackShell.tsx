import { WhatIfQuoteProvider } from "@/agent/components/chat"
import { useCallback, useState } from "react"
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { CenterPanel } from "./center/CenterPanel"
import { FullscreenChatView } from "./fullscreen/FullscreenChatView"
import { LeftPanel } from "./left/LeftPanel"
import { RightPanel } from "./right/RightPanel"
import { useShipAttackStore } from "./store"

/**
 * ship-attack v2 PR7：/ship-attack 是通用工作区，不再依赖 URL ?skill=xxx 区分
 * 不同 skill 页面。
 *
 * - 空 session / 未绑定 skill：三栏渲染空骨架 + 空对话窗（middle/right 由各自
 *   的组件判空态渲染；empty placeholder 在 CenterPanel / RightPanel 内部）
 * - 用户在对话窗通过 `/` 斜杠或 LLM 意图识别触发首个 skill → 后端 PR2 自动写
 *   bound_skill_id + primary-skill.json，中间栏涨出
 * - SkillPicker 入口和 UnsupportedBanner 跳转链路已删除
 */
export function ShipAttackShell() {
  const [fullscreen, setFullscreen] = useState(false)

  // what-if 引用 chip 点击 → 滚动到对应 step 卡片
  const steps = useShipAttackStore((s) => s.steps)
  const selectStep = useShipAttackStore((s) => s.selectStep)
  const requestScrollToStep = useShipAttackStore((s) => s.requestScrollToStep)
  const handleJumpToStep = useCallback(
    (stepNumber: number) => {
      const idx = steps.findIndex((s) => s.stepNumber === stepNumber)
      if (idx < 0) return
      selectStep(idx)
      requestScrollToStep(idx)
    },
    [steps, selectStep, requestScrollToStep],
  )

  // 两个视图并存 DOM，CSS 切换显隐——避免 SteppedMessageView 和 ChatInput 在切换时
  // 重挂载导致滚动位置、流式状态、tiptap editor 丢失（R3.6）。
  // 草稿/附件通过 useChatDraftStore 跨实例共享（R3.8）。
  return (
    <WhatIfQuoteProvider onJumpToStep={handleJumpToStep}>
      <div
        style={{ display: fullscreen ? "none" : "block" }}
        className="h-full"
      >
        <PanelGroup direction="horizontal" className="h-full">
          <Panel defaultSize={28} minSize={20}>
            <LeftPanel onEnterFullscreen={() => setFullscreen(true)} />
          </Panel>
          <PanelResizeHandle className="w-[3px] bg-[hsl(var(--border))] hover:bg-[hsl(var(--ring)/0.6)] transition-colors duration-150 cursor-col-resize" />
          <Panel defaultSize={42} minSize={22}>
            <CenterPanel />
          </Panel>
          <PanelResizeHandle className="w-[3px] bg-[hsl(var(--border))] hover:bg-[hsl(var(--ring)/0.6)] transition-colors duration-150 cursor-col-resize" />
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
    </WhatIfQuoteProvider>
  )
}
