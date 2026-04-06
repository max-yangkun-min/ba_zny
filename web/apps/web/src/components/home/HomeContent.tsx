import type { MessageContent } from "@agent/core"
import { useState } from "react"
import { GreetingHeader } from "./GreetingHeader"
import { HomeInput } from "./HomeInput"
import { QuickScenarioCards } from "./QuickScenarioCards"

interface HomeContentProps {
  onSendMessage: (message: MessageContent, isPlanningMode: boolean) => Promise<void> | void
}

export function HomeContent({ onSendMessage }: HomeContentProps) {
  const [draft, setDraft] = useState("")

  return (
    <div className="flex w-full max-w-[680px] flex-col gap-10">
      <GreetingHeader />
      <HomeInput value={draft} onValueChange={setDraft} onSend={onSendMessage} />
      <QuickScenarioCards onSelectScenario={setDraft} />
    </div>
  )
}
