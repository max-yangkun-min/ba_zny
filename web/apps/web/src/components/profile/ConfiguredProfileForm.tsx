import type { QuestionnaireDefinition, QuestionnaireResponse } from "@/agent/api/user-profile"

export type QuestionnaireAnswers = Record<string, string | string[] | number>
export function ConfiguredProfileForm({ definition, answers, onChange, productName, disabled, previous }: { definition: QuestionnaireDefinition; answers: QuestionnaireAnswers; onChange: (answers: QuestionnaireAnswers) => void; productName: string; disabled: boolean; previous?: QuestionnaireResponse | Record<string, unknown> | null }) {
  const text = (value: string) => value.replaceAll("{product_name}", productName)
  return <div className="space-y-6">
    <header><h2 className="text-lg font-semibold">{text(definition.title)}</h2><p className="mt-2 whitespace-pre-wrap text-sm text-muted-foreground">{text(definition.description)}</p></header>
    <PreviousProfileAnswers previous={previous} />
    {definition.questions.map((question) => {
      const raw = answers[question.id]
      const selected = Array.isArray(raw) ? raw : typeof raw === "string" && raw ? [raw] : []
      const update = (value: string | string[] | number) => onChange({ ...answers, [question.id]: value })
      const custom = selected.filter((v) => !question.options.includes(v)).join("、")
      return <fieldset key={question.id} disabled={disabled} className="space-y-3">
        <legend className="mb-2 text-sm font-medium">{text(question.title)}{question.kind === "multiple" && <span className="ml-2 font-normal text-muted-foreground">可多选</span>}</legend>
        {(question.kind === "single" || question.kind === "multiple") && <><div className="grid grid-cols-1 gap-2 sm:grid-cols-2">{question.options.map((option) => <label key={option} className="flex min-h-10 cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm"><input type={question.kind === "multiple" ? "checkbox" : "radio"} name={`profile-${question.id}`} checked={selected.includes(option)} disabled={disabled} onChange={() => update(question.kind === "multiple" ? selected.includes(option) ? selected.filter((v) => v !== option) : [...selected, option] : option)} /><span>{option}</span></label>)}</div>{question.allow_other && <input className="w-full rounded-lg border bg-transparent p-2 text-sm" value={custom} maxLength={200} disabled={disabled} placeholder="其他，我来补充" aria-label={`${text(question.title)}：其他答案`} onChange={(event) => update(question.kind === "multiple" ? [...selected.filter((v) => question.options.includes(v)), ...(event.target.value ? [event.target.value] : [])] : event.target.value)} />}</>}
        {question.kind === "text" && <input className="w-full rounded-lg border bg-transparent p-2 text-sm" value={typeof raw === "string" ? raw : ""} maxLength={200} aria-label={text(question.title)} disabled={disabled} onChange={(e) => update(e.target.value)} />}
        {question.kind === "scale" && <div><input className="w-full" type="range" min={0} max={10} step={1} value={typeof raw === "number" ? raw : 5} aria-label={text(question.title)} disabled={disabled} onChange={(e) => update(Number(e.target.value))} /><div className="flex justify-between text-xs text-muted-foreground"><span>0</span><output>{typeof raw === "number" ? `${raw}/10` : "未填写"}</output><span>10</span></div></div>}
        {question.help_text && <p className="text-xs leading-5 text-muted-foreground">{text(question.help_text)}</p>}
        <button type="button" className="text-xs text-muted-foreground underline" disabled={disabled} onClick={() => { const next = { ...answers }; delete next[question.id]; onChange(next) }}>清除此项</button>
      </fieldset>
    })}
  </div>
}

export function PreviousProfileAnswers({ previous }: { previous?: QuestionnaireResponse | Record<string, unknown> | null }) {
  if (!previous) return null
  const display = (value: unknown) => Array.isArray(value) ? value.join("、") : value === undefined || value === null ? "未填写" : String(value)
  return <details className="rounded-lg border p-3 text-sm"><summary className="cursor-pointer">查看之前填写的资料</summary><p className="my-2 text-muted-foreground">这些资料保留原来的含义。保存当前问卷后，智能体将使用新答案。</p>{"definition" in previous && "answers" in previous ? (previous as QuestionnaireResponse).definition.questions.map((q) => <p key={q.id}>{q.prompt_label}：{display((previous as QuestionnaireResponse).answers[q.id])}</p>) : Object.entries(previous).map(([key, value]) => <p key={key}>{key}：{display(value)}</p>)}</details>
}
