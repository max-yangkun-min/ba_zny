import { cn } from "@/lib/utils"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@blade-hq/ui/composites/select"
import type { ReactNode } from "react"

export interface SelectOption<T extends string = string> {
  value: T
  label: ReactNode
  disabled?: boolean
}

/**
 * Radix Select 不接受空字符串作为选项值（空串被它当成「未选择」），而设置表单里的
 * 「自动 / 跟随默认」选项历来就是空串。这里换成一个占位值进出，调用方仍按空串读写。
 */
const EMPTY_VALUE = "__empty__"
const toItemValue = (value: string) => (value === "" ? EMPTY_VALUE : value)
const fromItemValue = (value: string) => (value === EMPTY_VALUE ? "" : value)

/**
 * 设置与管理页面的下拉选择，替换原生 `<select>`。触发器外观由 className 给出
 * （沿用原来 select 上的尺寸、边框、字号类）；选项字号跟随触发器。
 */
export function OptionSelect<T extends string>({
  value,
  options,
  onValueChange,
  className,
  itemClassName = "text-xs",
  disabled,
  id,
  placeholder,
  "aria-label": ariaLabel,
}: {
  value: T
  options: ReadonlyArray<SelectOption<T>>
  onValueChange: (value: T) => void
  className?: string
  itemClassName?: string
  disabled?: boolean
  id?: string
  placeholder?: string
  "aria-label"?: string
}) {
  return (
    <Select
      value={toItemValue(value)}
      onValueChange={(next) => onValueChange(fromItemValue(next) as T)}
      disabled={disabled}
    >
      <SelectTrigger
        id={id}
        aria-label={ariaLabel}
        // 不带 data-size：CLI 生成的触发器按 data-size 写死高度（h-8 / h-7），属性选择器的
        // 优先级比调用方的 h-10 高，会把原来 select 的高度盖掉。高度交给 className。
        size={null as unknown as "default"}
        className={cn("dark:bg-transparent dark:hover:bg-transparent", className)}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem
            key={option.value}
            value={toItemValue(option.value)}
            disabled={option.disabled}
            className={itemClassName}
          >
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
