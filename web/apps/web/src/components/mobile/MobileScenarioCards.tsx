import { type QuickScenario, scenariosApi } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { BUILTIN_SCENARIOS } from "../home/QuickScenarioCards"

interface MobileScenarioCardsProps {
  selectedScenarioId: number | null
  onSelectScenario: (scenario: QuickScenario | null) => void
  onSelectPrompt: (prompt: string) => void
}

export function MobileScenarioCards({
  selectedScenarioId,
  onSelectScenario,
  onSelectPrompt,
}: MobileScenarioCardsProps) {
  // 与 QuickScenarioCards 使用同一 queryKey，缓存由 TanStack Query 共享。
  const { data: customScenarios = [] } = useQuery({
    queryKey: ["quick-scenarios"],
    queryFn: () => scenariosApi.listQuickScenarios(),
  })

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
      {customScenarios.map((scenario) => {
        const selected = scenario.id === selectedScenarioId
        return (
          <button
            key={scenario.id}
            type="button"
            onClick={() => onSelectScenario(selected ? null : scenario)}
            className={`min-h-11 max-w-full truncate rounded-full border px-3 text-[13px] ${
              selected
                ? "border-primary bg-primary/10 text-primary"
                : "border-border text-foreground"
            }`}
          >
            {scenario.name}
          </button>
        )
      })}
    </div>
  )
}
