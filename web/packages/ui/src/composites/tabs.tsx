import type * as React from "react"
import { Tabs as TabsPrimitive } from "radix-ui"

import { cn } from "#lib/utils"

// 产品页签的外观各处不同（设置弹窗的侧栏导航、下划线页签、分段切换），CLI 生成的 tabs
// 自带底色、阴影与下划线伪元素，套上去外观就变了。这里只用 Radix 的交互：role=tab、
// aria-selected、方向键切换、Home/End；外观由调用方 className 给出，选中态用
// data-[state=active]: 写。

export function Tabs({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Root>) {
  return <TabsPrimitive.Root data-slot="tabs" className={className} {...props} />
}

export function TabsList({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.List>) {
  return <TabsPrimitive.List data-slot="tabs-list" className={className} {...props} />
}

/** 焦点环与 CLI 生成的 TabsTrigger 一致。 */
export function TabsTrigger({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn("outline-none focus-visible:ring-3 focus-visible:ring-ring/50", className)}
      {...props}
    />
  )
}

export function TabsContent({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return <TabsPrimitive.Content data-slot="tabs-content" className={cn("outline-none", className)} {...props} />
}
