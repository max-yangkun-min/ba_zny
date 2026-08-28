import { Collapsible as CollapsiblePrimitive } from "radix-ui"

// 这层刻意保持零样式：CollapsibleContent 不预置任何展开/收起动效默认值。
// 试过给它加默认的 animate-collapsible-down/up，结果是 reasoning.tsx 自己那套
// fade+slide（cn() 不认识自定义的 animate-collapsible-* 是不是跟 animate-in
// 冲突，两组 animation/overflow 类会一起进最终 class list，谁生效全看 Tailwind
// 生成顺序，不可控）。所以每个调用方自己决定要不要动效、要哪种，别在这里加默认值。
function Collapsible({
  ...props
}: React.ComponentProps<typeof CollapsiblePrimitive.Root>) {
  return <CollapsiblePrimitive.Root data-slot="collapsible" {...props} />
}

function CollapsibleTrigger({
  ...props
}: React.ComponentProps<typeof CollapsiblePrimitive.CollapsibleTrigger>) {
  return (
    <CollapsiblePrimitive.CollapsibleTrigger
      data-slot="collapsible-trigger"
      {...props}
    />
  )
}

function CollapsibleContent({
  ...props
}: React.ComponentProps<typeof CollapsiblePrimitive.CollapsibleContent>) {
  return (
    <CollapsiblePrimitive.CollapsibleContent
      data-slot="collapsible-content"
      {...props}
    />
  )
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent }
