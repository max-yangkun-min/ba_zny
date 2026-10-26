import { useEffect, useState } from "react"
import { GreetingHeader } from "./GreetingHeader"
import { HomeInput, type HomeAttachment, type HomeSendExtras } from "./HomeInput"
import type { CreateSessionOutcome } from "./use-create-session"
import { QuickScenarioCards } from "./QuickScenarioCards"

interface HomeContentProps {
  lite?: boolean
  onSendMessage: (
    text: string,
    attachments: HomeAttachment[],
    isPlanningMode: boolean,
    isAppDevMode: boolean,
    model: string | null,
    thinkingEnabled: boolean | undefined,
    reasoningLevel: string | undefined,
    onUploadProgress?: (progress: number) => void,
    extras?: HomeSendExtras,
  ) => Promise<CreateSessionOutcome | undefined> | undefined
}

export function HomeContent({ lite = false, onSendMessage }: HomeContentProps) {
  const [draft, setDraft] = useState("")
  const [isAppDevMode, setIsAppDevMode] = useState(false)

  useEffect(() => {
    if (!lite) return
    setIsAppDevMode(false)
  }, [lite])

  return (
    <div className="my-auto flex w-full max-w-[810px] flex-col gap-7">
      <GreetingHeader />
      <HomeInput
        lite={lite}
        value={draft}
        onValueChange={setDraft}
        onSend={onSendMessage}
        isAppDevMode={isAppDevMode}
        onClearAppDevMode={() => setIsAppDevMode(false)}
      />
      {!lite ? <QuickScenarioCards
          onSelectScenarioPrompt={(prompt) => {
            setDraft(prompt)
            setIsAppDevMode(false)
          }}
          onSelectAppDev={() => {
            setIsAppDevMode(true)
          }}
        /> : null}
    </div>
  )
}
