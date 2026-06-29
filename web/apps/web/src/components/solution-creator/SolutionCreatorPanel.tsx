import { useEffect, useRef } from "react"
import { useSessionStore, useUiStore } from "@blade-hq/agent-kit/react"
import {
  type ImperativePanelHandle,
  Panel,
  PanelGroup,
  PanelResizeHandle,
} from "react-resizable-panels"
import { LeftPanel } from "../layout/LeftPanel"
import {
  useSolutionCreatorStore,
  WIZARD_STEPS,
  useCurrentStep,
  useCompletedSteps,
} from "../../stores/solution-creator-store"
import { StepNavigation } from "./StepNavigation"
import { BasicInfoStep } from "./steps/BasicInfoStep"
import { RoleDefinitionStep } from "./steps/RoleDefinitionStep"
import { PromptDesignStep } from "./steps/PromptDesignStep"
import { SkillConfigStep } from "./steps/SkillConfigStep"
import { HealthCheckStep } from "./steps/HealthCheckStep"
import { SolutionEditorChatPanel } from "./SolutionEditorChatPanel"
import { useSolutionEditorSync } from "./useSolutionEditorSync"

interface SolutionCreatorPanelProps {
  sessionId: string
}

const PANEL_RESIZE_HANDLE_CLASS =
  "relative w-px cursor-col-resize bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)] after:absolute after:inset-y-0 after:-left-1.5 after:-right-1.5 after:content-['']"

export function SolutionCreatorPanel({ sessionId }: SolutionCreatorPanelProps) {
  const currentStep = useCurrentStep()
  const completedSteps = useCompletedSteps()

  const leftCollapsed = useUiStore((s) => s.leftPanelCollapsed)
  const leftPanelSize = useUiStore((s) => s.leftPanelSize)
  const setLeftPanelCollapsed = useUiStore((s) => s.setLeftPanelCollapsed)
  const setLeftPanelSize = useUiStore((s) => s.setLeftPanelSize)
  const leftPanelRef = useRef<ImperativePanelHandle>(null)

  // 参照 skill_editor 模式：不阻塞渲染，异步加载工作区配置
  useEffect(() => {
    if (sessionId) {
      // 启动后台同步，但不设 isLoading（不阻塞 UI）
      useSolutionCreatorStore.getState().syncFromWorkspace(sessionId, { silent: true }).catch(() => {})
    }
  }, [sessionId])

  useEffect(() => {
    useSessionStore.getState().setActiveSession(sessionId)
  }, [sessionId])

  useSolutionEditorSync(sessionId)

  useEffect(() => {
    const panel = leftPanelRef.current
    if (!panel) return

    if (leftCollapsed) {
      if (!panel.isCollapsed()) {
        panel.collapse()
      }
      return
    }

    if (panel.isCollapsed()) {
      panel.expand(leftPanelSize)
    }
  }, [leftCollapsed, leftPanelSize])

  return (
    <PanelGroup direction="horizontal" className="h-full min-h-0">
      <Panel
        ref={leftPanelRef}
        defaultSize={leftPanelSize}
        minSize={12}
        collapsedSize={0}
        collapsible
        onCollapse={() => setLeftPanelCollapsed(true)}
        onExpand={() => setLeftPanelCollapsed(false)}
        onResize={(size) => {
          if (size > 0) {
            setLeftPanelSize(size)
          }
        }}
      >
        <LeftPanel />
      </Panel>

      <PanelResizeHandle className={PANEL_RESIZE_HANDLE_CLASS} />

      <Panel defaultSize={100 - leftPanelSize} minSize={55}>
        <PanelGroup direction="horizontal" className="h-full min-h-0">
          <Panel defaultSize={50} minSize={28} className="min-w-[280px]">
            <SolutionEditorChatPanel sessionId={sessionId} />
          </Panel>

          <PanelResizeHandle className={PANEL_RESIZE_HANDLE_CLASS} />

          <Panel defaultSize={50} minSize={28}>
            <div className="flex h-full min-h-0 flex-col overflow-hidden bg-[hsl(var(--background))]">
              <StepNavigation
                steps={WIZARD_STEPS}
                currentStep={currentStep}
                completedSteps={completedSteps}
                sessionId={sessionId}
              />
              <div className="min-h-0 flex-1 overflow-hidden">
                {currentStep === "basic-config" && <BasicInfoStep sessionId={sessionId} />}
                {currentStep === "skill-config" && <SkillConfigStep sessionId={sessionId} />}
                {currentStep === "role-definition" && <RoleDefinitionStep sessionId={sessionId} />}
                {currentStep === "prompt-design" && <PromptDesignStep sessionId={sessionId} />}
                {currentStep === "health-check" && <HealthCheckStep sessionId={sessionId} />}
              </div>
            </div>
          </Panel>
        </PanelGroup>
      </Panel>
    </PanelGroup>
  )
}
