import type * as React from "react"
import { Switch as SwitchPrimitive } from "radix-ui"

import { cn } from "#lib/utils"

// 产品里的开关有好几种尺寸和配色，CLI 生成的 switch 把滑块外观写死在组件内部，
// 调用方覆盖不到。这里只用 Radix 的交互（role=switch、aria-checked、空格/回车切换），
// 轨道与滑块的外观分别由 className / thumbClassName 给出，开关态用 data-[state=checked]: 写。

export function Switch({
  className,
  thumbClassName,
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root> & { thumbClassName?: string }) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn("outline-none focus-visible:ring-3 focus-visible:ring-ring/50", className)}
      {...props}
    >
      <SwitchPrimitive.Thumb data-slot="switch-thumb" className={thumbClassName} />
    </SwitchPrimitive.Root>
  )
}
