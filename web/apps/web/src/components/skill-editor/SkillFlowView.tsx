import { useQuery } from "@tanstack/react-query"
import {
  ArrowLeft,
  Bot,
  GitBranch,
  Hand,
  Loader2,
  MessageSquarePlus,
  Split,
  Square,
  Terminal as TerminalIcon,
  X,
  Zap,
} from "lucide-react"
import { createContext, type DragEvent, Fragment, useContext, useEffect, useMemo, useState } from "react"
import { apiFetch } from "@/agent"
import { useSessionState } from "@/agent/runtime/use-agent-session"
import * as sessionsApi from "@/agent/api/sessions"
import { cn } from "@/lib/utils"
import { useSkillCreatorStore } from "@/stores/workbench-store"
import {
  clickTarget,
  countChanges,
  insertAt,
  moveTo,
  newStep,
  nextId,
  placementError,
  type Slot,
  stepProblems,
  TOP,
  walk,
} from "./flow-draft"
import { type FlowStepView, type FlowViewModel, FLOWS_DIR, findStep, flowFromCheck, flowNameFromPath, stepLabel } from "./flow-model"

const DRAG_TYPE = "application/x-blade-flow-step"

type DragPayload = { kind: "new"; type: string } | { kind: "move"; id: string }

/** 人工编辑模式下画布要的东西；对话模式为 null（只读）。 */
interface EditCtx {
  steps: FlowStepView[]
  inputs: string[]
  drop: (slot: Slot, index: number, payload: DragPayload) => void
}
const FlowEditContext = createContext<EditCtx | null>(null)

/** 技能目录里有哪些流程文件：没有目录就是没有流程。 */
export function useSkillFlowNames(sessionId: string): {
  names: string[]
  loading: boolean
  error: Error | null
  retry: () => void
} {
  const { data, isLoading, error, refetch } = useQuery({
    // 与工作区文件树同一个前缀：助手改了文件，工作区事件会一并失效它
    queryKey: ["file-tree", sessionId, FLOWS_DIR],
    queryFn: async () => {
      try {
        return await sessionsApi.listDir(sessionId, FLOWS_DIR)
      } catch (error) {
        // 没有 flows 目录 = 没有流程；别的失败照常抛，React Query 会重试，不把固定流程技能误画成普通技能
        if ((error as { status?: number }).status === 404) return []
        throw error
      }
    },
    enabled: Boolean(sessionId),
  })
  const names = useMemo(
    () =>
      (data ?? [])
        .filter((entry) => !entry.is_dir)
        .map((entry) => flowNameFromPath(entry.path.startsWith(FLOWS_DIR) ? entry.path : `${FLOWS_DIR}/${entry.name}`))
        .filter((name): name is string => name !== null)
        .sort((a, b) => (a === "main" ? -1 : b === "main" ? 1 : a.localeCompare(b))),
    [data],
  )
  // 重试用尽仍失败：交给调用方显示，不能当成「没有流程」把固定流程技能画成普通技能
  return { names, loading: isLoading, error: data ? null : error, retry: () => void refetch() }
}

function useFlow(
  sessionId: string,
  name: string,
): { flow: FlowViewModel | null; text?: string; loading: boolean; problem?: string } {
  const path = `${FLOWS_DIR}/${name}.yaml`
  // 内容与运行时规则的结论一起从有上限的接口取（沙盒里的文件可能被写得很大，不走通用文件读取）。
  // key 挂在文件 key 下，文件一变一起失效
  const { data, isLoading, error } = useQuery({
    queryKey: ["session-file", sessionId, path, "check"],
    queryFn: () =>
      apiFetch<{ error: string | null; content: string | null }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/skill-flow-check?name=${encodeURIComponent(name)}`,
      ),
    enabled: Boolean(sessionId),
  })
  const flow = useMemo(() => flowFromCheck(name, data, Boolean(error)), [data, error, name])
  return {
    flow,
    text: data?.content ?? undefined,
    loading: isLoading,
    problem: data?.content != null ? (data.error ?? undefined) : undefined,
  }
}

/**
 * 「可视化」页签里的固定流程视图。对话模式：图是 flows/<name>.yaml 的只读投影，自动排布，
 * 点节点看参数，改流程跟右边助手说。人工编辑模式：画布可拖拽，右栏换成节点表单（SkillFlowEditPanel），
 * 完成时写回文件。主体是 SKILL.md 的混合型技能从顶部切到内部流程。
 */
export function SkillFlowView({
  sessionId,
  names,
  onBack,
}: {
  sessionId: string
  names: string[]
  /** 混合型：回到 SKILL.md 正文的可视化。 */
  onBack?: () => void
}) {
  // 切走页签再回来时回到正在人工编辑的那条流程，画布与右栏表单对得上
  const [current, setCurrent] = useState(names[0] ?? "main")
  // 这个会话有未完成的人工编辑时，画布只显示那条流程（即使文件已被改名 / 删除），与右栏表单对得上，
  // 直到完成或放弃
  const pendingName = useSkillCreatorStore((s) => (s.flowEdit?.sessionId === sessionId ? s.flowEdit.name : null))
  const name = pendingName ?? (names.includes(current) ? current : (names[0] ?? "main"))
  const { flow, text, loading, problem } = useFlow(sessionId, name)
  const edit = useSkillCreatorStore((s) =>
    s.flowEdit?.sessionId === sessionId && s.flowEdit.name === name ? s.flowEdit : null,
  )
  const setFlowEdit = useSkillCreatorStore((s) => s.setFlowEdit)
  const updateFlowSteps = useSkillCreatorStore((s) => s.updateFlowSteps)
  const selectFlowStep = useSkillCreatorStore((s) => s.selectFlowStep)
  // 助手这一轮还在跑时不进人工编辑：它可能正在改同一个文件，而编辑时对话框（含停止按钮）是收起的
  const streaming = useSessionState(sessionId, (state) => state.isStreaming)
  // 对话模式只记 id，卡片内容每次从当前文件取：助手改完这一步，卡片跟着变；步骤没了卡片就关
  const [viewSelectedId, setViewSelectedId] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), 2500)
    return () => clearTimeout(timer)
  }, [notice])

  const steps = edit ? edit.flow.steps : (flow?.steps ?? [])
  const selectedId = edit ? edit.selectedId : viewSelectedId
  const selected = findStep(steps, selectedId)
  const isMain = name === "main"

  const editCtx = useMemo<EditCtx | null>(() => {
    if (!edit) return null
    const current = edit.flow.steps
    const inputNames = edit.flow.inputs ?? []
    return {
      steps: current,
      inputs: inputNames,
      drop: (slot, index, payload) => {
        if (payload.kind === "new") {
          // 进编辑前就有的 id 也不复用：删掉的步骤可能还被 {{}} 引用着，复用会悄悄指到别的步骤
          const taken = [...inputNames]
          walk(edit.baseSteps, (step) => taken.push(step.id))
          const step = newStep(payload.type, nextId(current, taken))
          const reason = placementError(current, slot, index, step.type)
          if (reason) return setNotice(reason)
          updateFlowSteps((list) => insertAt(list, slot, index, step), step.id)
          return
        }
        const next = moveTo(current, payload.id, slot, index)
        if (next === current) return setNotice("这一步放不到这里")
        updateFlowSteps(() => next)
      },
    }
  }, [edit, updateFlowSteps])

  const startEdit = () => {
    if (!flow || flow.error || text === undefined || streaming) return
    const pending = useSkillCreatorStore.getState().flowEdit
    if (
      pending &&
      countChanges(pending.baseSteps, pending.flow.steps) > 0 &&
      !window.confirm(`flows/${pending.name}.yaml 还有没保存的人工编辑改动，放弃它们？`)
    ) {
      return
    }
    setFlowEdit({ sessionId, name, flow: structuredClone(flow), baseText: text, baseSteps: flow.steps, selectedId: viewSelectedId })
    setViewSelectedId(null)
  }
  const onSelect = (step: FlowStepView) => (edit ? selectFlowStep(step.id) : setViewSelectedId(step.id))

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs">
        {onBack && !edit ? (
          <button type="button" onClick={onBack} className="inline-flex items-center gap-1 text-violet-600 hover:underline">
            <ArrowLeft size={12} /> 返回正文
          </button>
        ) : null}
        <span className="inline-flex items-center gap-1 rounded-full bg-violet-500/10 px-2 py-0.5 font-medium text-violet-600">
          <Zap size={12} /> {isMain ? "固定流程" : `内部流程 ${name}`}
        </span>
        <span className="text-muted-foreground">
          {edit ? (
            "人工编辑中 · 从左边拖节点到连线上 · 拖节点换位置 · 点节点在右边改"
          ) : (
            <>
              图来自 <code className="font-mono">flows/{name}.yaml</code> · 自动排布 · 点节点看参数
            </>
          )}
        </span>
        {notice ? <span className="text-amber-600">{notice}</span> : null}
        <span className="ml-auto flex items-center gap-1">
          {!edit && names.length > 1
            ? names.map((item) => (
                <button
                  key={item}
                  type="button"
                  onClick={() => {
                    setCurrent(item)
                    setViewSelectedId(null)
                  }}
                  className={cn(
                    "rounded-full border px-2 py-0.5",
                    item === name ? "border-violet-400 bg-violet-500/10 text-violet-600" : "border-border text-muted-foreground",
                  )}
                >
                  {item}
                </button>
              ))
            : null}
          {!edit && flow && !flow.error ? (
            <button
              type="button"
              onClick={startEdit}
              disabled={streaming}
              title={streaming ? "助手这一轮还在跑，结束后再人工编辑" : undefined}
              className="ml-1 inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-foreground hover:border-violet-400 disabled:opacity-50"
            >
              <Hand size={12} /> 人工编辑
            </button>
          ) : null}
        </span>
      </div>
      <div className="flex min-h-0 flex-1">
        {edit ? <FlowPalette steps={edit.flow.steps} selectedId={edit.selectedId} onDrop={editCtx?.drop} /> : null}
        <div className="min-h-0 flex-1 overflow-auto bg-[radial-gradient(hsl(var(--border))_1px,transparent_1px)] [background-size:18px_18px] p-6">
          {!edit && (loading || !flow) ? (
            <div className="flex justify-center py-10 text-muted-foreground">
              <Loader2 size={16} className="animate-spin" />
            </div>
          ) : !edit && flow?.error ? (
            <div className="mx-auto max-w-md rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive">
              flows/{name}.yaml：{flow.error}
            </div>
          ) : (
            <FlowEditContext.Provider value={editCtx}>
              {problem && !edit ? (
                <div className="mx-auto mb-4 max-w-md rounded-lg border border-amber-400/50 bg-amber-500/5 px-4 py-2 text-xs text-amber-700">
                  运行时会拒绝这个流程：{problem}
                </div>
              ) : null}
              <div className="mx-auto flex w-max min-w-full flex-col items-center">
                <Endpoint />
                <StepList steps={steps} slot={TOP} selectedId={selected?.id} onSelect={onSelect} />
                <Endpoint end />
              </div>
            </FlowEditContext.Provider>
          )}
        </div>
      </div>
      {edit ? null : (
        <div className="border-t border-border px-4 py-2 text-xs text-muted-foreground">
          加步骤、删步骤、换顺序：跟右边助手说，或点「人工编辑」自己拖。运行时不会中途问人。
        </div>
      )}
      {selected && !edit ? (
        <FlowNodeCard
          sessionId={sessionId}
          flowName={name}
          step={selected}
          onClose={() => setViewSelectedId(null)}
          onEdit={streaming ? undefined : startEdit}
        />
      ) : null}
    </div>
  )
}

const PALETTE: { type: string; label: string; hint: string; icon: typeof Bot }[] = [
  { type: "agent", label: "智能体步骤", hint: "派子智能体做，可绑技能", icon: Bot },
  { type: "command", label: "命令", hint: "沙盒里直接跑，不经模型", icon: TerminalIcon },
  { type: "choice", label: "条件", hint: "是 / 否两条路", icon: GitBranch },
  { type: "parallel", label: "并行组", hint: "几条分支同时跑", icon: Split },
  { type: "end", label: "结束", hint: "到这里就结束并输出", icon: Square },
]

function dragPayload(event: DragEvent, payload: DragPayload) {
  event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(payload))
  event.dataTransfer.effectAllowed = "move"
}

/** 节点库：拖到连线上放置；点一下（或键盘回车）放到选中步骤后面 / 选中的分组里，没选就加到末尾。 */
function FlowPalette({
  steps,
  selectedId,
  onDrop,
}: {
  steps: FlowStepView[]
  selectedId: string | null
  onDrop?: (slot: Slot, index: number, payload: DragPayload) => void
}) {
  return (
    <div className="flex w-36 shrink-0 flex-col gap-2 border-r border-border bg-muted/30 p-3">
      <div className="text-[11px] font-semibold text-muted-foreground">节点库</div>
      {PALETTE.map(({ type, label, hint, icon: Icon }) => (
        <button
          key={type}
          type="button"
          draggable
          onDragStart={(event) => dragPayload(event, { kind: "new", type })}
          onClick={() => {
            const target = type === "end" && !selectedId ? { slot: TOP, index: steps.length } : clickTarget(steps, selectedId)
            onDrop?.(target.slot, target.index, { kind: "new", type })
          }}
          title={`${hint}；拖到连线上，或点一下放到选中步骤后面（没选就加到末尾）`}
          className="cursor-grab rounded-md border border-border bg-card px-2 py-1.5 text-left hover:border-violet-400"
        >
          <span className="flex items-center gap-1 text-xs font-medium">
            <Icon size={12} /> {label}
          </span>
          <span className="block text-[10px] leading-4 text-muted-foreground">{hint}</span>
        </button>
      ))}
    </div>
  )
}

function Endpoint({ end = false }: { end?: boolean }) {
  return <div className={cn("h-3 w-3 rounded-full", end ? "border-[3px] border-foreground bg-background" : "bg-foreground")} />
}

function Link() {
  return <div className="h-5 w-0.5 bg-muted-foreground/40" />
}

/** 连线：人工编辑时也是放置区。 */
function Gap({ slot, index }: { slot: Slot; index: number }) {
  const edit = useContext(FlowEditContext)
  const [over, setOver] = useState(false)
  if (!edit) return <Link />
  return (
    <div
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes(DRAG_TYPE)) return
        event.preventDefault()
        setOver(true)
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        event.preventDefault()
        setOver(false)
        const raw = event.dataTransfer.getData(DRAG_TYPE)
        if (raw) edit.drop(slot, index, JSON.parse(raw) as DragPayload)
      }}
      className="flex h-8 w-44 items-center justify-center"
    >
      {over ? (
        <div className="w-full rounded-md border border-dashed border-violet-500 bg-violet-500/10 py-0.5 text-center text-[10px] text-violet-600">
          放到这里
        </div>
      ) : (
        <div className="h-full w-0.5 bg-muted-foreground/40" />
      )}
    </div>
  )
}

function StepList({
  steps,
  slot,
  selectedId,
  onSelect,
}: {
  steps: FlowStepView[]
  slot: Slot
  selectedId?: string
  onSelect: (step: FlowStepView) => void
}) {
  return (
    <>
      {steps.map((step, index) => (
        <Fragment key={`${index}-${step.id}`}>
          <Gap slot={slot} index={index} />
          <StepNode step={step} selectedId={selectedId} onSelect={onSelect} />
        </Fragment>
      ))}
      <Gap slot={slot} index={steps.length} />
    </>
  )
}

const KIND_LABEL: Record<string, string> = { agent: "智能体步骤", command: "命令", choice: "条件判断", end: "结束" }

function StepNode({
  step,
  selectedId,
  onSelect,
}: {
  step: FlowStepView
  selectedId?: string
  onSelect: (step: FlowStepView) => void
}) {
  const edit = useContext(FlowEditContext)
  const incomplete = edit ? stepProblems(edit.steps, step, edit.inputs).length > 0 : false
  const drag = edit
    ? { draggable: true, onDragStart: (event: DragEvent) => dragPayload(event, { kind: "move", id: step.id }) }
    : {}
  if (step.type === "parallel") {
    return (
      <div
        className={cn(
          "relative rounded-xl border-[1.5px] border-dashed bg-violet-500/5 px-3 pb-3 pt-4",
          incomplete ? "border-destructive" : selectedId === step.id ? "border-violet-600" : "border-violet-400/70",
        )}
      >
        {edit ? (
          <button
            type="button"
            {...drag}
            onClick={() => onSelect(step)}
            className="absolute -top-2 left-3 cursor-grab bg-background px-1.5 text-[11px] font-semibold text-violet-600 hover:underline"
          >
            并行
          </button>
        ) : (
          <span className="absolute -top-2 left-3 bg-background px-1.5 text-[11px] font-semibold text-violet-600">并行</span>
        )}
        <div className="flex items-start gap-3">
          {(step.branches ?? []).map((branch, index) => (
            <div key={index} className="flex min-w-24 flex-col items-center">
              <StepList steps={branch} slot={{ parentId: step.id, key: index }} selectedId={selectedId} onSelect={onSelect} />
            </div>
          ))}
        </div>
      </div>
    )
  }
  const card = (
    <button
      type="button"
      {...drag}
      onClick={() => onSelect(step)}
      className={cn(
        "w-52 rounded-lg border bg-card px-3 py-2 text-left shadow-sm transition-colors hover:border-violet-400",
        edit && "cursor-grab",
        incomplete
          ? "border-destructive ring-2 ring-destructive/15"
          : selectedId === step.id
            ? "border-violet-500 ring-2 ring-violet-500/20"
            : "border-border",
      )}
    >
      <div
        className={cn(
          "flex items-center gap-1 text-[10px] font-semibold tracking-wide",
          step.type === "command" ? "text-teal-600" : "text-violet-600",
        )}
      >
        {step.type === "command" ? <TerminalIcon size={10} /> : step.type === "agent" ? <Bot size={10} /> : null}
        {KIND_LABEL[step.type] ?? step.type}
        {incomplete ? <span className="ml-auto text-destructive">未填完整</span> : null}
      </div>
      <div className="mt-0.5 truncate text-sm font-semibold text-foreground">{stepLabel(step)}</div>
      {step.type === "agent" ? (
        <div className="mt-1 truncate text-[11px] text-muted-foreground">
          {step.skill ? (
            <>
              绑定 <span className="rounded border border-blue-200 bg-blue-50 px-1 text-blue-700">{step.skill}</span>
            </>
          ) : (
            "仅提示词"
          )}
        </div>
      ) : step.type === "command" && step.command ? (
        <div className="mt-1 truncate rounded bg-muted px-1 font-mono text-[11px] text-muted-foreground">{step.command}</div>
      ) : null}
    </button>
  )
  if (step.type !== "choice") return card
  return (
    <div className="flex flex-col items-center">
      {card}
      <div className="mt-2 flex items-start gap-3">
        <Branch label="是" steps={step.whenYes ?? []} slot={{ parentId: step.id, key: "yes" }} selectedId={selectedId} onSelect={onSelect} />
        {step.elseStop ? (
          <div className="flex flex-col items-center">
            <span className="text-[11px] text-muted-foreground">否</span>
            <Link />
            <div className="rounded-lg border border-dashed border-border px-3 py-1.5 text-xs text-muted-foreground">
              到此结束
            </div>
          </div>
        ) : edit || (step.whenNo && step.whenNo.length > 0) ? (
          <Branch label="否" steps={step.whenNo ?? []} slot={{ parentId: step.id, key: "no" }} selectedId={selectedId} onSelect={onSelect} />
        ) : null}
      </div>
    </div>
  )
}

function Branch({
  label,
  steps,
  slot,
  selectedId,
  onSelect,
}: {
  label: string
  steps: FlowStepView[]
  slot: Slot
  selectedId?: string
  onSelect: (step: FlowStepView) => void
}) {
  return (
    <div className="flex min-w-24 flex-col items-center">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <StepList steps={steps} slot={slot} selectedId={selectedId} onSelect={onSelect} />
    </div>
  )
}

/** 对话模式下的只读参数卡：看，不改；改的入口是右边助手，或进人工编辑。 */
function FlowNodeCard({
  sessionId,
  flowName,
  step,
  onClose,
  onEdit,
}: {
  sessionId: string
  flowName: string
  step: FlowStepView
  onClose: () => void
  /** 助手还在跑时不给进入人工编辑。 */
  onEdit?: () => void
}) {
  const setChatDraft = useSkillCreatorStore((state) => state.setChatDraft)
  const label = stepLabel(step)
  const rows: [string, string | undefined][] =
    step.type === "command"
      ? [["命令（沙盒里直接跑，不经模型）", step.command]]
      : step.type === "choice"
        ? [
            ["条件", step.command ? `命令：${step.command}` : `提问子智能体（只答是/否）：${step.prompt ?? ""}`],
            ["不成立时", step.elseStop ? `结束流程${step.elseOutput ? `，输出：${step.elseOutput}` : ""}` : step.whenNo?.length ? "走「否」分支" : "跳过"],
          ]
        : step.type === "end"
          ? [["结束时输出", step.output || "（上一步的结果）"]]
          : [
              ["绑定技能", step.skill ?? "无，子智能体自由发挥"],
              ["提示词", step.prompt],
            ]
  return (
    <div className="absolute inset-y-0 right-0 z-10 flex w-72 flex-col border-l border-border bg-background shadow-lg">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <div className="text-sm font-semibold">{label}</div>
        <span className="flex items-center gap-2">
          <span className="rounded-full border border-border px-2 text-[10px] text-muted-foreground">只读</span>
          <button type="button" aria-label="关闭" onClick={onClose} className="text-muted-foreground">
            <X size={14} />
          </button>
        </span>
      </div>
      <dl className="flex-1 space-y-3 overflow-auto px-4 py-3 text-sm">
        <div>
          <dt className="text-[11px] text-muted-foreground">步骤</dt>
          <dd className="font-mono text-xs">{step.id} · {KIND_LABEL[step.type] ?? step.type}</dd>
        </div>
        {rows.map(([row, value]) => (
          <div key={row}>
            <dt className="text-[11px] text-muted-foreground">{row}</dt>
            <dd className="mt-0.5 whitespace-pre-wrap rounded-md border border-border bg-muted/40 px-2 py-1.5 text-xs leading-5">
              {value || "—"}
            </dd>
          </div>
        ))}
      </dl>
      <div className="space-y-2 border-t border-border p-3">
        <button
          type="button"
          onClick={() => setChatDraft(sessionId, `把 flows/${flowName}.yaml 里的步骤 ${step.id}（${label}）改成：`)}
          className="flex w-full items-center justify-center gap-1.5 rounded-md border border-violet-300 bg-violet-500/10 px-3 py-1.5 text-xs text-violet-700"
        >
          <MessageSquarePlus size={13} /> 让助手改这一步
        </button>
        <button
          type="button"
          onClick={onEdit}
          disabled={!onEdit}
          className="flex w-full items-center justify-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs disabled:opacity-50"
        >
          <Hand size={13} /> 进入人工编辑
        </button>
        <p className="text-[11px] leading-4 text-muted-foreground">这里只看不改。运行时子智能体不会中途问人，缺信息就按提示词里的默认值走。</p>
      </div>
    </div>
  )
}
