import { Check, ChevronRight, Loader2, X } from "lucide-react"
import { useState } from "react"
import { cn } from "../../lib/utils"
import type { ToolCallInfo } from "../../schemas/message"
import { AskUserQuestionBlock, parseAskUserQuestion } from "./AskUserQuestionBlock"

interface Props {
  toolCall: ToolCallInfo
  onAnswer?: (answer: string) => void
  answered?: boolean
}

export function ToolCallBlock({ toolCall, onAnswer, answered }: Props) {
  const [expanded, setExpanded] = useState(false)

  // Special rendering for AskUserQuestion
  if (toolCall.name === "AskUserQuestion" && toolCall.result) {
    const askData = parseAskUserQuestion(toolCall.result)
    if (askData && onAnswer) {
      return <AskUserQuestionBlock data={askData} answered={!!answered} onAnswer={onAnswer} />
    }
  }

  const statusIcon =
    toolCall.status === "pending" ? (
      <Loader2 size={12} className="animate-spin" />
    ) : toolCall.status === "error" ? (
      <X size={12} className="text-red-500" />
    ) : (
      <Check size={12} className="text-green-500" />
    )

  return (
    <div className="ml-4 rounded border text-xs">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left hover:bg-[hsl(var(--accent))]"
      >
        <ChevronRight size={12} className={cn("transition-transform", expanded && "rotate-90")} />
        {statusIcon}
        <span className="font-mono font-medium">{toolCall.name}</span>
      </button>
      {expanded && (
        <div className="border-t px-2 py-1.5">
          <div className="mb-1 text-[hsl(var(--muted-foreground))]">Arguments:</div>
          <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-[hsl(var(--muted))] p-2 font-mono text-[11px]">
            {formatArgs(toolCall.arguments)}
          </pre>
          {toolCall.result != null && (
            <>
              <div className="mb-1 mt-2 text-[hsl(var(--muted-foreground))]">Result:</div>
              <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-[hsl(var(--muted))] p-2 font-mono text-[11px]">
                {toolCall.result}
              </pre>
            </>
          )}
        </div>
      )}
    </div>
  )
}

function formatArgs(args: string): string {
  try {
    return JSON.stringify(JSON.parse(args), null, 2)
  } catch {
    return args
  }
}
