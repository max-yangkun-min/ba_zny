import type { CardComponentProps } from "../../../lib/card-registry"
import { cn } from "../../../lib/utils"

interface ShoppingItem {
  name: string
  price: number
  quantity: number
  originalPrice?: number
  imageUrl?: string
  url?: string
  platform?: string
}

interface ShoppingListPayload {
  items: ShoppingItem[]
  total: number
  currency?: string
  status?: "comparing" | "ready" | "ordered"
}

export function ShoppingListCard({ card }: CardComponentProps) {
  const payload = card.payload as ShoppingListPayload | undefined

  if (!payload || !Array.isArray(payload.items)) {
    return (
      <div className="rounded-md border border-red-500/50 bg-red-500/10 p-4">
        <p className="text-sm text-red-400">购物清单卡片数据格式错误：需要 items 数组</p>
      </div>
    )
  }

  const currency = payload.currency || "¥"
  const statusMap = {
    comparing: { text: "比价中", color: "bg-yellow-500/10 text-yellow-400" },
    ready: { text: "待购买", color: "bg-green-500/10 text-green-400" },
    ordered: { text: "已下单", color: "bg-blue-500/10 text-blue-400" },
  }
  const status = statusMap[payload.status || "ready"]

  return (
    <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 shadow-sm">
      {/* 卡片标题 */}
      <div className="mb-4 flex items-center justify-between">
        {card.title && (
          <h3 className="text-lg font-semibold text-[hsl(var(--foreground))]">{card.title}</h3>
        )}
        <span className={cn("rounded-full px-2 py-1 text-xs font-medium", status.color)}>
          {status.text}
        </span>
      </div>

      {/* 商品列表 */}
      <div className="mb-4 space-y-3">
        {payload.items.map((item, index) => (
          <div
            key={index}
            className="flex items-center gap-3 rounded-md bg-[hsl(var(--muted)/0.3)] p-3"
          >
            {item.imageUrl && (
              <img
                src={item.imageUrl}
                alt={item.name}
                className="h-12 w-12 rounded border border-[hsl(var(--border))] object-cover"
              />
            )}

            <div className="flex-1">
              <div className="flex items-start justify-between">
                <div>
                  <h4 className="text-sm font-medium text-[hsl(var(--foreground))]">{item.name}</h4>
                  {item.platform && (
                    <p className="text-xs text-[hsl(var(--muted-foreground))]">
                      来源: {item.platform}
                    </p>
                  )}
                </div>
                <div className="text-right">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-[hsl(var(--foreground))]">
                      {currency}
                      {item.price}
                    </span>
                    {item.originalPrice && item.originalPrice > item.price && (
                      <span className="text-xs text-[hsl(var(--muted-foreground))] line-through">
                        {currency}
                        {item.originalPrice}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-[hsl(var(--muted-foreground))]">
                    数量: {item.quantity}
                  </p>
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* 总价信息 */}
      <div className="border-t border-[hsl(var(--border))] pt-3">
        <div className="flex items-center justify-between">
          <span className="font-medium text-[hsl(var(--foreground))]">总计</span>
          <span className="text-lg font-bold text-[hsl(var(--foreground))]">
            {currency}
            {payload.total}
          </span>
        </div>
        <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
          共 {payload.items.reduce((sum, item) => sum + item.quantity, 0)} 件商品
        </div>
      </div>
    </div>
  )
}
