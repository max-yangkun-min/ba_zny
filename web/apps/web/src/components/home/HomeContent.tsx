import type { QuickScenario } from "@/agent"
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
    reasoningLevel: string | undefined,
    onUploadProgress?: (progress: number) => void,
  ) => Promise<void> | void
}

export function HomeContent({ launcher, onSendMessage }: HomeContentProps) {
  const [draft, setDraft] = useState("")
  const [isAppDevMode, setIsAppDevMode] = useState(false)
  const [selectedScenario, setSelectedScenario] = useState<QuickScenario | null>(null)

  return (
    <div className="flex w-full max-w-[680px] flex-col gap-5">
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
