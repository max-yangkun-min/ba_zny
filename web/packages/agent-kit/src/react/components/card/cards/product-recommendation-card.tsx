import type { CardComponentProps } from "../../../lib/card-registry"
import { cn } from "../../../lib/utils"
import { Star } from "lucide-react"

interface Product {
  id: string
  name: string
  price: number
  originalPrice?: number
  rating?: number
  reviewCount?: number
  imageUrl?: string
  platform: string
  url?: string
  features?: string[]
  discount?: string
}

interface ProductRecommendationPayload {
  products: Product[]
  category?: string
  sortBy?: "price" | "rating" | "sales"
  totalCount?: number
}

function RatingStars({ rating }: { rating?: number }) {
  if (!rating) return null

  return (
    <div className="flex items-center gap-1">
      {[...Array(5)].map((_, i) => (
        <Star
          key={i}
          className={cn(
            "h-3 w-3",
            i < Math.floor(rating)
              ? "fill-yellow-400 text-yellow-400"
              : "text-[hsl(var(--muted-foreground)/0.3)]",
          )}
        />
      ))}
      <span className="ml-1 text-xs text-[hsl(var(--muted-foreground))]">{rating}</span>
    </div>
  )
}

export function ProductRecommendationCard({ card }: CardComponentProps) {
  const payload = card.payload as ProductRecommendationPayload | undefined

  if (!payload || !Array.isArray(payload.products)) {
    return (
      <div className="rounded-md border border-red-500/50 bg-red-500/10 p-4">
        <p className="text-sm text-red-400">商品推荐卡片数据格式错误：需要 products 数组</p>
      </div>
    )
  }

  return (
    <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 shadow-sm">
      {/* 卡片标题 */}
      <div className="mb-4 flex items-center justify-between">
        {card.title && (
          <h3 className="text-lg font-semibold text-[hsl(var(--foreground))]">{card.title}</h3>
        )}
        {payload.category && (
          <span className="rounded-full bg-[hsl(var(--secondary))] px-2 py-1 text-xs text-[hsl(var(--secondary-foreground))]">
            {payload.category}
          </span>
        )}
      </div>

      {/* 搜索结果统计 */}
      {payload.totalCount && (
        <p className="mb-3 text-sm text-[hsl(var(--muted-foreground))]">
          共找到 {payload.totalCount} 个相关商品，显示前 {payload.products.length} 个
        </p>
      )}

      {/* 商品网格 */}
      <div className="mb-4 grid grid-cols-1 gap-4 md:grid-cols-2">
        {payload.products.map((product, index) => (
          <div
            key={product.id ?? `product-${index}`}
            className="rounded-lg border border-[hsl(var(--border))] p-3 transition-shadow hover:shadow-md"
          >
            <div className="flex gap-3">
              {product.imageUrl && (
                <div className="flex-shrink-0">
                  <img
                    src={product.imageUrl}
                    alt={product.name}
                    className="h-16 w-16 rounded border border-[hsl(var(--border))] object-cover"
                  />
                </div>
              )}

              <div className="min-w-0 flex-1">
                <h4 className="mb-1 line-clamp-2 text-sm font-medium text-[hsl(var(--foreground))]">
                  {product.name}
                </h4>

                {product.rating && (
                  <div className="mb-2 flex items-center gap-2">
                    <RatingStars rating={product.rating} />
                    {product.reviewCount && (
                      <span className="text-xs text-[hsl(var(--muted-foreground))]">
                        ({product.reviewCount}评价)
                      </span>
                    )}
                  </div>
                )}

                {product.features && (
                  <div className="mb-2 flex flex-wrap gap-1">
                    {product.features.slice(0, 2).map((feature, index) => (
                      <span
                        key={index}
                        className="rounded bg-[hsl(var(--primary)/0.1)] px-1 py-0.5 text-xs text-[hsl(var(--primary))]"
                      >
                        {feature}
                      </span>
                    ))}
                  </div>
                )}

                <div className="flex items-end justify-between">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-lg font-bold text-red-400">¥{product.price}</span>
                      {product.originalPrice && product.originalPrice > product.price && (
                        <span className="text-sm text-[hsl(var(--muted-foreground))] line-through">
                          ¥{product.originalPrice}
                        </span>
                      )}
                    </div>
                    {product.discount && (
                      <span className="text-xs font-medium text-red-400">{product.discount}</span>
                    )}
                  </div>
                  <div className="text-right">
                    <p className="text-xs text-[hsl(var(--muted-foreground))]">
                      {product.platform}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
