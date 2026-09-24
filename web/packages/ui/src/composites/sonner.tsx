import type * as React from "react"
import type { ToasterProps } from "sonner"

import { Toaster as BaseToaster } from "#components/sonner"

/**
 * CLI 生成的 Toaster 用 `var(--popover)` 这类整色值变量，本项目的 token 是 HSL 三元组，
 * 直接用会得到无效颜色；这里换成 hsl() 包一层。CLI 版的深浅主题取自 next-themes，
 * 本项目的主题在 data-theme 上，由调用方经 theme 传入。
 */
export function Toaster({ style, ...props }: ToasterProps) {
  return (
    <BaseToaster
      style={
        {
          "--normal-bg": "hsl(var(--popover))",
          "--normal-text": "hsl(var(--popover-foreground))",
          "--normal-border": "hsl(var(--border))",
          "--border-radius": "var(--radius)",
          ...style,
        } as React.CSSProperties
      }
      {...props}
    />
  )
}
