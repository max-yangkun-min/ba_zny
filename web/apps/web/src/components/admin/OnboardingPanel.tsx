import { useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Button } from "@blade-hq/ui/components/button"
import { useAuthStore } from "@/agent"
import { apiFetch } from "@/agent/api/client"
import { useAgentAppearance } from "@/agent/api/public-config"
import type { ProfileQuestion, QuestionnaireDefinition } from "@/agent/api/user-profile"
import { ConfiguredProfileForm, type QuestionnaireAnswers } from "@/components/profile/ConfiguredProfileForm"
import { userProfileQueryKey } from "@/components/profile/user-profile-query"

const endpoint = "/api/admin/onboarding"
const inputClass = "mt-1 w-full rounded-lg border border-border bg-transparent p-2 text-sm"
const questionTypes = [
  ["single", "单选"], ["multiple", "多选"], ["text", "文本"], ["scale", "0–10 刻度"],
] as const

export function OnboardingPanel() {
  const userId = useAuthStore((state) => state.user?.id)
  return userId ? <AccountOnboardingPanel key={userId} userId={userId} /> : null
}

function AccountOnboardingPanel({ userId }: { userId: string }) {
  const client = useQueryClient()
  const queryKey = ["admin", "onboarding", userId] as const
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => apiFetch<QuestionnaireDefinition>(endpoint, { signal }),
  })
  const { productName } = useAgentAppearance()
  const [draft, setDraft] = useState<QuestionnaireDefinition | null>(null)
  const [previewVersion, setPreviewVersion] = useState(0)
  const mutation = useMutation({
    mutationFn: (definition: QuestionnaireDefinition) => {
      if (useAuthStore.getState().user?.id !== userId) throw new Error("账号已切换")
      return apiFetch<QuestionnaireDefinition>(endpoint, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...definition,
          questions: definition.questions.map((question) => ({
            ...question,
            options: question.options.map((option) => option.trim()).filter(Boolean),
          })),
        }),
      })
    },
    onSuccess: (definition) => {
      if (useAuthStore.getState().user?.id !== userId) return
      client.setQueryData(queryKey, definition)
      void client.invalidateQueries({ queryKey: userProfileQueryKey(userId) })
      setDraft(null)
    },
  })
  const definition = draft ?? query.data
  if (!definition) {
    return (
      <div className="p-6 text-sm">
        {query.isError
          ? <Button type="button" variant="outline" onClick={() => void query.refetch()}>读取失败，重试</Button>
          : <output>正在读取问卷…</output>}
      </div>
    )
  }

  const update = (patch: Partial<QuestionnaireDefinition>) => {
    mutation.reset()
    setDraft({ ...definition, ...patch })
  }
  const updateQuestion = (id: string, patch: Partial<ProfileQuestion>) => {
    update({ questions: definition.questions.map((question) => question.id === id ? { ...question, ...patch } : question) })
  }
  const moveQuestion = (index: number) => {
    const questions = [...definition.questions]
    const [question] = questions.splice(index, 1)
    questions.splice(index - 1, 0, question)
    update({ questions })
  }
  const addQuestion = () => {
    const id = `question_${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`
    update({ questions: [...definition.questions, {
      id, title: "新问题", kind: "text", options: [], prompt_label: "", prompt_hint: "", help_text: "", allow_other: false,
    }] })
  }

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-4 sm:p-6">
      <p className="text-sm text-muted-foreground">新用户首次登录时会看到这里设置的欢迎页和问卷。已填写的资料保留原有含义。</p>
      <div className="grid items-start gap-6 lg:grid-cols-2">
        <fieldset disabled={mutation.isPending} className="min-w-0 space-y-4">
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={definition.enabled} onChange={(event) => update({ enabled: event.target.checked })} />
            首次登录显示资料问卷
          </label>
          <label className="block text-sm">
            欢迎标题
            <input className={inputClass} maxLength={200} value={definition.title} onChange={(event) => update({ title: event.target.value })} />
          </label>
          <label className="block text-sm">
            欢迎说明
            <textarea className={inputClass} rows={3} maxLength={2000} value={definition.description} onChange={(event) => update({ description: event.target.value })} />
          </label>
          <p className="text-xs text-muted-foreground">文案中的 {"{product_name}"} 会自动替换为产品名称。</p>
          {definition.questions.map((question, index) => (
            <section key={question.id} className="space-y-3 rounded-xl border border-border p-4">
              <div className="flex justify-end gap-2">
                <Button type="button" size="sm" variant="ghost" disabled={index === 0} onClick={() => moveQuestion(index)}>上移</Button>
                <Button type="button" size="sm" variant="ghost" className="text-destructive" onClick={() => update({
                  questions: definition.questions.filter(({ id }) => id !== question.id),
                })}>删除题目</Button>
              </div>
              <QuestionFields question={question} onChange={(patch) => updateQuestion(question.id, patch)} />
            </section>
          ))}
          <Button type="button" variant="outline" disabled={definition.questions.length >= 20} onClick={addQuestion}>添加题目</Button>
        </fieldset>
        <aside className="min-w-0 space-y-3 lg:sticky lg:top-16" aria-label="用户问卷预览">
          <div className="flex items-center justify-between">
            <h2 className="font-medium">用户预览</h2>
            <Button type="button" variant="ghost" size="sm" onClick={() => setPreviewVersion((version) => version + 1)}>清空预览答案</Button>
          </div>
          {!definition.enabled && <p className="text-sm text-muted-foreground">用户可在设置的「我的资料」中填写问卷。</p>}
          <div className="max-h-[70vh] overflow-y-auto rounded-xl border border-border p-4">
            <OnboardingPreview
              key={`${previewVersion}:${definition.questions.map(({ id, kind }) => `${id}:${kind}`).join(",")}`}
              definition={definition}
              productName={productName}
            />
          </div>
        </aside>
      </div>
      <div className="sticky bottom-0 flex flex-wrap items-center gap-3 border-t border-border bg-background py-4">
        <Button type="button" disabled={!draft || mutation.isPending} onClick={() => mutation.mutate(definition)}>
          {mutation.isPending ? "正在保存…" : "保存问卷"}
        </Button>
        <Button type="button" variant="ghost" disabled={!draft || mutation.isPending} onClick={() => {
          mutation.reset()
          setDraft(null)
        }}>取消修改</Button>
        {mutation.isSuccess && <output className="text-sm">问卷已保存。</output>}
        {mutation.isError && <p role="alert" className="text-sm text-destructive">保存失败，请检查题目和选项后重试。</p>}
      </div>
    </div>
  )
}

function QuestionFields({ question, onChange }: {
  question: ProfileQuestion
  onChange: (patch: Partial<ProfileQuestion>) => void
}) {
  const choice = question.kind === "single" || question.kind === "multiple"
  return (
    <>
      <label className="block text-sm">
        题目
        <input className={inputClass} maxLength={200} value={question.title} onChange={(event) => onChange({ title: event.target.value })} />
      </label>
      <label className="block text-sm">
        填写说明（选填）
        <textarea className={inputClass} rows={2} maxLength={2000} value={question.help_text ?? ""} onChange={(event) => onChange({ help_text: event.target.value })} />
      </label>
      <label className="block text-sm">
        题型
        <select className={inputClass} value={question.kind} onChange={(event) => {
          const kind = event.target.value as ProfileQuestion["kind"]
          const options = kind === "single" || kind === "multiple" ? (question.options.length ? question.options : ["选项一"]) : []
          onChange({ kind, options })
        }}>
          {questionTypes.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </label>
      {choice && (
        <>
          <label className="block text-sm">
            选项（每行一个）
            <textarea className={inputClass} rows={3} value={question.options.join("\n")} onChange={(event) => onChange({ options: event.target.value.split("\n") })} />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={question.allow_other} onChange={(event) => onChange({ allow_other: event.target.checked })} />
            允许补充其他答案
          </label>
        </>
      )}
      <details className="space-y-3 text-sm">
        <summary className="cursor-pointer">智能体如何理解答案</summary>
        <label className="block">
          提示词标签
          <input className={inputClass} maxLength={200} placeholder="留空使用题目" value={question.prompt_label} onChange={(event) => onChange({ prompt_label: event.target.value })} />
        </label>
        <label className="block">
          补充解释（选填）
          <textarea className={inputClass} rows={2} maxLength={2000} value={question.prompt_hint} onChange={(event) => onChange({ prompt_hint: event.target.value })} />
        </label>
      </details>
    </>
  )
}

function OnboardingPreview({ definition, productName }: { definition: QuestionnaireDefinition; productName: string }) {
  const [answers, setAnswers] = useState<QuestionnaireAnswers>(() =>
    Object.fromEntries(definition.questions.filter(({ kind }) => kind === "scale").map(({ id }) => [id, 5])),
  )
  return <ConfiguredProfileForm definition={definition} productName={productName} answers={answers} onChange={setAnswers} disabled={false} />
}
