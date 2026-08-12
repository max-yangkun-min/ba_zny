import type { SaveUserProfile, UserProfile } from "@/agent"
import { useId } from "react"

export const PROFILE_FIELD_MAX_LENGTH = 200
export const OTHER_PROFILE_CHOICE = "__other__"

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

type OtherChoice = string | typeof OTHER_PROFILE_CHOICE | null

export interface UserProfileFormValue {
  work_identity: string
  work_identity_choice: OtherChoice
  primary_goal: string
  primary_goal_choice: OtherChoice
  coding_experience: string
  result_preference: string
}

export function createUserProfileFormValue(
  profile?: Pick<
    UserProfile,
    "work_identity" | "primary_goal" | "coding_experience" | "result_preference"
  > | null,
): UserProfileFormValue {
  const workIdentity = profile?.work_identity ?? ""
  const primaryGoal = profile?.primary_goal ?? ""

  return {
    work_identity: workIdentity,
    work_identity_choice: resolveChoice(workIdentity, WORK_IDENTITY_OPTIONS),
    primary_goal: primaryGoal,
    primary_goal_choice: resolveChoice(primaryGoal, PRIMARY_GOAL_OPTIONS),
    coding_experience: profile?.coding_experience ?? "",
    result_preference: profile?.result_preference ?? "",
  }
}

export function serializeUserProfileForm(value: UserProfileFormValue): SaveUserProfile {
  return {
    work_identity: normalizeOptionalText(value.work_identity),
    primary_goal: normalizeOptionalText(value.primary_goal),
    coding_experience: normalizeOptionalText(value.coding_experience),
    result_preference: normalizeOptionalText(value.result_preference),
  }
}

function resolveChoice(value: string, options: readonly string[]): OtherChoice {
  if (!value) return null
  return options.includes(value) ? value : OTHER_PROFILE_CHOICE
}

function normalizeOptionalText(value: string): string | null {
  const normalized = value.trim()
  return normalized || null
}

interface UserProfileFormProps {
  value: UserProfileFormValue
  onChange: (value: UserProfileFormValue) => void
  disabled?: boolean
}

export function UserProfileForm({ value, onChange, disabled = false }: UserProfileFormProps) {
  const formId = useId()

  const update = (patch: Partial<UserProfileFormValue>) => {
    onChange({ ...value, ...patch })
  }

  return (
    <div className="space-y-6">
      <header className="space-y-1.5">
        <h2 className="text-lg font-semibold text-[hsl(var(--foreground))]">
          先让 Blade AI 更懂你
        </h2>
        <p className="text-sm leading-6 text-[hsl(var(--muted-foreground))]">
          告诉我们你的工作方式，Blade AI 会更懂你的需求，回复也会更贴合你。
          <br />
          之后可以在“设置 → 我的资料”中修改。
        </p>
      </header>

      <OtherChoiceQuestion
        name={`${formId}-work-identity`}
        legend="你主要从事哪类工作？"
        options={WORK_IDENTITY_OPTIONS}
        choice={value.work_identity_choice}
        customValue={value.work_identity}
        customPlaceholder="请补充你的工作类型"
        disabled={disabled}
        onSelect={(choice) => {
          if (choice === OTHER_PROFILE_CHOICE) {
            update({
              work_identity_choice: choice,
              work_identity:
                value.work_identity_choice === OTHER_PROFILE_CHOICE ? value.work_identity : "",
            })
            return
          }
          update({ work_identity_choice: choice, work_identity: choice ?? "" })
        }}
        onCustomChange={(customValue) => update({ work_identity: customValue })}
      />

      <OtherChoiceQuestion
        name={`${formId}-primary-goal`}
        legend="你最希望 Blade AI 帮你完成哪类工作？"
        options={PRIMARY_GOAL_OPTIONS}
        choice={value.primary_goal_choice}
        customValue={value.primary_goal}
        customPlaceholder="请补充你最常做的工作"
        disabled={disabled}
        onSelect={(choice) => {
          if (choice === OTHER_PROFILE_CHOICE) {
            update({
              primary_goal_choice: choice,
              primary_goal:
                value.primary_goal_choice === OTHER_PROFILE_CHOICE ? value.primary_goal : "",
            })
            return
          }
          update({ primary_goal_choice: choice, primary_goal: choice ?? "" })
        }}
        onCustomChange={(customValue) => update({ primary_goal: customValue })}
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
    </div>
  )
}

function OtherChoiceQuestion({
  name,
  legend,
  options,
  choice,
  customValue,
  customPlaceholder,
  disabled,
  onSelect,
  onCustomChange,
}: {
  name: string
  legend: string
  options: readonly string[]
  choice: OtherChoice
  customValue: string
  customPlaceholder: string
  disabled: boolean
  onSelect: (choice: OtherChoice) => void
  onCustomChange: (value: string) => void
}) {
  return (
    <fieldset className="space-y-3" disabled={disabled}>
      <QuestionHeading legend={legend} selected={choice !== null} onClear={() => onSelect(null)} />
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {options.map((option) => (
          <ChoiceOption
            key={option}
            name={name}
            label={option}
            checked={choice === option}
            disabled={disabled}
            onChange={() => onSelect(option)}
          />
        ))}
        <ChoiceOption
          name={name}
          label="其他，我来补充"
          checked={choice === OTHER_PROFILE_CHOICE}
          disabled={disabled}
          onChange={() => onSelect(OTHER_PROFILE_CHOICE)}
        />
      </div>
      {choice === OTHER_PROFILE_CHOICE ? (
        <div className="space-y-1.5">
          <input
            type="text"
            value={customValue}
            onChange={(event) => onCustomChange(event.target.value)}
            maxLength={PROFILE_FIELD_MAX_LENGTH}
            placeholder={customPlaceholder}
            disabled={disabled}
            aria-label={customPlaceholder}
            className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none transition-colors placeholder:text-[hsl(var(--muted-foreground))] focus:border-[hsl(var(--ring))] disabled:opacity-60"
          />
          <p className="text-right text-[10px] text-[hsl(var(--muted-foreground))]">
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
      <QuestionHeading legend={legend} selected={Boolean(value)} onClear={() => onChange("")} />
      {value && !hasKnownValue ? (
        <p className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-sm text-[hsl(var(--foreground))]">
          当前值：{value}
        </p>
      ) : null}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {options.map((option) => (
          <ChoiceOption
            key={option}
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
  selected,
  onClear,
}: {
  legend: string
  selected: boolean
  onClear: () => void
}) {
  return (
    <legend className="flex w-full items-baseline justify-between gap-3 text-sm font-medium text-[hsl(var(--foreground))]">
      <span>
        {legend}{" "}
        <span className="font-normal text-[hsl(var(--muted-foreground))]">（可不选）</span>
      </span>
      {selected ? (
        <button
          type="button"
          onClick={onClear}
          className="shrink-0 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
        >
          清除此项
        </button>
      ) : null}
    </legend>
  )
}

function ChoiceOption({
  name,
  label,
  checked,
  disabled,
  onChange,
}: {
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
          ? "border-[hsl(var(--primary))/0.55] bg-[hsl(var(--primary))/0.08] text-[hsl(var(--foreground))]"
          : "border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))/0.55]"
      } ${disabled ? "cursor-not-allowed opacity-60" : ""}`}
    >
      <input
        type="radio"
        name={name}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        className="h-4 w-4 shrink-0 accent-[hsl(var(--primary))]"
      />
      <span>{label}</span>
    </label>
  )
}
