import { Component, type ErrorInfo, type ReactNode, Suspense } from "react"
import { type Card, CardJSON, cardRegistry } from "../../lib/card-registry"
import { useUiStore } from "../../stores/ui-store"
import { useCardContext } from "@blade-hq/agent-react/internal"
import { CardErrorState, CardLoadingState, CardWarningState } from "./CardStates"

interface Props {
  raw: string
  blockPosition?: number
  isCodeFenceIncomplete?: boolean
}

function looksIncomplete(text: string): boolean {
  const t = text.trim()
  if (!t) return true
  const openBraces = (t.match(/{/g) || []).length
  const closeBraces = (t.match(/}/g) || []).length
  const openBrackets = (t.match(/\[/g) || []).length
  const closeBrackets = (t.match(/]/g) || []).length
  const quotes = (t.match(/"/g) || []).length

  return (
    (!t.endsWith("}") && !t.endsWith("]")) ||
    openBraces !== closeBraces ||
    openBrackets !== closeBrackets ||
    t.endsWith(",") ||
    t.endsWith(":") ||
    quotes % 2 !== 0
  )
}

interface ErrorBoundaryProps {
  fallback: ReactNode
  children: ReactNode
}

interface ErrorBoundaryState {
  hasError: boolean
}

class CardErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Card render error:", error, info)
  }

  render() {
    if (this.state.hasError) return this.props.fallback
    return this.props.children
  }
}

function OpenInPreviewButton({ card }: { card: Card }) {
  const pushArtifact = useUiStore((s) => s.pushArtifact)

  return (
    <button
      type="button"
      onClick={() =>
        pushArtifact(
          {
            type: "card",
            content: JSON.stringify(card, null, 2),
            title: card.title || card.type,
            key: `card-${card.id}`,
          },
          "user",
        )
      }
      className="absolute right-2 top-2 rounded bg-[hsl(var(--accent))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))] opacity-0 [@media(hover:none)]:opacity-100 transition-opacity group-hover/card:opacity-100 hover:text-[hsl(var(--foreground))]"
    >
      预览
    </button>
  )
}

export function CardRenderer({ raw, blockPosition, isCodeFenceIncomplete }: Props) {
  const { sessionId, messageId, sendMessage } = useCardContext()
  const trimmed = raw.trim()

  if (!trimmed) return <CardLoadingState content="" />

  if (isCodeFenceIncomplete) {
    return <CardLoadingState content={trimmed} />
  }

  const parsed = CardJSON.safeParseJSON(trimmed)

  if (!parsed.ok) {
    if (looksIncomplete(trimmed)) {
      return <CardLoadingState content={trimmed} />
    }
    return <CardErrorState content={trimmed} message={parsed.error} />
  }

  const cards = CardJSON.toCardArray(parsed.value)
  if (!cards) {
    return <CardWarningState content={trimmed} message="JSON 格式正确但不符合卡片结构" />
  }

  const cardsWithIds = cards.map((c, i) => {
    if (c.id) return c
    return {
      ...c,
      id: `${messageId || "msg"}-block-${blockPosition ?? 0}-card-${i}`,
    }
  })

  return (
    <>
      {cardsWithIds.map((card) => {
        const CardComponent = cardRegistry.get(card.type)
        if (!CardComponent) {
          return (
            <CardWarningState
              key={card.id}
              content={JSON.stringify(card, null, 2)}
              message={`未知的卡片类型: ${card.type}`}
            />
          )
        }
        return (
          <div key={card.id} className="group/card relative my-4">
            <CardErrorBoundary
              fallback={
                <CardErrorState
                  content={JSON.stringify(card, null, 2)}
                  message="卡片渲染出错"
                />
              }
            >
              <Suspense fallback={<CardLoadingState content="" />}>
                <CardComponent card={card} sendMessage={sendMessage} sessionId={sessionId} />
              </Suspense>
              <OpenInPreviewButton card={card} />
            </CardErrorBoundary>
          </div>
        )
      })}
    </>
  )
}
