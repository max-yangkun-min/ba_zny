import { type QuickScenario, useGlobalSkillStats } from "@blade-hq/agent-kit/react"
import type { ReactNode } from "react"
import { useState } from "react"
import { GreetingHeader } from "./GreetingHeader"
import { HomeInput, type HomeAttachment } from "./HomeInput"
import { QuickScenarioCards } from "./QuickScenarioCards"

interface HomeContentProps {
  launcher?: ReactNode
  onSendMessage: (
    text: string,
    attachments: HomeAttachment[],
    isPlanningMode: boolean,
    isAppDevMode: boolean,
    selectedScenario: QuickScenario | null,
    model: string | null,
    thinkingEnabled: boolean | undefined,
    onUploadProgress?: (progress: number) => void,
  ) => Promise<void> | void
}

export function HomeContent({ launcher, onSendMessage }: HomeContentProps) {
  const [draft, setDraft] = useState("")
  const [isAppDevMode, setIsAppDevMode] = useState(false)
  const [selectedScenario, setSelectedScenario] = useState<QuickScenario | null>(null)
  const { data: stats, loading, error } = useGlobalSkillStats()

  const skillStoreStatus = loading
    ? {
        dotClass: "bg-[hsl(var(--muted-foreground))]",
        text: "技能商店连接中...",
      }
    : error || !stats.remote_connected
      ? {
          dotClass: "bg-[hsl(var(--muted-foreground))]",
          text: "尚未登录技能商店",
        }
      : {
          dotClass: "bg-emerald-500",
          text: `已安装 ${stats.installed_skill_count} 个技能`,
        }

  return (
    <div className="flex w-full max-w-[680px] flex-col gap-10">
      <GreetingHeader />
      <HomeInput
        value={draft}
        onValueChange={setDraft}
        onSend={onSendMessage}
        isAppDevMode={isAppDevMode}
        onClearAppDevMode={() => setIsAppDevMode(false)}
        selectedScenario={selectedScenario}
        onClearSelectedScenario={() => setSelectedScenario(null)}
      />
      {launcher}
      <div className="flex items-center justify-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
        <span className={`inline-block h-1.5 w-1.5 rounded-full ${skillStoreStatus.dotClass}`} />
        <span className="font-mono">{skillStoreStatus.text}</span>
      </div>
      <QuickScenarioCards
        onSelectScenarioPrompt={(prompt) => {
          setDraft(prompt)
          setSelectedScenario(null)
          setIsAppDevMode(false)
        }}
        onSelectCustomScenario={(scenario) => {
          setSelectedScenario(scenario)
          setIsAppDevMode(false)
        }}
        onSelectAppDev={() => {
          setIsAppDevMode(true)
          setSelectedScenario(null)
        }}
      />
    </div>
  )
}
