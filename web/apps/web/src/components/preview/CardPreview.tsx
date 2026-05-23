import { CardJSON, cardRegistry, type Card } from "@blade-hq/agent-kit/react"

interface Props {
  content: string
}

export function CardPreview({ content }: Props) {
  const parsed = CardJSON.safeParseJSON(content)
  if (!parsed.ok) {
    return (
      <div className="flex items-center justify-center p-8 text-sm text-[hsl(var(--muted-foreground))]">
        卡片数据解析失败
      </div>
    )
  }

  const cards = CardJSON.toCardArray(parsed.value)
  if (!cards || cards.length === 0) {
    return (
      <div className="flex items-center justify-center p-8 text-sm text-[hsl(var(--muted-foreground))]">
        无效的卡片数据
      </div>
    )
  }

  return (
    <div className="p-4">
      {cards.map((card: Card, i: number) => {
        const CardComponent = cardRegistry.get(card.type)
        if (!CardComponent) {
          return (
            <div
              key={card.id ?? i}
              className="rounded-md border border-yellow-500/20 bg-yellow-500/5 p-4 text-sm text-yellow-400"
            >
              未知的卡片类型: {card.type}
            </div>
          )
        }
        return <CardComponent key={card.id ?? i} card={card} />
      })}
    </div>
  )
}
