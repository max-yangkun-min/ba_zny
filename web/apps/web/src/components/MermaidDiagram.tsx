import { resolveEffectiveTheme, useUiStore } from "@/agent"
import { loadMermaid } from "@/agent/lib/lazy-mermaid"
import { useEffect, useId, useRef, useState } from "react"

interface MermaidDiagramProps {
  code: string
  className?: string
}

export function MermaidDiagram({ code, className }: MermaidDiagramProps) {
  const rawId = useId().replace(/:/g, "")
  const containerRef = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<"loading" | "rendered" | "error">("loading")
  const theme = useUiStore((s) => s.theme)
  const effectiveTheme = resolveEffectiveTheme(theme)

  useEffect(() => {
    let active = true
    setState("loading")
    void loadMermaid()
      .then(({ default: mermaid }) => {
        mermaid.initialize({
          startOnLoad: false,
          theme: effectiveTheme === "light" ? "default" : "dark",
          securityLevel: "strict",
          suppressErrorRendering: true,
          fontFamily: "inherit",
        })
        return mermaid.render(`mermaid-${rawId}`, code)
      })
      .then(({ svg }) => {
        if (active && containerRef.current) {
          containerRef.current.innerHTML = svg
          setState("rendered")
        }
      })
      .catch(() => {
        if (active) {
          if (containerRef.current) {
            containerRef.current.innerHTML = ""
          }
          setState("error")
        }
      })
    return () => {
      active = false
    }
  }, [code, rawId, effectiveTheme])

  if (state === "error") {
    return (
      <div
        className={`not-prose my-4 overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.25] ${className ?? ""}`}
      >
        <div className="border-b border-[hsl(var(--border))] px-4 py-2 text-xs text-[hsl(var(--muted-foreground))]">
          图表暂时无法显示，已保留原始内容
        </div>
        <pre className="m-0 overflow-x-auto p-4 text-[13px] leading-6">
          <code className="language-mermaid">{code}</code>
        </pre>
      </div>
    )
  }

  return (
    <div className={`flex justify-center ${className ?? ""}`}>
      {state === "loading" && <span className="py-4 text-xs text-muted-foreground">渲染中…</span>}
      <div
        ref={containerRef}
        className="[&>svg]:h-auto [&>svg]:max-h-[640px] [&>svg]:max-w-full"
      />
    </div>
  )
}
