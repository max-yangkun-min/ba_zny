import {
  WhatIfUserBubble as AgentReactWhatIfUserBubble,
  type ParsedWhatIfPrompt,
} from "@blade-hq/agent-react/internal"
import { useWhatIfQuoteContext } from "./whatif-quote-context"

interface Props {
  parsed: ParsedWhatIfPrompt
  onQuoteClick?: (stepNumber: number) => void
}

/** 内置 Web 只补充步骤跳转上下文；引用消息的解析与展示由 agent-react 统一实现。 */
export function WhatIfUserBubble({ parsed, onQuoteClick }: Props) {
  const { onJumpToStep } = useWhatIfQuoteContext()
  return (
    <AgentReactWhatIfUserBubble
      parsed={parsed}
      onQuoteClick={onQuoteClick ?? onJumpToStep}
    />
  )
}
