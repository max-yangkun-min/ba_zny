import type { ThinkingRequestFormat } from "@/agent"
import { Button } from "@blade-hq/ui/composites/button"
import { Switch } from "@blade-hq/ui/composites/switch"
import { type ReactNode, useId } from "react"
import { OptionSelect, type SelectOption } from "./OptionSelect"
import { OFF_MODE_NOTICES, THINKING_FORMAT_OFF_MODE, THINKING_OPTIONS } from "./model-config-logic"

// 模型配置页的表单小件。

export function CapabilityCard({
  label,
  checked,
  readOnly = false,
  onChange,
}: {
  label: string
  checked: boolean
  readOnly?: boolean
  onChange?: (checked: boolean) => void
}) {
  return (
    <label
      className={`flex items-center gap-3 rounded-xl border border-border p-4 text-xs font-semibold ${readOnly ? "cursor-default" : "cursor-pointer hover:bg-accent"}`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={readOnly}
        onChange={(event) => onChange?.(event.target.checked)}
        className="accent-primary"
      />
      {label}
    </label>
  )
}

/** 轨道 38×22、滑块 16px 的开关外观（模型与 Provider 的启停共用）。 */
const MODEL_SWITCH_CLASS =
  "flex h-[22px] w-[38px] shrink-0 rounded-full p-[3px] transition-colors data-[state=checked]:bg-primary data-[state=unchecked]:bg-swf-border-strong"
const MODEL_SWITCH_THUMB_CLASS =
  "block h-4 w-4 rounded-full bg-white shadow-sm transition-transform data-[state=checked]:translate-x-4 data-[state=unchecked]:translate-x-0"

/**
 * 整行可点的开关：说明文字与开关放在同一个 label 里，点行内任意位置都切换。
 * 行的外观（边框、尺寸）由 className 给出。
 */
export function SwitchRow({
  checked,
  disabled,
  onCheckedChange,
  className,
  children,
}: {
  checked: boolean
  disabled?: boolean
  onCheckedChange: (checked: boolean) => void
  className: string
  children: ReactNode
}) {
  const id = useId()
  return (
    <label htmlFor={id} className={`cursor-pointer has-[:disabled]:cursor-not-allowed ${className}`}>
      {children}
      <Switch
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
        className={`${MODEL_SWITCH_CLASS} disabled:cursor-not-allowed`}
        thumbClassName={MODEL_SWITCH_THUMB_CLASS}
      />
    </label>
  )
}

export function ModelEnabledSwitch({ enabled, disabled, label, unavailableReason, onChange }: { enabled: boolean; disabled: boolean; label: string; unavailableReason?: string; onChange: (enabled: boolean) => void }) {
  return (
    <Switch
      checked={enabled}
      aria-label={`${enabled ? "停用" : "启用"} ${label}`}
      title={unavailableReason || (enabled ? "停用后将从模型选择器中隐藏" : "启用后可供用户选择")}
      disabled={disabled}
      onClick={(event) => event.stopPropagation()}
      onCheckedChange={onChange}
      className={`${MODEL_SWITCH_CLASS} disabled:opacity-50`}
      thumbClassName={MODEL_SWITCH_THUMB_CLASS}
    />
  )
}

export function TextField({ label, value, inputMode = "text", placeholder, onChange }: { label: string; value: string; inputMode?: "text" | "numeric" | "decimal"; placeholder?: string; onChange: (value: string) => void }) {
  return <label className="space-y-1.5 text-xs font-medium">{label}<input value={value} inputMode={inputMode} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} className="h-10 w-full rounded-lg border border-border bg-transparent px-3 text-xs" /></label>
}

export function SelectField({ label, value, options, onChange }: { label: string; value: string; options: SelectOption[]; onChange: (value: string) => void }) {
  const id = useId()
  return <label htmlFor={id} className="space-y-1.5 text-xs font-medium">{label}<OptionSelect id={id} aria-label={label} value={value} options={options} onValueChange={onChange} className="h-10 w-full rounded-lg border border-border bg-transparent px-3 text-xs font-normal" /></label>
}

export function Card({
  title,
  description,
  badge,
  children,
}: { title: string; description: string; badge?: string; children: ReactNode }) {
  return (
    <section className="space-y-4 px-5 pb-6 pt-5">
      <div className="flex justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">{title}</h2>
          <p className="mt-1 text-xs text-muted-foreground">{description}</p>
        </div>
        {badge ? (
          <span className="h-fit shrink-0 rounded-full bg-muted px-2.5 py-1 text-[11px]">
            {badge}
          </span>
        ) : null}
      </div>
      {children}
    </section>
  )
}

export function ActionButton({
  children,
  onClick,
  disabled,
  danger = false,
  title,
}: { children: ReactNode; onClick: () => void; disabled?: boolean; danger?: boolean; title?: string }) {
  return (
    <Button
      type="button"
      disabled={disabled}
      title={title}
      onClick={onClick}
      className={`inline-flex h-9 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border px-3 text-xs font-medium disabled:opacity-50 ${danger ? "border-destructive text-destructive" : "border-border hover:bg-accent"}`}
    >
      {children}
    </Button>
  )
}

export function Field({
  label,
  value,
  placeholder,
  help,
  readOnly = false,
  onChange,
}: {
  label: string
  value: string
  placeholder: string
  help: string
  readOnly?: boolean
  onChange: (value: string) => void
}) {
  return (
    <label className="block space-y-1.5 text-xs font-medium">
      {label}
      <input
        value={value}
        readOnly={readOnly}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className="h-9 w-full rounded-md border border-border bg-background px-3 text-xs font-normal"
      />
      <span className="block text-[11px] font-normal text-muted-foreground">
        {help}
      </span>
    </label>
  )
}


export function ThinkingFormatField({
  value,
  effectiveValue,
  onChange,
}: {
  value: ThinkingRequestFormat
  effectiveValue?: Exclude<ThinkingRequestFormat, "auto">
  onChange: (value: ThinkingRequestFormat) => void
}) {
  const id = useId()
  const effective = THINKING_OPTIONS.find((item) => item.value === effectiveValue)
  const selected = THINKING_OPTIONS.find((item) => item.value === value)
  // 所选格式决定了「关」是怎么关的，这里直接标出来，避免管理员以为
  // 所有格式的关闭效果都一样。
  //
  // 优先用待保存的 value（管理员刚选的），只在 value 是 auto 时才回退到
  // effectiveValue：后者在保存/重拉完成前仍是旧值，否则把 OpenRouter 改成
  // 不发送开关时会继续显示旧的关闭方式。
  const offModeSource = value === "auto" ? effective?.value : value
  const effectiveOffMode =
    offModeSource && offModeSource !== "auto"
      ? THINKING_FORMAT_OFF_MODE[offModeSource]
      : undefined
  return (
    <label htmlFor={id} className="block space-y-1.5 text-xs font-medium">
      思考接口格式
      <OptionSelect
        id={id}
        aria-label="思考接口格式"
        value={value}
        options={THINKING_OPTIONS}
        onValueChange={onChange}
        className="h-9 w-full rounded-md border border-border bg-background px-3 text-xs font-normal dark:bg-background"
      />
      <span className="block text-[11px] font-normal text-muted-foreground">
        {value === "auto" && effective
          ? `当前识别为：${effective.label}；${effective.help}`
          : selected?.help}
      </span>
      {effectiveOffMode ? (
        <span className="block text-[11px] font-normal text-muted-foreground" data-testid="format-off-mode">
          关闭思考：{OFF_MODE_NOTICES[effectiveOffMode]}
        </span>
      ) : null}
    </label>
  )
}

