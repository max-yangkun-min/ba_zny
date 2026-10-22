import { BUILTIN_SCENARIOS } from "../home/QuickScenarioCards"

interface MobileScenarioCardsProps {
  onSelectPrompt: (prompt: string) => void
}

export function MobileScenarioCards({
  onSelectPrompt,
}: MobileScenarioCardsProps) {
  return (
    <div className="flex flex-wrap justify-center gap-2">
      {BUILTIN_SCENARIOS.map(({ icon: Icon, label, prompt }) => (
        <button
          key={label}
          type="button"
          onClick={() => onSelectPrompt(prompt)}
          className="flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded-full border border-border px-3 text-[13px] text-foreground"
        >
          <Icon size={14} className="text-muted-foreground" aria-hidden="true" />
          {label}
        </button>
      ))}
      <a href="/solutions" className="inline-flex min-h-11 items-center whitespace-nowrap px-2 text-xs text-muted-foreground hover:text-foreground">更多场景 →</a>
    </div>
  )
}
