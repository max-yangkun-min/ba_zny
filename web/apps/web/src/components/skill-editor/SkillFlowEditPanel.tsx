import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowDown, ArrowUp, Hand, Loader2, Plus, Trash2 } from "lucide-react"
import { type ReactNode, useRef, useState } from "react"
import { apiFetch, skillsApi } from "@/agent"
import * as sessionsApi from "@/agent/api/sessions"
import { queryKeys } from "@/lib/query-keys"
import { fetchSessionFileText, setSessionFileText } from "@/lib/session-file-query"
import { useSkillCreatorStore } from "@/stores/workbench-store"
import {
  countChanges,
  flowLevelProblems,
  flowProblemCount,
  locateStep,
  mapById,
  moveTo,
  type RefOption,
  refsBefore,
  removeById,
  stepProblems,
  toFlowYaml,
  withFlowSection,
} from "./flow-draft"
import { FLOWS_DIR, type FlowStepView, findStep, stepLabel } from "./flow-model"

const KIND_LABEL: Record<string, string> = {
  agent: "智能体步骤",
  command: "命令",
  choice: "条件判断",
  parallel: "并行组",
  end: "结束",
}
const MAX_BRANCHES = 8

/**
 * 人工编辑模式的右栏：替换对话框。改的是 store 里的草稿（画布同一份），
 * 「完成，回到对话」写回 flows/<name>.yaml（主体流程再同步 SKILL.md 的执行流程图），
 * 并往对话框预填一句「已同步画布改动」。
 */
export function SkillFlowEditPanel({ sessionId }: { sessionId: string }) {
  const edit = useSkillCreatorStore((s) => (s.flowEdit?.sessionId === sessionId ? s.flowEdit : null))
  const setFlowEdit = useSkillCreatorStore((s) => s.setFlowEdit)
  const setChatDraft = useSkillCreatorStore((s) => s.setChatDraft)
  const queryClient = useQueryClient()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [overwrite, setOverwrite] = useState(false)
  if (!edit) return null

  const steps = edit.flow.steps
  const inputs = edit.flow.inputs ?? []
  const step = findStep(steps, edit.selectedId)
  const problems = flowProblemCount(steps, inputs)
  const flowProblems = flowLevelProblems(edit.flow)
  const changes = countChanges(edit.baseSteps, steps)
  const path = `skill_data/flows/${edit.name}.yaml`

  const finish = async () => {
    if (changes === 0) return setFlowEdit(null)
    setSaving(true)
    setError(null)
    try {
      const text = toFlowYaml(edit.flow)
      // 文件写入接口不校验流程：先按运行时规则过一遍（引号没闭合、result 引用、步骤上限…），不过就留在编辑里
      const { error: rejected } = await apiFetch<{ error: string | null }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/skill-flow-check`,
        { method: "POST", body: JSON.stringify({ name: edit.name, content: text }) },
      )
      if (rejected) {
        setError(`运行时会拒绝，没有保存：${rejected}`)
        return
      }
      // 和可视化同一个有上限的接口读现状（文件被写得很大时读不出内容，也算「被改过」）
      const onDisk = await apiFetch<{ content: string | null }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/skill-flow-check?name=${encodeURIComponent(edit.name)}`,
      )
        .then((current) => current.content ?? "")
        .catch(() => "")
      if (onDisk !== edit.baseText && !overwrite) {
        setOverwrite(true)
        setError("编辑期间这个文件被改过了（可能是助手）。再点一次「完成」用画布上的版本覆盖，或放弃改动。")
        return
      }
      await sessionsApi.writeFile(sessionId, path, text)
      setSessionFileText(sessionId, path, text)
      let note = ""
      if (edit.name === "main") {
        try {
          const md = await fetchSessionFileText(sessionId, "skill_data/SKILL.md", { fresh: true })
          const next = withFlowSection(md, steps)
          if (next !== md) {
            await sessionsApi.writeFile(sessionId, "skill_data/SKILL.md", next)
            setSessionFileText(sessionId, "skill_data/SKILL.md", next)
            note = "，SKILL.md 的执行流程图已同步"
          }
        } catch {
          note = "，SKILL.md 没能同步，请更新执行流程图"
        }
      }
      void queryClient.invalidateQueries({ queryKey: ["session-file", sessionId, path] })
      // 重建了被删 / 改名的流程：先刷新流程列表再关草稿，否则可视化按旧列表退到别的流程
      await queryClient.refetchQueries({ queryKey: ["file-tree", sessionId, FLOWS_DIR] })
      setChatDraft(sessionId, `（已同步画布改动 ${changes} 处：flows/${edit.name}.yaml${note}）`)
      const latest = useSkillCreatorStore.getState().flowEdit
      // 只在还是同一条流程时接着编辑；保存期间已经换到别的会话 / 流程，就别动那份草稿
      if (latest && latest.sessionId === edit.sessionId && latest.name === edit.name && latest.flow !== edit.flow) {
        // 保存那几秒里又改了：已保存的算新起点，接着编辑，不丢
        setFlowEdit({ ...latest, baseText: text, baseSteps: edit.flow.steps })
        setOverwrite(false)
        setError("保存期间又有改动，还没写回；改完再点一次「完成」。")
        return
      }
      if (latest && latest.sessionId === edit.sessionId && latest.name === edit.name) setFlowEdit(null)
    } catch (err) {
      setError(`保存失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSaving(false)
    }
  }

  const discard = () => {
    if (changes > 0 && !window.confirm(`放弃画布上的 ${changes} 处改动？`)) return
    setFlowEdit(null)
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex items-center gap-2 border-b border-border px-4 py-3 text-sm">
        <Hand size={14} className="text-violet-600" />
        <span className="font-semibold">人工编辑</span>
        <code className="font-mono text-xs text-muted-foreground">flows/{edit.name}.yaml</code>
        <span className="ml-auto text-xs text-muted-foreground">{changes} 处改动</span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-4">
        {step ? (
          <StepForm key={step.id} step={step} steps={steps} inputs={inputs} />
        ) : (
          <p className="text-sm leading-6 text-muted-foreground">
            点画布上的节点在这里改；从左边节点库拖到连线上加步骤，拖节点换位置。改完点下面「完成，回到对话」写回文件——对话框这段时间收起，免得助手同时改同一个文件。
          </p>
        )}
      </div>
      <div className="space-y-2 border-t border-border p-3">
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
        {problems > 0 ? <p className="text-xs text-destructive">还有 {problems} 个节点没填完整（画布上红框）</p> : null}
        {flowProblems.map((problem) => (
          <p key={problem} className="text-xs text-destructive">
            {problem}
          </p>
        ))}
        <p className="text-[11px] text-muted-foreground">写回时 YAML 里的注释不会保留。</p>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={discard}
            disabled={saving}
            className="flex-1 rounded-md border border-border px-3 py-1.5 text-xs"
          >
            放弃改动
          </button>
          <button
            type="button"
            onClick={() => void finish()}
            disabled={saving || problems > 0 || flowProblems.length > 0}
            className="flex flex-1 items-center justify-center gap-1 rounded-md bg-violet-600 px-3 py-1.5 text-xs text-white disabled:opacity-50"
          >
            {saving ? <Loader2 size={12} className="animate-spin" /> : null}
            完成，回到对话
          </button>
        </div>
      </div>
    </div>
  )
}

function StepForm({ step, steps, inputs }: { step: FlowStepView; steps: FlowStepView[]; inputs: string[] }) {
  const updateFlowSteps = useSkillCreatorStore((s) => s.updateFlowSteps)
  const change = (patch: Partial<FlowStepView>) => updateFlowSteps((list) => mapById(list, step.id, (s) => ({ ...s, ...patch })))
  const refs = refsBefore(steps, step.id, inputs)
  const problems = stepProblems(steps, step, inputs)
  // 与写回、后端同一判断：只有空白的命令算没有
  const conditionByPrompt = step.type === "choice" && !step.command?.trim() && step.prompt !== undefined
  const at = locateStep(steps, step.id)
  // 同一列表里挪一格；moveTo 的 index 按挪动前算，下移要跨过下一个
  const moved = (delta: number) => {
    if (!at || at.index + delta < 0 || at.index + delta >= at.size) return steps
    return moveTo(steps, step.id, at.slot, at.index + (delta > 0 ? 2 : -1))
  }
  const canMove = (delta: number) => moved(delta) !== steps
  const move = (delta: number) => updateFlowSteps(() => moved(delta))

  return (
    <div className="space-y-4 text-sm">
      <div className="flex items-center gap-2">
        <span className="rounded-full bg-violet-500/10 px-2 py-0.5 text-[11px] font-medium text-violet-600">
          {KIND_LABEL[step.type] ?? step.type}
        </span>
        <code className="font-mono text-xs text-muted-foreground">{step.id}</code>
      </div>
      <Field label="名称（可省，省了用提示词或命令开头）">
        <input
          value={step.description}
          placeholder={stepLabel({ ...step, description: "" })}
          onChange={(event) => change({ description: event.target.value })}
          className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm"
        />
      </Field>

      {step.type === "agent" ? (
        <>
          <Field label="提示词（子智能体中途不能问人，缺信息写默认值）">
            <RefTextarea value={step.prompt ?? ""} refs={refs} onChange={(prompt) => change({ prompt })} rows={6} />
          </Field>
          <Field label="绑定技能（可留空）">
            <SkillInput value={step.skill ?? ""} onChange={(skill) => change({ skill: skill || undefined })} />
          </Field>
        </>
      ) : null}

      {step.type === "command" ? (
        <Field label="命令（在会话工作区里跑；退出码非 0 整条失败，允许失败写 || true；技能脚本用 $BLADE_SKILL_DIR/scripts/…）">
          <RefTextarea value={step.command ?? ""} refs={refs} onChange={(command) => change({ command })} rows={4} mono />
        </Field>
      ) : null}

      {step.type === "choice" ? (
        <>
          <Field label="条件怎么判断">
            <div className="flex gap-3 text-xs">
              <label className="flex items-center gap-1">
                <input
                  type="radio"
                  checked={!conditionByPrompt}
                  onChange={() => change({ command: step.prompt ?? "", prompt: undefined })}
                />
                命令（退出码 0 = 是）
              </label>
              <label className="flex items-center gap-1">
                <input
                  type="radio"
                  checked={conditionByPrompt}
                  onChange={() => change({ prompt: step.command ?? "", command: undefined })}
                />
                问子智能体（只答是/否）
              </label>
            </div>
          </Field>
          {conditionByPrompt ? (
            <Field label="问题">
              <RefTextarea value={step.prompt ?? ""} refs={refs} onChange={(prompt) => change({ prompt })} rows={3} />
            </Field>
          ) : (
            <Field label="命令">
              <RefTextarea value={step.command ?? ""} refs={refs} onChange={(command) => change({ command })} rows={3} mono />
            </Field>
          )}
          <Field label="不成立时">
            <label className="flex items-center gap-1 text-xs">
              <input
                type="checkbox"
                checked={Boolean(step.elseStop)}
                onChange={(event) =>
                  change(event.target.checked ? { elseStop: true, whenNo: [] } : { elseStop: false, elseOutput: undefined })
                }
              />
              结束整个流程（不勾：走「否」分支，分支空就跳过）
            </label>
          </Field>
          {step.elseStop ? (
            <Field label="结束时输出">
              <RefTextarea value={step.elseOutput ?? ""} refs={refs} onChange={(elseOutput) => change({ elseOutput })} rows={2} />
            </Field>
          ) : null}
        </>
      ) : null}

      {step.type === "parallel" ? (
        <Field label={`分支（${step.branches?.length ?? 0} 条，最多 ${MAX_BRANCHES} 条；任一分支失败其余取消）`}>
          <div className="space-y-1.5">
            {(step.branches ?? []).map((branch, index) => (
              <div key={index} className="flex items-center justify-between rounded-md border border-border px-2 py-1 text-xs">
                <span>
                  分支 {index + 1}：{branch.length} 步
                </span>
                {branch.length === 0 && (step.branches?.length ?? 0) > 2 ? (
                  <button
                    type="button"
                    className="text-muted-foreground hover:text-destructive"
                    onClick={() => change({ branches: step.branches?.filter((_, i) => i !== index) })}
                  >
                    删掉这条空分支
                  </button>
                ) : null}
              </div>
            ))}
            {(step.branches?.length ?? 0) < MAX_BRANCHES ? (
              <button
                type="button"
                onClick={() => change({ branches: [...(step.branches ?? []), []] })}
                className="flex items-center gap-1 text-xs text-violet-600"
              >
                <Plus size={12} /> 加一条分支
              </button>
            ) : null}
          </div>
        </Field>
      ) : null}

      {step.type === "end" ? (
        <Field label="结束时输出（空 = 上一步的结果）">
          <RefTextarea value={step.output ?? ""} refs={refs} onChange={(output) => change({ output })} rows={3} />
        </Field>
      ) : null}

      {problems.length > 0 ? (
        <ul className="space-y-1 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      ) : null}

      <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
        {/* 拖不了（键盘、触屏）时也能调顺序 */}
        <button type="button" disabled={!canMove(-1)} onClick={() => move(-1)} className="flex items-center gap-1 disabled:opacity-40">
          <ArrowUp size={12} /> 上移
        </button>
        <button type="button" disabled={!canMove(1)} onClick={() => move(1)} className="flex items-center gap-1 disabled:opacity-40">
          <ArrowDown size={12} /> 下移
        </button>
        <button
          type="button"
          onClick={() => updateFlowSteps((list) => removeById(list, step.id), null)}
          className="flex items-center gap-1 hover:text-destructive"
        >
          <Trash2 size={12} /> 删除这一步{step.type === "parallel" || step.type === "choice" ? "（连同分支里的步骤）" : ""}
        </button>
      </div>
    </div>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      {children}
    </div>
  )
}

/** 文本框 + 可引用的前序步骤：点一下在光标处插入 {{id}}。 */
function RefTextarea({
  value,
  refs,
  onChange,
  rows,
  mono = false,
}: {
  value: string
  refs: RefOption[]
  onChange: (next: string) => void
  rows: number
  mono?: boolean
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const insert = (id: string) => {
    const element = ref.current
    const start = element?.selectionStart ?? value.length
    const end = element?.selectionEnd ?? value.length
    onChange(`${value.slice(0, start)}{{${id}}}${value.slice(end)}`)
  }
  return (
    <div className="space-y-1">
      <textarea
        ref={ref}
        value={value}
        rows={rows}
        onChange={(event) => onChange(event.target.value)}
        className={`w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm leading-5 ${mono ? "font-mono text-xs" : ""}`}
      />
      {refs.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-[10px] text-muted-foreground">引用前面的结果：</span>
          {refs.map((option) => (
            <button
              key={option.id}
              type="button"
              title={option.label}
              onClick={() => insert(option.id)}
              className="rounded-full border border-border px-1.5 font-mono text-[10px] text-muted-foreground hover:border-violet-400 hover:text-violet-600"
            >
              {`{{${option.id}}}`}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** 绑定技能：已安装的 Hub 技能做候选，也允许直接填 org/名字。 */
function SkillInput({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const { data } = useQuery({
    queryKey: queryKeys.skills.bladehubInstalled,
    queryFn: skillsApi.listInstalledRegistrySkills,
    staleTime: 30_000,
  })
  return (
    <>
      <input
        value={value}
        list="flow-skill-options"
        placeholder="org/技能名"
        onChange={(event) => onChange(event.target.value.trim())}
        className="w-full rounded-md border border-border bg-background px-2 py-1.5 font-mono text-xs"
      />
      <datalist id="flow-skill-options">
        {(data ?? []).map((skill) => (
          <option key={skill.id} value={skill.id}>
            {skill.display_name || skill.name}
          </option>
        ))}
      </datalist>
    </>
  )
}
