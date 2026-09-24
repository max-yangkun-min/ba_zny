import type * as React from "react"
import { Slot } from "radix-ui"

import { buttonVariants } from "#components/button"
import { cn } from "#lib/utils"

// 内置 Web 现有的按钮外观各处不同（图标按钮、文字链接、描边、实心、整行可点的卡片……），
// 统一外观是设计层面的后续工作。这里先统一交互：从 CLI 生成的 buttonVariants 基础类里
// 只取焦点与校验态（焦点环、aria-invalid），外观完全由调用方 className 决定——替换 <button>
// 时类名原样搬过来即可，界面不变。
//
// 其余基础类一律不取：透明 1px 边框会把按钮撑大 2px，text-sm / font-medium 改字号字重，
// [&_svg]:size-4 把 lucide 图标的 size 属性压成 16px，active 时的 translate 会让用
// -translate-y-1/2 居中的按钮按下时跳位，disabled:pointer-events-none 让禁用按钮的
// title 提示不再出现。
const KEEP_PREFIXES = ["group/button", "outline-none", "focus-visible:", "aria-invalid:", "dark:aria-invalid:"]

const INTERACTION_CLASSES = (buttonVariants({ variant: null, size: null }) ?? "")
  .split(/\s+/)
  .filter((token) => KEEP_PREFIXES.some((prefix) => token.startsWith(prefix)))
  .join(" ")

/**
 * 产品按钮：焦点与校验态来自 CLI 生成的 Button，外观由 className 给出。
 * 要 shadcn 默认外观（variant / size）时直接用 `@blade-hq/ui/components/button`。
 */
export function Button({
  className,
  asChild = false,
  ...props
}: React.ComponentProps<"button"> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "button"
  return <Comp data-slot="button" className={cn(INTERACTION_CLASSES, className)} {...props} />
}
