import mermaid from "mermaid"
import { useEffect, useId, useRef, useState } from "react"

interface MermaidDiagramProps {
  code: string
  className?: string
}

export function MermaidDiagram({ code, className }: MermaidDiagramProps) {
  const rawId = useId().replace(/:/g, "")
  const containerRef = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<"loading" | "rendered" | "error">("loading")
  const [error, setError] = useState("")

  useEffect(() => {
    let active = true
    setState("loading")
    mermaid.initialize({
      startOnLoad: false,
      theme: "dark",
      securityLevel: "strict",
      fontFamily: "inherit",
    })
    mermaid
      .render(`mermaid-${rawId}`, code)
      .then(({ svg }) => {
        if (active && containerRef.current) {
          containerRef.current.innerHTML = svg
          setState("rendered")
        }
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : String(err))
          setState("error")
        }
      })
    return () => {
      active = false
    }
  }, [code, rawId])

  if (state === "error") {
    return (
      <div className={`rounded-md border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-300 ${className ?? ""}`}>
        <div className="mb-1 font-medium">Mermaid 渲染失败</div>
        <pre className="whitespace-pre-wrap break-all text-[11px] opacity-80">{error}</pre>
      </div>
    )
  }

  return (
    <div className={`flex justify-center ${className ?? ""}`}>
      {state === "loading" && <span className="py-4 text-xs text-white/40">渲染中…</span>}
      <div
        ref={containerRef}
        className="[&>svg]:h-auto [&>svg]:max-h-[640px] [&>svg]:max-w-full"
      />
    </div>
  )
}
