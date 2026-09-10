import type { QuickScenario } from "@/agent"
import type { ReactNode } from "react"
import { useEffect, useState } from "react"
import { GreetingHeader } from "./GreetingHeader"
import { HomeInput, type HomeAttachment, type HomeSendExtras } from "./HomeInput"
import type { CreateSessionOutcome } from "./use-create-session"
import { QuickScenarioCards } from "./QuickScenarioCards"

interface HomeContentProps {
  launcher?: ReactNode
  lite?: boolean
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
    extras?: HomeSendExtras,
  ) => Promise<CreateSessionOutcome | undefined> | undefined
}

export function HomeContent({ launcher, lite = false, onSendMessage }: HomeContentProps) {
  const [draft, setDraft] = useState("")
  const [isAppDevMode, setIsAppDevMode] = useState(false)
  const [selectedScenario, setSelectedScenario] = useState<QuickScenario | null>(null)

  useEffect(() => {
    if (!lite) return
    setIsAppDevMode(false)
    setSelectedScenario(null)
  }, [lite])

  return (
    <div className="flex w-full max-w-[680px] flex-col gap-5">
      <GreetingHeader />
      <HomeInput
        lite={lite}
        value={draft}
        onValueChange={setDraft}
        onSend={onSendMessage}
        isAppDevMode={isAppDevMode}
        onClearAppDevMode={() => setIsAppDevMode(false)}
        selectedScenario={selectedScenario}
        onClearSelectedScenario={() => setSelectedScenario(null)}
      />
      {launcher}
      {!lite ? (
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
      ) : null}
    </div>
  )
}
