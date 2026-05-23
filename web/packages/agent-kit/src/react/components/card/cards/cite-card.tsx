import { ChevronRight } from "lucide-react"
import { useState } from "react"
import type { CardComponentProps } from "../../../lib/card-registry"

export interface Citation {
  id: number
  title: string
  content: string
}

export interface CiteCardPayload {
  citations: Citation[]
}

export function CitationCard({ card }: CardComponentProps) {
  const payload = card.payload as unknown as CiteCardPayload
  const { citations = [] } = payload || {}
  const [isOpen, setIsOpen] = useState(false)

  if (citations.length === 0) return null

  return (
    <div className="mt-6 mb-4">
      <div className="border-t border-white/10 pt-4">
        <button
          type="button"
          onClick={() => setIsOpen(!isOpen)}
          className="flex items-center gap-2 text-sm text-zinc-400 hover:text-zinc-200 transition-colors"
        >
          <ChevronRight
            className={`h-4 w-4 transition-transform duration-200 ${isOpen ? "rotate-90" : ""}`}
          />
          <span>{citations.length} 个引用来源</span>
        </button>

        {isOpen && (
          <div className="mt-4 space-y-0">
            {citations.map((citation, index) => (
              <div key={citation.id} id={`cite-${citation.id}`}>
                {index > 0 && <hr className="my-3 border-white/5" />}
                <div className="flex items-start gap-3 py-2">
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center text-xs text-zinc-500">
                    [{citation.id}]
                  </span>
                  <div className="flex-1 space-y-1">
                    <p className="text-sm font-medium leading-relaxed text-zinc-200">
                      {citation.title}
                    </p>
                    <p className="text-sm text-zinc-400 leading-relaxed">{citation.content}</p>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
