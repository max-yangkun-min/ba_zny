import { useCallback, useState } from "react"
import { GreetingHeader } from "./GreetingHeader"
import { HomeInput, type HomeAttachment, type HomeSendExtras, type HomeSuggestionDraft } from "./HomeInput"
import type { CreateSessionOutcome } from "./use-create-session"
import { HomeSuggestions } from "./HomeSuggestions"
import { useHomeCaseDraft } from "./use-case-draft"
import { QuickScenarioCards } from "./QuickScenarioCards"

interface HomeContentProps {
  /** 品牌标记，例如轻量入口的运行时标识。 */
  brandBadge?: string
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

export function HomeContent({ onSendMessage, brandBadge }: HomeContentProps) {
  const [suggestionDraft, setSuggestionDraft] = useState<HomeSuggestionDraft | null>(null)
  const [draft, setDraft] = useState("")
  const [isAppDevMode, setIsAppDevMode] = useState(false)
  const [casePreview, setCasePreview] = useState<string | null>(null)
  const applySuggestion = useCallback((suggestion: HomeSuggestionDraft) => {
    setIsAppDevMode(false)
    setSuggestionDraft(suggestion)
  }, [])
  const useCase = useHomeCaseDraft(applySuggestion)

  return (
    <div className="my-auto flex w-full max-w-[810px] flex-col gap-7">
      <GreetingHeader badge={brandBadge} />
      <HomeInput
        value={draft}
        suggestionDraft={suggestionDraft}
        suggestionPreview={casePreview}
        onValueChange={setDraft}
        onSend={onSendMessage}
        isAppDevMode={isAppDevMode}
        onClearAppDevMode={() => setIsAppDevMode(false)}
      />
      <HomeSuggestions
        onSelectSkill={(skill) => applySuggestion({ skill })}
        onUseCase={useCase}
        onPreviewCase={setCasePreview}
        scenarios={
          <QuickScenarioCards
            onSelectScenarioPrompt={(prompt) => {
              setDraft(prompt)
              setIsAppDevMode(false)
            }}
            onSelectAppDev={() => setIsAppDevMode(true)}
          />
        }
      />
    </div>
  )
}
