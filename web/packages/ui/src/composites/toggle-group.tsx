import type * as React from "react"
import { ToggleGroup as ToggleGroupPrimitive } from "radix-ui"

import { cn } from "#lib/utils"

// 分段选择（在几个互斥的值里选一个）的外观各处不同，CLI 生成的 toggle-group 自带
// toggle 的尺寸与底色。这里只用 Radix 的交互（方向键在选项间移动、aria-checked），
// 外观由调用方 className 给出，选中态用 data-[state=on]: 写。
//
// 单选时 Radix 允许再点一次取消选中（value 变成空串）；设置项不存在「都不选」，
// 用 `onValueChange={(v) => v && setValue(v)}` 忽略它。

export function ToggleGroup({ className, ...props }: React.ComponentProps<typeof ToggleGroupPrimitive.Root>) {
  return <ToggleGroupPrimitive.Root data-slot="toggle-group" className={className} {...props} />
}

/** 焦点环与 CLI 生成的 toggle 一致。 */
export function ToggleGroupItem({ className, ...props }: React.ComponentProps<typeof ToggleGroupPrimitive.Item>) {
  return (
    <ToggleGroupPrimitive.Item
      data-slot="toggle-group-item"
      className={cn("outline-none focus-visible:ring-3 focus-visible:ring-ring/50", className)}
      {...props}
    />
  )
}
