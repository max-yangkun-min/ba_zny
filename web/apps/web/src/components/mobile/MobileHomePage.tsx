import { type QuickScenario, useSessionStore } from "@/agent"
import { useAgentAppearance } from "@/agent/api/public-config"
import { useEffect, useState } from "react"
import { GreetingHeader } from "../home/GreetingHeader"
import { HomeInput } from "../home/HomeInput"
import { PendingConnectorConfigHost } from "../home/PendingConnectorConfigHost"
import { useCreateSession } from "../home/use-create-session"
import { SiteVisitsBadge } from "../layout/SiteVisitsBadge"
import { MobileScenarioCards } from "./MobileScenarioCards"
import { MobileShell } from "./MobileShell"

export function MobileHomePage({ lite = false }: { lite?: boolean }) {
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const createSession = useCreateSession()
  const [draft, setDraft] = useState("")
  const [selectedScenario, setSelectedScenario] = useState<QuickScenario | null>(null)
  const branding = useAgentAppearance()

  useEffect(() => {
    clearActiveSession()
  }, [clearActiveSession])

  useEffect(() => {
    if (lite) setSelectedScenario(null)
  }, [lite])

  return (
    <MobileShell title={branding.productName}>
      {/* 移动端顶栏放不下三项统计，改为标题栏下一行紧凑统计行（见 SiteVisitsBadge）。 */}
      <SiteVisitsBadge className="shrink-0 justify-end px-4 pt-1" />
      {/* [&_h1]:text-[22px]：缩小桌面版 GreetingHeader 的 30px 标题以适配窄屏 */}
      <div className="flex min-h-0 flex-1 flex-col justify-center gap-5 overflow-y-auto px-4 py-6 [&_h1]:text-[22px]">
        <GreetingHeader />
        {!lite ? (
          <MobileScenarioCards
            selectedScenarioId={selectedScenario?.id ?? null}
            onSelectScenario={(scenario) => {
              setSelectedScenario(scenario)
            }}
            onSelectPrompt={(prompt) => {
              setDraft(prompt)
              setSelectedScenario(null)
            }}
          />
        ) : null}
      </div>
      {/* 与网页版一致：使用桌面 HomeInput（语音、加号菜单上传、选模型、规划/思考、技能引用）。
          创建失败时 HomeInput 内部会 toast 并保留草稿。 */}
      <div className="ba-mobile-home-input mobile-input-compact border-t border-border bg-background px-3 pt-1.5 pb-[calc(env(safe-area-inset-bottom)+6px)]">
        <HomeInput
          lite={lite}
          value={draft}
          onValueChange={setDraft}
          selectedScenario={selectedScenario}
          onClearSelectedScenario={() => setSelectedScenario(null)}
          onSend={(
            text,
            attachments,
            isPlanningMode,
            isAppDevMode,
            scenario,
            model,
            thinkingEnabled,
            reasoningLevel,
            onUploadProgress,
            extras,
          ) =>
            createSession({
              text,
              attachments,
              isPlanningMode,
              isAppDevMode,
              selectedScenario: scenario,
              model,
              thinkingEnabled,
              reasoningLevel,
              onUploadProgress,
              kbIds: extras?.kbIds,
              topicAssetRefs: extras?.topicAssetRefs,
              chatGroupId: extras?.chatGroupId,
            })
          }
        />
      </div>
      <PendingConnectorConfigHost />
    </MobileShell>
  )
}
