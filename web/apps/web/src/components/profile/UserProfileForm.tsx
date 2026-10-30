import type { SaveUserProfile, UserProfile } from "@/agent"
import { Button } from "@blade-hq/ui/composites/button"
import { useId } from "react"
import type { ActiveQuestionnaire, QuestionnaireResponse } from "@/agent/api/user-profile"
import { ConfiguredProfileForm, PreviousProfileAnswers, type QuestionnaireAnswers } from "./ConfiguredProfileForm"

export const PROFILE_FIELD_MAX_LENGTH = 200
export const DEFAULT_RESPONSE_EFFORT = 5

export const WORK_IDENTITY_OPTIONS = [
  "财务",
  "法务",
  "市场 / 运营",
  "产品 / 项目管理",
  "研发 / 工程",
  "管理 / 经营",
] as const

export const PRIMARY_GOAL_OPTIONS = [
  "分析和整理信息",
  "写文档、方案或汇报材料",
  "审查合同、材料或风险",
  "整理数据和报表",
  "开发或修改应用",
  "自动化重复工作",
] as const

export const CODING_EXPERIENCE_OPTIONS = ["我经常写代码", "我偶尔会写", "我不写代码"] as const

export const RESULT_PREFERENCE_OPTIONS = [
  "具体代码和实现过程",
  "最终实现效果和使用方法",
  "两者都看",
] as const

export interface UserProfileFormValue {
  questionnaire?: ActiveQuestionnaire | null
  answers?: QuestionnaireAnswers
  previous?: QuestionnaireResponse | Record<string, unknown> | null
  work_identity: string[]
  primary_goal: string[]
  coding_experience: string
  result_preference: string
  response_effort: number
}

export function createUserProfileFormValue(
  profile?: Pick<
    UserProfile,
    | "questionnaire"
    | "questionnaire_response"
    | "work_identity"
    | "primary_goal"
    | "coding_experience"
    | "result_preference"
    | "response_effort"
  > | null,
): UserProfileFormValue {
  const questionnaire = profile?.questionnaire
  const previous = profile?.questionnaire_response
  const previousMatches = Boolean(previous && questionnaire && previous.revision === questionnaire.revision)
  const answers = previousMatches ? { ...previous!.answers } : {}
  if (!previousMatches) for (const question of questionnaire?.definition.questions ?? []) {
    if (question.kind === "scale") answers[question.id] = 5
  }
  const legacy = profile && (profile.work_identity.length || profile.primary_goal.length || profile.coding_experience || profile.result_preference || normalizeResponseEffort(profile.response_effort) !== DEFAULT_RESPONSE_EFFORT)
    ? { "工作类型": profile.work_identity, "主要工作内容": profile.primary_goal, "写代码情况": profile.coding_experience, "结果偏好": profile.result_preference, "回答速度与质量偏好": profile.response_effort } : null
  return {
    questionnaire,
    answers,
    previous: previous?.revision !== questionnaire?.revision ? previous || legacy : null,
    work_identity: normalizeChoiceList(profile?.work_identity),
    primary_goal: normalizeChoiceList(profile?.primary_goal),
    coding_experience: profile?.coding_experience ?? "",
    result_preference: profile?.result_preference ?? "",
    response_effort: normalizeResponseEffort(profile?.response_effort),
  }
}

export function serializeUserProfileForm(value: UserProfileFormValue): SaveUserProfile {
  if (value.questionnaire) return { questionnaire_revision: value.questionnaire.revision, answers: value.answers ?? {} }
  return {
    work_identity: normalizeChoiceList(value.work_identity),
    primary_goal: normalizeChoiceList(value.primary_goal),
    coding_experience: normalizeOptionalText(value.coding_experience),
    result_preference: normalizeOptionalText(value.result_preference),
    response_effort: normalizeResponseEffort(value.response_effort),
  }
}

function normalizeChoiceList(value: string[] | null | undefined): string[] {
  if (!Array.isArray(value)) return []
  const normalized = value.map((item) => item.trim()).filter(Boolean)
  return [...new Set(normalized)]
}

function normalizeOptionalText(value: string): string | null {
  const normalized = value.trim()
  return normalized || null
}

function normalizeResponseEffort(value: number | null | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_RESPONSE_EFFORT
  return Math.max(0, Math.min(10, Math.round(value as number)))
}

interface UserProfileFormProps {
  value: UserProfileFormValue
  onChange: (value: UserProfileFormValue) => void
  productName: string
  disabled?: boolean
}

export function UserProfileForm({
  value,
  onChange,
  productName,
  disabled = false,
}: UserProfileFormProps) {
  const formId = useId()
  if (value.questionnaire) return <ConfiguredProfileForm definition={value.questionnaire.definition} answers={value.answers ?? {}} productName={productName} disabled={disabled} previous={value.previous} onChange={(answers) => onChange({ ...value, answers })} />

  const update = (patch: Partial<UserProfileFormValue>) => {
    onChange({ ...value, ...patch })
  }

  return (
    <div className="space-y-6">
      <header className="space-y-1.5">
        <h2 className="text-lg font-semibold text-foreground">
          先让 {productName} 更懂你
        </h2>
        <p className="text-sm leading-6 text-muted-foreground">
          告诉我们你的工作方式，{productName} 会更懂你的需求，回复也会更贴合你。
          <br />
          之后可以在“设置 → 我的资料”中修改。
        </p>
      </header>

      <PreviousProfileAnswers previous={value.previous} />
      <MultiChoiceQuestion
        name={`${formId}-work-identity`}
        legend="你主要从事哪类工作？"
        options={WORK_IDENTITY_OPTIONS}
        values={value.work_identity}
        customPlaceholder="请补充你的工作类型"
        disabled={disabled}
        onChange={(workIdentity) => update({ work_identity: workIdentity })}
      />

      <MultiChoiceQuestion
        name={`${formId}-primary-goal`}
        legend={`你最希望 ${productName} 帮你完成哪类工作？`}
        options={PRIMARY_GOAL_OPTIONS}
        values={value.primary_goal}
        customPlaceholder="请补充你最常做的工作"
        disabled={disabled}
        onChange={(primaryGoal) => update({ primary_goal: primaryGoal })}
      />

      <SimpleChoiceQuestion
        name={`${formId}-coding-experience`}
        legend="你的工作中会写代码吗？"
        options={CODING_EXPERIENCE_OPTIONS}
        value={value.coding_experience}
        disabled={disabled}
        onChange={(codingExperience) => update({ coding_experience: codingExperience })}
      />

      <SimpleChoiceQuestion
        name={`${formId}-result-preference`}
        legend="你更希望看到哪种结果？"
        options={RESULT_PREFERENCE_OPTIONS}
        value={value.result_preference}
        disabled={disabled}
        onChange={(resultPreference) => update({ result_preference: resultPreference })}
      />

      <ResponseEffortQuestion
        name={`${formId}-response-effort`}
        value={value.response_effort}
        disabled={disabled}
        onChange={(responseEffort) => update({ response_effort: responseEffort })}
      />
    </div>
  )
}

function ResponseEffortQuestion({
  name,
  value,
  disabled,
  onChange,
}: {
  name: string
  value: number
  disabled: boolean
  onChange: (value: number) => void
}) {
  const valueDescription = getResponseEffortDescription(value)

  return (
    <fieldset className="space-y-3" disabled={disabled}>
      <legend className="text-sm font-medium text-foreground">
        你希望回答有多快、多深入？
      </legend>
      <div className="rounded-xl border border-border bg-card px-4 py-4">
        <div className="flex items-center justify-between gap-3">
          <span className="text-xs font-medium text-foreground">最快回答</span>
          <output
            htmlFor={name}
            aria-live="polite"
            className="rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold text-primary"
          >
            {value}/10
          </output>
          <span className="text-right text-xs font-medium text-foreground">
            最高质量
          </span>
        </div>
        <input
          id={name}
          type="range"
          min={0}
          max={10}
          step={1}
          value={value}
          disabled={disabled}
          aria-label="回答速度与质量偏好"
          aria-valuetext={`${value}/10，${valueDescription}`}
          onChange={(event) => onChange(Number(event.target.value))}
          className="mt-3 h-2 w-full cursor-pointer accent-primary disabled:cursor-not-allowed"
        />
        <div className="mt-1 flex justify-between text-[10px] text-muted-foreground">
          <span>0</span>
          <span>5</span>
          <span>10</span>
        </div>
        <p className="mt-2 text-xs leading-5 text-muted-foreground">
          当前偏好：{valueDescription}
        </p>
      </div>
      <div className="rounded-lg border border-current px-3 py-3 text-xs leading-5 text-muted-foreground">
        <p className="font-medium text-foreground">选择“最高质量”时会发生什么？</p>
        <ul className="mt-1.5 list-disc space-y-1 pl-4">
          <li>复杂任务可能同时安排最多约 10 个智能体探索不同方向，再筛选和综合结果。</li>
          <li>
            例如制作 PPT 时，可能广泛搜索可用资料，生成多个候选版本，并在交付前先比较和优化。
          </li>
          <li>这会显著延长等待时间，并增加模型使用量和成本；简单任务不会为了凑数量而并行。</li>
        </ul>
      </div>
    </fieldset>
  )
}

function getResponseEffortDescription(value: number): string {
  if (value <= 2) return "优先尽快给出可用结果"
  if (value <= 4) return "偏快，保留必要核对"
  if (value <= 6) return "平衡速度与质量"
  if (value <= 8) return "偏重质量，会增加搜索和比较"
  return "尽可能追求最高质量，接受更长等待"
}

function MultiChoiceQuestion({
  name,
  legend,
  options,
  values,
  customPlaceholder,
  disabled,
  onChange,
}: {
  name: string
  legend: string
  options: readonly string[]
  values: string[]
  customPlaceholder: string
  disabled: boolean
  onChange: (values: string[]) => void
}) {
  const knownValues = values.filter((value) => options.includes(value))
  const customValue = values.find((value) => value && !options.includes(value)) ?? ""
  const customSelected = Boolean(customValue) || values.includes("")

  const toggleValue = (option: string) => {
    onChange(
      values.includes(option)
        ? values.filter((value) => value !== option)
        : [...values, option],
    )
  }

  return (
    <fieldset className="space-y-3" disabled={disabled}>
      <QuestionHeading
        legend={legend}
        hint="可多选"
        selected={values.length > 0}
        onClear={() => onChange([])}
      />
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {options.map((option) => (
          <ChoiceOption
            key={option}
            type="checkbox"
            name={name}
            label={option}
            checked={knownValues.includes(option)}
            disabled={disabled}
            onChange={() => toggleValue(option)}
          />
        ))}
        <ChoiceOption
          type="checkbox"
          name={name}
          label="其他，我来补充"
          checked={customSelected}
          disabled={disabled}
          onChange={() => {
            if (customSelected) {
              onChange(values.filter((value) => options.includes(value)))
            } else {
              onChange([...values, ""])
            }
          }}
        />
      </div>
      {customSelected || values.includes("") ? (
        <div className="space-y-1.5">
          <input
            type="text"
            value={customValue}
            onChange={(event) => {
              const presetValues = values.filter((value) => options.includes(value))
              onChange([...presetValues, event.target.value])
            }}
            maxLength={PROFILE_FIELD_MAX_LENGTH}
            placeholder={customPlaceholder}
            disabled={disabled}
            aria-label={customPlaceholder}
            className="w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-ring disabled:opacity-60"
          />
          <p className="text-right text-[10px] text-muted-foreground">
            {customValue.length}/{PROFILE_FIELD_MAX_LENGTH}
          </p>
        </div>
      ) : null}
    </fieldset>
  )
}

function SimpleChoiceQuestion({
  name,
  legend,
  options,
  value,
  disabled,
  onChange,
}: {
  name: string
  legend: string
  options: readonly string[]
  value: string
  disabled: boolean
  onChange: (value: string) => void
}) {
  const hasKnownValue = options.includes(value)

  return (
    <fieldset className="space-y-3" disabled={disabled}>
      <QuestionHeading
        legend={legend}
        hint="可不选"
        selected={Boolean(value)}
        onClear={() => onChange("")}
      />
      {value && !hasKnownValue ? (
        <p className="rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground">
          当前值：{value}
        </p>
      ) : null}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {options.map((option) => (
          <ChoiceOption
            key={option}
            type="radio"
            name={name}
            label={option}
            checked={value === option}
            disabled={disabled}
            onChange={() => onChange(option)}
          />
        ))}
      </div>
    </fieldset>
  )
}

function QuestionHeading({
  legend,
  hint,
  selected,
  onClear,
}: {
  legend: string
  hint: string
  selected: boolean
  onClear: () => void
}) {
  return (
    <legend className="flex w-full items-baseline justify-between gap-3 text-sm font-medium text-foreground">
      <span>
        {legend}{" "}
        <span className="font-normal text-muted-foreground">（{hint}）</span>
      </span>
      {selected ? (
        <Button
          type="button"
          onClick={onClear}
          className="shrink-0 text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          清除此项
        </Button>
      ) : null}
    </legend>
  )
}

function ChoiceOption({
  type,
  name,
  label,
  checked,
  disabled,
  onChange,
}: {
  type: "radio" | "checkbox"
  name: string
  label: string
  checked: boolean
  disabled: boolean
  onChange: () => void
}) {
  return (
    <label
      className={`flex min-h-10 cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-sm transition-colors disabled:cursor-not-allowed ${
        checked
          ? "border-current text-foreground"
          : "border-border bg-card text-foreground hover:bg-transparent"
      } ${disabled ? "cursor-not-allowed opacity-60" : ""}`}
    >
      <input
        type={type}
        name={name}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        className="h-4 w-4 shrink-0 accent-primary"
      />
      <span>{label}</span>
    </label>
  )
}
