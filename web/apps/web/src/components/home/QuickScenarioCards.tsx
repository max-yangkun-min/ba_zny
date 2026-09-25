import {
  scenariosApi,
  type CreateQuickScenarioPayload,
  type QuickScenario,
  type UpdateQuickScenarioPayload,
} from "@/agent"
import { useConfirmDialog } from "@blade-hq/ui/composites/confirm-dialog"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Code2, Plus, X } from "lucide-react"
import { useMemo, useState } from "react"
import { toast } from "sonner"
import { CustomScenarioCard } from "./quick-scenarios/CustomScenarioCard"
import { CustomScenarioModal } from "./quick-scenarios/CustomScenarioModal"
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
  onSelectCustomScenario: (scenario: QuickScenario) => void
  onSelectAppDev: () => void
}

export function QuickScenarioCards({
  onSelectScenarioPrompt,
  onSelectCustomScenario,
  onSelectAppDev,
}: QuickScenarioCardsProps) {
  const queryClient = useQueryClient()
  const [showModal, setShowModal] = useState(false)
  const [editingScenario, setEditingScenario] = useState<QuickScenario | null>(null)
  const [hiddenBuiltins, setHiddenBuiltins] = useState<string[]>(() => readHiddenBuiltins())
  const { confirm, dialog: confirmDialog } = useConfirmDialog()

  const rememberHiddenBuiltins = (next: string[]) => {
    setHiddenBuiltins(next)
    try {
      window.localStorage.setItem(HIDDEN_BUILTIN_KEY, JSON.stringify(next))
    } catch {
      // 隐私模式下写不进去：本次仍然生效，只是下次打开又会回来。
    }
  }

  const visibleBuiltins = BUILTIN_SCENARIOS.filter(({ label }) => !hiddenBuiltins.includes(label))

  const { data: customScenarios = [] } = useQuery({
    queryKey: ["quick-scenarios"],
    queryFn: () => scenariosApi.listQuickScenarios(),
  })

  const createMutation = useMutation({
    mutationFn: (payload: CreateQuickScenarioPayload) => scenariosApi.createQuickScenario(payload),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["quick-scenarios"] })
      setShowModal(false)
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (scenarioId: number) => scenariosApi.deleteQuickScenario(scenarioId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["quick-scenarios"] })
    },
    // 删除是在卡片上直接点的，弹窗没打开，错误只能用 toast 告诉用户。
    onError: (error) => {
      toast.error(`删除常用语失败：${error instanceof Error ? error.message : "请稍后重试"}`)
    },
  })

  const updateMutation = useMutation({
    mutationFn: ({ scenarioId, payload }: { scenarioId: number; payload: UpdateQuickScenarioPayload }) =>
      scenariosApi.updateQuickScenario(scenarioId, payload),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["quick-scenarios"] })
      setShowModal(false)
      setEditingScenario(null)
    },
  })

  const errorText = useMemo(() => {
    const error = createMutation.error ?? updateMutation.error
    if (!error) return null
    return (error as Error).message
  }, [createMutation.error, updateMutation.error])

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

          {customScenarios.map((scenario, index) => (
            <CustomScenarioCard
              key={scenario.id}
              scenario={scenario}
              entranceIndex={visibleBuiltins.length + index}
              onSelect={onSelectCustomScenario}
              onEdit={(target) => {
                setEditingScenario(target)
                setShowModal(true)
              }}
              onDelete={async (scenarioId, scenarioName) => {
                const confirmed = await confirm({
                  title: `确认删除常用语「${scenarioName}」吗？`,
                  confirmText: "删除",
                  destructive: true,
                })
                if (confirmed) deleteMutation.mutate(scenarioId)
              }}
              deleting={deleteMutation.isPending}
            />
          ))}

          <button
            type="button"
            onClick={onSelectAppDev}
            style={scenarioEntranceStyle(visibleBuiltins.length + customScenarios.length)}
            className="home-scenario-in flex h-[34px] items-center gap-1.5 rounded-xl border border-border px-3 transition-colors hover:bg-accent"
          >
            <Code2 size={16} className="text-muted-foreground" aria-hidden="true" />
            <span className="text-[12px] font-medium text-secondary-foreground">软件工厂</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setEditingScenario(null)
              setShowModal(true)
            }}
            style={scenarioEntranceStyle(visibleBuiltins.length + customScenarios.length + 1)}
            className="home-scenario-in flex h-[34px] items-center gap-1.5 rounded-xl border border-border px-3 transition-colors hover:bg-accent"
          >
            <Plus size={16} className="text-muted-foreground" aria-hidden="true" />
            <span className="text-[12px] font-medium text-secondary-foreground">
              自定义常用语
            </span>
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

      {confirmDialog}

      {showModal && (
        <CustomScenarioModal
          onClose={() => {
            setShowModal(false)
            setEditingScenario(null)
          }}
          onSubmit={(payload) => {
            if (editingScenario) {
              updateMutation.mutate({ scenarioId: editingScenario.id, payload })
              return
            }
            createMutation.mutate(payload)
          }}
          submitting={createMutation.isPending || updateMutation.isPending}
          errorText={errorText}
          initialScenario={editingScenario}
        />
      )}
    </>
  )
}
