import { Code2, X } from "lucide-react"
import { useState } from "react"
import {
  BUILTIN_SCENARIOS,
  HIDDEN_BUILTIN_KEY,
  readHiddenBuiltins,
  scenarioEntranceStyle,
} from "./quick-scenarios/scenario-config"

// 移动端首页（MobileScenarioCards）从这里取内置场景，保持原导入路径不变。
export { BUILTIN_SCENARIOS }

interface QuickScenarioCardsProps {
  onSelectScenarioPrompt: (prompt: string) => void
  onSelectAppDev: () => void
}

export function QuickScenarioCards({
  onSelectScenarioPrompt,
  onSelectAppDev,
}: QuickScenarioCardsProps) {
  const [hiddenBuiltins, setHiddenBuiltins] = useState<string[]>(() => readHiddenBuiltins())

  const rememberHiddenBuiltins = (next: string[]) => {
    setHiddenBuiltins(next)
    try {
      window.localStorage.setItem(HIDDEN_BUILTIN_KEY, JSON.stringify(next))
    } catch {
      // 隐私模式下写不进去：本次仍然生效，只是下次打开又会回来。
    }
  }

  const visibleBuiltins = BUILTIN_SCENARIOS.filter(({ label }) => !hiddenBuiltins.includes(label))

  return (
    <>
      <div className="flex w-full flex-col items-center gap-2">
        <div className="flex w-full flex-wrap items-center justify-center gap-2">
          {visibleBuiltins.map(({ icon: Icon, label, prompt }, index) => (
            // 悬停才出现的移除键，形态与自定义卡片的删除键一致（绝对定位浮在角上，
            // 不占布局宽度——否则那一角在不悬停时也是空的，把标题挤窄）。
            <div key={label} style={scenarioEntranceStyle(index)} className="home-scenario-in group relative inline-flex">
              <button
                type="button"
                onClick={() => onSelectScenarioPrompt(prompt)}
                className="flex h-[34px] items-center gap-1.5 rounded-xl border border-border px-3 transition-colors hover:bg-accent"
              >
                <Icon size={16} className="text-muted-foreground" aria-hidden="true" />
                <span className="text-[12px] font-medium text-secondary-foreground">
                  {label}
                </span>
              </button>
              <button
                type="button"
                onClick={() => rememberHiddenBuiltins([...hiddenBuiltins, label])}
                title="从我的列表里移除（只影响你自己，可恢复）"
                aria-label={`移除内置场景 ${label}`}
                className="absolute -right-1 -top-1 inline-flex h-4 w-4 items-center justify-center rounded-full border border-border bg-background text-muted-foreground opacity-0 [@media(hover:none)]:opacity-100 transition-opacity hover:bg-accent focus-visible:opacity-100 group-hover:opacity-100"
              >
                <X size={10} aria-hidden="true" />
              </button>
            </div>
          ))}

          <button
            type="button"
            onClick={onSelectAppDev}
            style={scenarioEntranceStyle(visibleBuiltins.length)}
            className="home-scenario-in flex h-[34px] items-center gap-1.5 rounded-xl border border-border px-3 transition-colors hover:bg-accent"
          >
            <Code2 size={16} className="text-muted-foreground" aria-hidden="true" />
            <span className="text-[12px] font-medium text-secondary-foreground">软件工厂</span>
          </button>

        </div>
        <div className="flex items-center gap-1">
          <a
            href="/solutions"
            onClick={(event) => {
              event.preventDefault()
              window.location.assign("/solutions")
            }}
            className="rounded-full px-2 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            更多场景 →
          </a>
          {hiddenBuiltins.length > 0 ? (
            <button
              type="button"
              onClick={() => rememberHiddenBuiltins([])}
              className="rounded-full px-2 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              恢复默认场景（{hiddenBuiltins.length}）
            </button>
          ) : null}
        </div>
      </div>

    </>
  )
}
