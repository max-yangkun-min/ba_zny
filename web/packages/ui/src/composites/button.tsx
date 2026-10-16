import type * as React from "react"
import { Slot } from "radix-ui"

import { buttonVariants } from "#components/button"
import { cn } from "#lib/utils"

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
