import { useSession } from "@blade-hq/agent-kit/react"

export function HeaderBar() {
  const { activeSession } = useSession()

  return (
    <header className="flex items-center gap-3 border-b border-[hsl(var(--border))] px-4 py-2 text-xs">
      <span className="font-semibold">AgentKit SDK example</span>
      <span className="text-[hsl(var(--muted-foreground))]">
        Public imports only: @blade-hq/agent-kit/client and @blade-hq/agent-kit/react
      </span>
      {activeSession ? (
        <span className="ml-auto truncate text-[hsl(var(--muted-foreground))]">
          {activeSession.id}
        </span>
      ) : null}
    </header>
  )
}
